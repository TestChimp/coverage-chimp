/**
 * For a server the user started: whether the process that serves the app port is the one with the inspector. Nothing of
 * ours is in that process, so the operating system is asked who listens.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseEndpoint } from './collectors.js';
import { inspectorIds, NOT_AN_INSPECTOR } from './inspector.js';

export interface UserServer {
  id: string;
  /** The file the process was started with, and the folder it runs in. Each only when the operating system says. */
  script?: string;
  cwd?: string;
}

/**
 * The one process that listens on both ports, and its inspector id. Undefined when that cannot be shown: two processes,
 * no inspector, or a server with workers of its own, whose inspector sees none of their work.
 */
export async function userServer(appPort: number, endpoint: string): Promise<UserServer | undefined> {
  const port = parseEndpoint(endpoint)?.port;
  if (port === undefined) return undefined;
  const [app, inspector] = [listeners(appPort), listeners(port)];
  const [pid] = app;
  if (app.length !== 1 || inspector.length !== 1 || inspector[0] !== pid || hasWorkers(pid!)) return undefined;
  const ids = await inspectorIds(endpoint);
  return ids.length === 1 && ids[0] !== NOT_AN_INSPECTOR ? { id: ids[0]!, ...startedFrom(pid!) } : undefined;
}

/** Node options whose value is the next argument, so it is not taken for the script. */
const WITH_VALUE = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions']);
const MORE_WITH_VALUE = new Set(['--env-file', '--title', '--inspect-port', '--debug-port', '--input-type']);

/** Where a process runs from, for a server that nothing of ours is in. */
function startedFrom(pid: number): { script?: string; cwd?: string } {
  const cwd = cwdOf(pid);
  if (!cwd) return {};
  const args = argsOf(pid).slice(1);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // Code given on the command line is not from a file.
    if (['-e', '--eval', '-p', '--print'].includes(arg)) break;
    if (WITH_VALUE.has(arg) || MORE_WITH_VALUE.has(arg)) i++;
    else if (!arg.startsWith('-')) {
      const script = [arg, `${arg}.js`, `${arg}.cjs`, `${arg}.mjs`].map((file) => path.resolve(cwd, file)).find((f) => fs.existsSync(f));
      return { cwd, ...(script && { script }) };
    }
  }
  return { cwd };
}

function argsOf(pid: number): string[] {
  if (process.platform === 'linux') return read(`/proc/${pid}/cmdline`).split('\0').filter(Boolean);
  // macOS gives one line, so a path with a space in it is not found.
  return run('ps', ['-p', String(pid), '-o', 'args=']).trim().split(/\s+/);
}

function cwdOf(pid: number): string | undefined {
  if (process.platform === 'linux') return target(`/proc/${pid}/cwd`);
  const line = run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).split('\n').find((l) => l.startsWith('n'));
  return line?.slice(1);
}

function run(program: string, args: string[]): string {
  try {
    return execFileSync(program, args, { encoding: 'utf8' });
  } catch {
    return '';
  }
}

/** The processes listening on a TCP port of this machine, as far as this user may know them. */
function listeners(port: number): number[] {
  return process.platform === 'linux' ? fromProc(port) : fromLsof(port);
}

function fromProc(port: number): number[] {
  const sockets = new Set<string>();
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    for (const line of read(table).split('\n')) {
      const fields = line.trim().split(/\s+/);
      // 0A is LISTEN.
      if (fields[3] === '0A' && parseInt(fields[1]!.split(':')[1]!, 16) === port) sockets.add(`socket:[${fields[9]}]`);
    }
  }
  const owners = new Map<string, number>();
  for (const pid of allPids()) {
    for (const fd of list(`/proc/${pid}/fd`)) {
      const link = target(`/proc/${pid}/fd/${fd}`);
      if (link && sockets.has(link)) owners.set(link, pid);
    }
  }
  // A socket whose owner cannot be seen means the answer is unknown.
  if (owners.size !== sockets.size) return [];
  return [...new Set(owners.values())];
}

function fromLsof(port: number): number[] {
  try {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
    return [...new Set(out.split('\n').filter(Boolean).map(Number))];
  } catch {
    return [];
  }
}

/** A child that runs the same program, as cluster workers do. */
function hasWorkers(pid: number): boolean {
  if (process.platform === 'linux') {
    const own = target(`/proc/${pid}/exe`);
    return allPids().some((child) => parentOf(child) === pid && target(`/proc/${child}/exe`) === own);
  }
  try {
    const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' })
      .split('\n')
      .map((row) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row))
      .filter((row) => row !== null);
    const own = rows.find((row) => Number(row[1]) === pid)?.[3];
    return rows.some((row) => Number(row[2]) === pid && row[3] === own);
  } catch {
    return true;
  }
}

const allPids = () => list('/proc').filter((name) => /^\d+$/.test(name)).map(Number);

/** The name in `stat` is in brackets and may hold anything, so the fields are counted from the last bracket. */
const parentOf = (pid: number) => Number(read(`/proc/${pid}/stat`).split(') ').at(-1)!.split(' ')[1]);

function read(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function list(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function target(link: string): string | undefined {
  try {
    return fs.readlinkSync(link);
  } catch {
    return undefined;
  }
}
