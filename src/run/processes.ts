/**
 * Stopping what a run left behind. The rule: only stop what is certainly Playwright or a `webServer` it started. In
 * doubt, leave the process running and say so.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const PLAYWRIGHT = /[\\/]node_modules[\\/](@playwright[\\/]test|playwright)[\\/]/;

interface Member {
  pid: number;
  command: string;
}

/** Tells one process from a later one with the same pid. Undefined if there is no such process. */
export function startTime(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      // The fields after the program name, which may itself hold spaces. The start time is the 22nd field of all.
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    }
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The running processes of a process group. */
function members(group: number): Member[] {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat=,command='], { encoding: 'utf8' }).split('\n');
  return rows.flatMap((row) => {
    const [, pid, pgid, state, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(row) ?? [];
    return Number(pgid) === group && !state!.startsWith('Z') ? [{ pid: Number(pid), command: command! }] : [];
  });
}

function kill(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** Only the program's name: arguments can hold secrets. */
function leftRunning({ pid, command }: Member): void {
  const program = command.split(' ')[0]!.split('/').pop();
  process.stderr.write(`Left running: process ${pid} (${program}). Stop it yourself if it is not wanted.\n`);
}

/**
 * Kills Playwright and its workers, which share the process group we started. Anything else in the group was started
 * by the project.
 */
export function stopPlaywright(group: number): void {
  for (const member of members(group)) {
    if (member.pid === group || PLAYWRIGHT.test(member.command)) kill(member.pid);
    else leftRunning(member);
  }
}

/** Kills the process group of a `webServer`, if its leader is still the process Playwright started. */
export function stopServer(pid: number, started: string | undefined): void {
  if (started !== undefined && startTime(pid) === started) kill(-pid);
  else members(pid).forEach(leftRunning);
}
