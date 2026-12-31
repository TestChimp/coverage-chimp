import { spawn, execFileSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as coverage from '@testchimp/code-coverage';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const CLI = path.join(ROOT, 'dist', 'cli.js');
const FIXTURES = path.join(ROOT, 'test', 'fixtures');
/** Test only: lets the suite run the CLI on another Node version. */
const CLI_NODE = process.env.CHIMP_TEST_NODE || process.execPath;
/**
 * The Chromium the toy projects launch: CHIMP_TEST_CHROMIUM, else the shared one of the CI image, else the one that
 * the Playwright of test/playwrights/latest installed (`npm run test:setup`). Left unset, Playwright looks for its own.
 */
function findChromium(): string | undefined {
  if (process.env.CHIMP_TEST_CHROMIUM) return process.env.CHIMP_TEST_CHROMIUM;
  if (fs.existsSync('/opt/pw-browsers/chromium')) return '/opt/pw-browsers/chromium';
  try {
    const own = createRequire(path.join(ROOT, 'test', 'playwrights', 'latest', 'package.json'));
    const found: string = own('@playwright/test').chromium.executablePath();
    if (fs.existsSync(found)) return found;
  } catch {
    // not installed yet: the setup script does that
  }
  return undefined;
}
const CHROMIUM = findChromium();

export type Version = 'latest' | 'v140';

export interface Toy {
  dir: string;
  runDir: string;
  /** Where fixtures write what they want the test to see, outside the repo. */
  out: string;
  env: NodeJS.ProcessEnv;
}

const made: string[] = [];
process.on('exit', () => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

export function tempDir(label = 'chimp'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`));
  made.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** Copies a toy project to a temp folder with a space in its name and commits it. */
export async function makeToy(name: string, version: Version = 'latest'): Promise<Toy> {
  const base = tempDir('chimp toy (x)');
  const dir = path.join(base, 'repo');
  fs.cpSync(path.join(FIXTURES, 'toy-app'), dir, { recursive: true });
  fs.cpSync(path.join(FIXTURES, name), dir, { recursive: true });
  fs.renameSync(path.join(dir, 'gitignore'), path.join(dir, '.gitignore'));
  fs.symlinkSync(path.join(ROOT, 'test', 'playwrights', version, 'node_modules'), path.join(dir, 'node_modules'));
  const appPort = await freePort();
  const inspectorPort = await freePort();
  writeCoverageConfig(dir, inspectorPort);
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=toy', '-c', 'user.email=toy@example.invalid', 'commit', '-qm', 'toy');
  const out = path.join(base, 'out');
  fs.mkdirSync(out);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    APP_PORT: String(appPort),
    INSPECTOR_PORT: String(inspectorPort),
    ...(CHROMIUM ? { TOY_CHROMIUM: CHROMIUM } : {}),
    TOY_OUT: out,
    // Most tests read the raw log after the run. Without this it is deleted.
    COVERAGE_CHIMP_KEEP_RAW: '1',
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    http_proxy: '',
    https_proxy: '',
  };
  delete env.CI;
  delete env.FORCE_COLOR;
  delete env.NODE_TEST_CONTEXT;
  return { dir, runDir: path.join(base, 'run'), out, env };
}

function writeCoverageConfig(dir: string, inspectorPort: number): void {
  const component = (name: string, root: string, collector: object) => ({
    name,
    language: 'javascript',
    sourceRoots: [root],
    collectors: [{ ...collector, buildSha: { from: 'head' } }],
  });
  fs.mkdirSync(path.join(dir, '.testchimp'));
  fs.writeFileSync(
    path.join(dir, '.testchimp', 'coverage.json'),
    JSON.stringify({
      schemaVersion: 1,
      components: [
        component('web', 'web', { type: 'browser', sourceMaps: { from: 'served' } }),
        component('server', 'server', { type: 'node-inspector', endpoints: [`127.0.0.1:${inspectorPort}`] }),
      ],
    }),
  );
}

export function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
}

export async function withServer<T>(toy: Toy, body: () => Promise<T>): Promise<T> {
  const server = spawn(process.execPath, [`--inspect=127.0.0.1:${toy.env.INSPECTOR_PORT}`, 'server/index.cjs'], {
    cwd: toy.dir,
    env: toy.env,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.stdout!.once('data', () => resolve());
      server.once('exit', (code) => reject(new Error(`toy server exited with ${code}`)));
    });
    return await body();
  } finally {
    server.kill('SIGKILL');
  }
}

export interface Finished {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function start(args: string[], options: SpawnOptions): { child: ChildProcess; done: Promise<Finished> } {
  const child = spawn(CLI_NODE, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (d) => (stdout += d));
  child.stderr!.on('data', (d) => (stderr += d));
  const done = new Promise<Finished>((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
  return { child, done };
}

export function chimp(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<Finished> {
  return start([CLI, ...args], { env }).done;
}

export function runToy(toy: Toy, extra: string[] = []): Promise<Finished> {
  return chimp(['run', '--tests', toy.dir, '--run-dir', toy.runDir, ...extra], toy.env);
}

/** "2 passed", "1 failed" and so on, as Playwright's terminal reporters print them. */
export function counts(output: string): Record<string, number> {
  const found: Record<string, number> = {};
  for (const [, n, what] of output.matchAll(/^\s*(\d+) (passed|failed|flaky|skipped)\b/gm)) found[what] = Number(n);
  return found;
}

/** The same suite without us. */
export async function plainRun(toy: Toy): Promise<Record<string, number>> {
  const cli = path.join(toy.dir, 'node_modules', '@playwright', 'test', 'cli.js');
  const { stdout } = await start([cli, 'test', `--output=${path.join(toy.out, 'plain')}`], {
    cwd: toy.dir,
    env: toy.env,
  }).done;
  return counts(stdout);
}

export interface Post {
  method: string;
  url: string;
  body: any;
}

export function readLog(runDir: string): Post[] {
  return fs
    .readFileSync(path.join(runDir, 'collector.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function bodies(posts: Post[], suffix: string): any[] {
  return posts.filter((p) => p.url.split('?')[0].endsWith(suffix)).map((p) => p.body);
}

export function apiCalls(posts: Post[]): string[] {
  return bodies(posts, '/ingest_api_operation_interactions').flatMap((b) =>
    b.interactions.map((i: any) => `${i.httpMethod} ${i.endpoint} ${i.responseCode}`),
  );
}

/** Names of functions with at least one covered line, and of all functions in the source. */
export async function functionsRun(toy: Toy, posts: Post[]): Promise<{ run: Set<string>; all: Set<string> }> {
  const repo = await coverage.GitRepo.open(toy.dir);
  const config = coverage.loadCodeCoverageConfig(repo.root)!;
  const components = config.components.map((c) => ({ name: c.name, sourceRoots: c.sourceRoots, exclude: c.exclude ?? [] }));
  const scope = coverage.makeScope(components, { useDefaultExcludes: config.useDefaultExcludes });
  const inventory = await coverage.inventoryAtCommit(repo, (await repo.resolveCommit('HEAD'))!, { scope });
  const names = new Map([...inventory.values()].flatMap((file) => file.units.map((u) => [u.functionId, u.name])));
  const run = new Set<string>();
  for (const body of bodies(posts, '/ingest_code_function_evidence')) {
    for (const e of body.evidence) if (e.coveredRelLines.length) run.add(names.get(e.functionId) ?? e.functionId);
  }
  return { run, all: new Set(names.values()) };
}

/** Logs, from inside every Node process of the run, its TestChimp settings and every host it connects to. */
const SPY = `
const fs = require('node:fs');
const net = require('node:net');
const log = (line) => fs.appendFileSync(process.env.TOY_OUT + '/spy.jsonl', JSON.stringify(line) + '\\n');
log({ argv: process.argv.slice(1), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('TESTCHIMP_'))) });
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === 'object' ? first : { port: first, host: args[1] };
  if (!options.path) log({ host: typeof options.host === 'string' ? options.host : 'localhost' });
  return connect.apply(this, args);
};
`;

export function addSpy(toy: Toy): () => any[] {
  const spy = path.join(toy.out, 'spy.cjs');
  fs.writeFileSync(spy, SPY);
  toy.env.NODE_OPTIONS = `--require "${spy}"`;
  return () => fs.readFileSync(path.join(toy.out, 'spy.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

/** A test that writes the pids of its worker and runner, runs `body`, then hangs. */
export function addSlowSpec(toy: Toy, body = ''): void {
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'slow.spec.js'),
    `const { test } = require('@playwright/test');
     const fs = require('fs');
     test('slow', async ({ page }) => {
       await page.goto('/');
       ${body}
       fs.writeFileSync(process.env.TOY_OUT + '/started.tmp', JSON.stringify({ worker: process.pid, runner: process.ppid }));
       fs.renameSync(process.env.TOY_OUT + '/started.tmp', process.env.TOY_OUT + '/started');
       await new Promise((r) => setTimeout(r, 60000));
     });`,
  );
}

export async function until(what: string, check: () => boolean, seconds = 30): Promise<void> {
  for (let i = 0; i < seconds * 10; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export function readOut(toy: Toy, file: string): any {
  return JSON.parse(fs.readFileSync(path.join(toy.out, file), 'utf8'));
}

/** Running, and not merely waiting to be reaped. */
export function alive(pid: number): boolean {
  try {
    return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim());
  } catch {
    return false;
  }
}

export function descendants(root: number): number[] {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((row) => row.trim().split(/\s+/).map(Number) as [number, number]);
  const found: number[] = [];
  for (let next = [root]; next.length; ) {
    next = rows.filter(([, parent]) => next.includes(parent)).map(([pid]) => pid);
    found.push(...next);
  }
  return found;
}
