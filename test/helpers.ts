import { spawn, execFileSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as coverage from '@testchimp/code-coverage';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const CLI = path.join(ROOT, 'dist', 'cli.js');
const FIXTURES = path.join(ROOT, 'test', 'fixtures');
/** Test only: lets the suite run the CLI on another Node version. */
const CLI_NODE = process.env.CHIMP_TEST_NODE || process.execPath;
const CHROMIUM = process.env.CHIMP_TEST_CHROMIUM || '/opt/pw-browsers/chromium';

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
    TOY_CHROMIUM: CHROMIUM,
    TOY_OUT: out,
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
