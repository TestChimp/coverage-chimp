/**
 * Stopping what a run left behind. The rule: only stop what is certainly Playwright or a `webServer` it started. In
 * doubt, leave the process running and say so.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const PLAYWRIGHT = /[\\/]node_modules[\\/](@playwright[\\/]test|playwright)[\\/]/;

export interface Member {
  pid: number;
  parent: number;
  /** The program and its arguments. Arguments can hold secrets, so only the program's name is ever printed. */
  command: string[];
}

/** The fields of `/proc/<pid>/stat` after the program name, which may itself hold spaces: state, parent, group... */
function procStat(pid: number | string): string[] {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
}

/** Tells one process from a later one with the same pid. Undefined if there is no such process, or no way to know. */
export function startTime(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') return procStat(pid)[19];
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The running processes of a process group, or undefined when this machine cannot list them. */
export function members(group: number): Member[] | undefined {
  // Slim container images have no `ps`.
  return process.platform === 'linux' ? procMembers(group) : psMembers(group);
}

function procMembers(group: number): Member[] | undefined {
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return undefined;
  }
  return pids.flatMap((pid) => {
    try {
      const [state, parent, pgrp] = procStat(pid);
      if (Number(pgrp) !== group || state === 'Z') return [];
      return [{ pid: Number(pid), parent: Number(parent), command: fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0') }];
    } catch {
      return []; // Ended while we were looking.
    }
  });
}

function psMembers(group: number): Member[] | undefined {
  let rows: string[];
  try {
    const options = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 } as const;
    rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,command='], options).split('\n');
  } catch {
    return undefined;
  }
  return rows.flatMap((row) => {
    const [, pid, parent, pgid, state, command] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(row) ?? [];
    if (Number(pgid) !== group || state!.startsWith('Z')) return [];
    return [{ pid: Number(pid), parent: Number(parent), command: command!.split(' ') }];
  });
}

export interface PythonMember extends Member {
  /** The processes of the group it comes from, the nearest first. */
  ancestors: number[];
  /** Where it was started, and its environment's PYTHONPATH, when this machine tells. */
  cwd?: string;
  pythonPath?: string;
}

/** The running Python processes of a process group. */
export function pythonMembers(group: number): PythonMember[] | undefined {
  const linux = process.platform === 'linux';
  const all = members(group);
  const parents = new Map(all?.map((m) => [m.pid, m.parent]));
  const ancestors = (pid: number) => {
    const found: number[] = [];
    for (let at = parents.get(pid); at !== undefined && !found.includes(at); at = parents.get(at)) found.push(at);
    return found;
  };
  return all?.flatMap((member) => {
    let program = member.command[0]!;
    let cwd: string | undefined;
    let pythonPath: string | undefined;
    if (linux) {
      try {
        // What runs, whatever the process calls itself.
        program = fs.readlinkSync(`/proc/${member.pid}/exe`);
        cwd = fs.readlinkSync(`/proc/${member.pid}/cwd`);
        const environ = fs.readFileSync(`/proc/${member.pid}/environ`, 'utf8').split('\0');
        pythonPath = environ.find((e) => e.startsWith('PYTHONPATH='))?.slice('PYTHONPATH='.length) ?? '';
      } catch {
        return []; // Ended while we were looking.
      }
    }
    if (!/^python[\d.]*$/i.test(program.split('/').pop()!)) return [];
    return [{ ...member, ancestors: ancestors(member.pid), cwd, pythonPath }];
  });
}

/** Node's own, taken before the preload wraps it, so that our kill is never taken for one of Playwright's. */
const systemKill = process.kill;

/** Kills a process, or with a negative number a process group. */
export function kill(pid: number): void {
  try {
    systemKill.call(process, pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

function leftRunning({ pid, command }: Member): void {
  const program = command[0]!.split('/').pop();
  process.stderr.write(`Left running: process ${pid} (${program}). Stop it yourself if it is not wanted.\n`);
}

/**
 * Kills Playwright and its workers, which share the process group we started. Anything else in the group was started
 * by the project.
 */
export function stopPlaywright(group: number): void {
  const found = members(group);
  if (!found) {
    kill(group);
    process.stderr.write('Could not list processes, so Playwright workers may still be running.\n');
    return;
  }
  for (const member of found) {
    if (member.pid === group || PLAYWRIGHT.test(member.command.join(' '))) kill(member.pid);
    else leftRunning(member);
  }
}

/** Whether a process group still has a running member. */
export function groupAlive(group: number): boolean {
  const found = members(group);
  if (found) return found.length > 0;
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Kills the group of a `webServer` that Playwright asked to kill and that did not stop when asked politely. False if
 * there was nothing left to kill. A group keeps its number as long as it has a member, so it is still the same group.
 */
export function forceStopGroup(group: number): boolean {
  if (!groupAlive(group)) return false;
  kill(-group);
  return true;
}

/** Kills the process group of a `webServer`, if its leader is still the process Playwright started. */
export function stopServer(pid: number, started: string | undefined): void {
  if (started !== undefined && startTime(pid) === started) return kill(-pid);
  const found = members(pid);
  if (found) found.forEach(leftRunning);
  else process.stderr.write(`Could not check process ${pid}, a web server. Stop it yourself if it is still running.\n`);
}
