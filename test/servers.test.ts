/** Servers the run starts: measuring them and stopping them cleanly, with no edit of the project's config. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import {
  CLI, ROOT, addSlowSpec, addSpy, alive, descendants, functionsRun, git, makeToy, readLog, readOut, start, until,
  type Toy, type Version,
} from './helpers.ts';

const PYTHON_ENV = path.join(ROOT, 'test', 'python', '.venv');

const PYTHON_SERVER = `
import json, multiprocessing, os, signal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

def used():
    return {"py": "used"}

def unused():
    return "unused"

def in_fork():
    return "forked"

def killed_worker():
    os.kill(os.getpid(), signal.SIGKILL)

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        worker = {"/api/fork": in_fork, "/api/killed": killed_worker}.get(self.path)
        if worker:
            process = multiprocessing.get_context("fork").Process(target=worker)
            process.start()
            process.join()
        body = json.dumps(used() if self.path == "/api/used" else {}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass

if os.environ.get("PY_IGNORES_SIGTERM"):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if os.environ.get("PY_RENAMES"):
    # What setproctitle does, and so gunicorn, celery and uWSGI: the command line no longer says "python".
    import ctypes
    with open("/proc/self/stat") as stat:
        fields = stat.read().rsplit(")", 1)[1].split()
    start, end = int(fields[45]), int(fields[46])
    ctypes.memmove(start, b"worker".ljust(end - start, b"\\0"), end - start)
with open(os.environ["TOY_OUT"] + "/py.pid", "w") as file:
    file.write(str(os.getpid()))
ThreadingHTTPServer(("127.0.0.1", int(os.environ["PY_PORT"])), Handler).serve_forever()
`;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function edit(file: string, from: string, to: string): void {
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(from), `${from} not in ${file}`);
  fs.writeFileSync(file, text.replace(from, to));
}

function addComponent(toy: Toy, component: object): void {
  const file = path.join(toy.dir, '.testchimp', 'coverage.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.components.push(component);
  fs.writeFileSync(file, JSON.stringify(config));
}

/** More entries for the toy's `webServer`, which becomes a list. */
function addWebServer(toy: Toy, entry: string): void {
  const file = path.join(toy.dir, 'playwright.config.js');
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(
    file,
    `${text}\nmodule.exports.webServer = [].concat(module.exports.webServer ?? [], ${entry});\n`,
  );
}

function commit(toy: Toy): void {
  const run = (...args: string[]) => git(toy.dir, ...args);
  run('add', '-A');
  run('-c', 'user.name=toy', '-c', 'user.email=toy@example.invalid', 'commit', '-qm', 'more');
}

/** A Python server started by `webServer`, with coverage settings of the project's own that must not matter. */
async function addPython(
  toy: Toy,
  options: { start?: boolean; flags?: string; prefix?: string; command?: string; paths?: string[] } = {},
): Promise<void> {
  const port = await freePort();
  toy.env.PY_PORT = String(port);
  toy.env.TOY_PYTHON = path.join(PYTHON_ENV, 'bin', 'python');
  toy.env.VIRTUAL_ENV = PYTHON_ENV;
  fs.mkdirSync(path.join(toy.dir, 'py'));
  fs.writeFileSync(path.join(toy.dir, 'py', 'server.py'), PYTHON_SERVER);
  fs.writeFileSync(path.join(toy.dir, '.coveragerc'), '[run]\nomit = py/*\ndynamic_context = test_function\n');
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'py.spec.js'),
    `const { test, expect } = require('@playwright/test');
     test('python', async ({ request }) => {
       for (const path of ${JSON.stringify(['/api/used', ...(options.paths ?? [])])}) {
         expect((await request.get('http://127.0.0.1:${port}' + path)).status()).toBe(200);
       }
     });`,
  );
  addComponent(toy, {
    name: 'py',
    language: 'python',
    sourceRoots: ['py'],
    collectors: [{ type: 'coverage-py', dataDir: '.testchimp/coverage-py', buildSha: { from: 'head' } }],
  });
  if (options.start !== false) {
    const command = options.command ?? `${options.prefix ?? ''}"$TOY_PYTHON" ${options.flags ?? ''} py/server.py`;
    addWebServer(
      toy,
      `{ command: ${JSON.stringify(command)}, url: 'http://127.0.0.1:${port}', reuseExistingServer: false }`,
    );
  }
  commit(toy);
}

/**
 * A second Python server on its own port, after `addPython`. `file` decides which component it belongs to, `flags` go to
 * its Python.
 */
async function addSecondPython(toy: Toy, file: string, flags = '', args = ''): Promise<void> {
  const port = await freePort();
  toy.env.PY2_PORT = String(port);
  fs.mkdirSync(path.join(toy.dir, path.dirname(file)), { recursive: true });
  const source = PYTHON_SERVER.replaceAll('PY_PORT', 'PY2_PORT').replace('/py.pid', '/py2.pid');
  fs.writeFileSync(path.join(toy.dir, file), source.replace('def used():', 'def used_second():').replace('used() if', 'used_second() if'));
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'py2.spec.js'),
    `const { test, expect } = require('@playwright/test');
     test('second python', async ({ request }) => {
       expect((await request.get('http://127.0.0.1:${port}/api/used')).status()).toBe(200);
     });`,
  );
  const command = `"$TOY_PYTHON" ${flags} ${file} ${args}`;
  addWebServer(toy, `{ command: ${JSON.stringify(command)}, url: 'http://127.0.0.1:${port}', reuseExistingServer: false }`);
  commit(toy);
}

const addSecondComponent = (toy: Toy) =>
  addComponent(toy, {
    name: 'second',
    language: 'python',
    sourceRoots: ['py2'],
    collectors: [{ type: 'coverage-py', dataDir: '.testchimp/coverage-py', buildSha: { from: 'head' } }],
  });

const inspect = (toy: Toy) => ['--inspect', `${toy.env.APP_PORT}:${toy.env.INSPECTOR_PORT}`];

function startRun(toy: Toy, extra: string[] = []) {
  return start([CLI, 'run', '--tests', toy.dir, '--run-dir', toy.runDir, '--json', ...extra], { env: toy.env });
}

async function run(toy: Toy, extra: string[] = []) {
  const result = await startRun(toy, extra).done;
  const json = JSON.parse(result.stdout);
  const collectors: Record<string, { status: string; reason?: string; note?: string }> = Object.fromEntries(
    (json.collectors ?? []).map((c: any) => [`${c.component}/${c.type}`, c]),
  );
  return { ...result, json, collectors };
}

function assertMeasured(result: Awaited<ReturnType<typeof run>>, ...names: string[]): void {
  assert.equal(result.code, 0, result.stderr);
  for (const name of names) {
    assert.equal(result.collectors[name]?.status, 'measured', `${name}: ${result.collectors[name]?.reason}\n${result.stderr}`);
  }
}

function assertNotMeasured(result: Awaited<ReturnType<typeof run>>, name: string, reason: RegExp): void {
  assert.equal(result.collectors[name]?.status, 'not_measured', JSON.stringify(result.json.collectors) + result.stderr);
  assert.match(result.collectors[name]!.reason!, reason);
  assert.match(result.stderr, new RegExp(`${name.split('/')[0]} \\(${name.split('/')[1]}\\) was not measured`));
}

async function assertSameFunctions(toy: Toy, ran: string[], notRan: string[]): Promise<void> {
  const { run: executed, all } = await functionsRun(toy, readLog(toy.runDir));
  for (const name of ran) assert.ok(executed.has(name), `${name} not run: ${[...executed]}`);
  for (const name of notRan) {
    assert.ok(all.has(name), `${name} not found`);
    assert.ok(!executed.has(name), `${name} run`);
  }
}

for (const version of ['latest', 'v140'] as Version[]) {
  test(`the project's webServer is measured before Playwright kills it (Playwright ${version})`, async () => {
    const toy = await makeToy('toy-webserver', version);
    const result = await run(toy, inspect(toy));
    assertMeasured(result, 'web/browser', 'server/node-inspector');
    await assertSameFunctions(toy, ['greet', 'hello'], ['unused', 'never']);
    assert.ok(!alive(readOut(toy, 'server.json').pid));
  });
}

test('two servers are both measured', async () => {
  const toy = await makeToy('toy-webserver');
  const [port, inspector] = [await freePort(), await freePort()];
  fs.mkdirSync(path.join(toy.dir, 'second'));
  fs.writeFileSync(
    path.join(toy.dir, 'second', 'index.cjs'),
    `const http = require('node:http');
     function otherHello() { return 'other'; }
     function otherNever() { return 'never'; }
     http.createServer((req, res) => res.end(req.url === '/other' ? otherHello() : 'ok')).listen(${port}, '127.0.0.1');`,
  );
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'other.spec.js'),
    `const { test, expect } = require('@playwright/test');
     test('other', async ({ request }) => {
       expect(await (await request.get('http://127.0.0.1:${port}/other')).text()).toBe('other');
     });`,
  );
  addWebServer(toy, `{ command: 'node second/index.cjs', port: ${port}, reuseExistingServer: false }`);
  addComponent(toy, {
    name: 'second',
    language: 'javascript',
    sourceRoots: ['second'],
    collectors: [{ type: 'node-inspector', endpoints: [`127.0.0.1:${inspector}`], buildSha: { from: 'head' } }],
  });
  commit(toy);
  const result = await run(toy, [...inspect(toy), '--inspect', `${port}:${inspector}`]);
  assertMeasured(result, 'server/node-inspector', 'second/node-inspector');
  await assertSameFunctions(toy, ['hello', 'otherHello'], ['never', 'otherNever']);
});

test('a port check with a plain net server does not take the inspector', async () => {
  const toy = await makeToy('toy-webserver');
  fs.writeFileSync(
    path.join(toy.dir, 'server', 'checked.cjs'),
    `const probe = require('node:net').createServer();
     probe.listen(Number(process.env.APP_PORT), '127.0.0.1', () => probe.close(() => {
       require('node:child_process').spawn(process.execPath, ['server/index.cjs'], { stdio: 'inherit' });
     }));`,
  );
  edit(path.join(toy.dir, 'playwright.config.js'), 'exec node server/index.cjs', 'exec node server/checked.cjs');
  commit(toy);
  assertMeasured(await run(toy, inspect(toy)), 'server/node-inspector');
});

test('an app that was already running is reported as not measured, with the reason', async () => {
  const toy = await makeToy('toy-webserver');
  edit(path.join(toy.dir, 'playwright.config.js'), 'reuseExistingServer: false', 'reuseExistingServer: true');
  commit(toy);
  const server = spawn(process.execPath, ['server/index.cjs'], { cwd: toy.dir, env: toy.env, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((resolve) => server.stdout.once('data', resolve));
  try {
    const result = await run(toy, inspect(toy));
    assert.equal(result.code, 0, result.stderr);
    assertNotMeasured(result, 'server/node-inspector', /already listening/);
    assert.equal(result.collectors['web/browser']?.status, 'measured');
    assert.ok(alive(server.pid!), 'their app was stopped');
  } finally {
    server.kill('SIGKILL');
  }
});

test('a server whose app port cannot be worked out is not measured, and the reason says what to pass', async () => {
  const toy = await makeToy('toy-webserver');
  // A frontend dev server only, so nothing the config starts runs the backend.
  edit(path.join(toy.dir, 'playwright.config.js'), 'exec node server/index.cjs', ': vite && exec node server/index.cjs');
  commit(toy);
  const result = await run(toy);
  assert.equal(result.code, 0, result.stderr);
  assertNotMeasured(result, 'server/node-inspector', /No webServer entry.*--inspect <app port>:\d+/);
});

test('a webServer start we do not recognise is an error, not a run with real settings reported as fine', async () => {
  const toy = await makeToy('toy-webserver');
  // A Playwright whose internal function has another name.
  const modules = path.join(toy.dir, 'node_modules');
  const real = fs.realpathSync(modules);
  fs.unlinkSync(modules);
  fs.cpSync(real, modules, { recursive: true });
  const runner = path.join(modules, 'playwright', 'lib', 'runner', 'index.js');
  fs.writeFileSync(runner, fs.readFileSync(runner, 'utf8').replaceAll('_startProcess', '_launchServer'));
  const result = await run(toy, inspect(toy));
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.json.ok, false);
  assert.match(result.json.error, /does not recognise/);
});

for (const version of ['latest', 'v140'] as Version[]) {
  test(`a Python server writes its data when Playwright stops it (Playwright ${version})`, async () => {
    const toy = await makeToy('toy-webserver', version);
    await addPython(toy);
    const spied = addSpy(toy);
    const result = await run(toy, inspect(toy));
    assertMeasured(result, 'py/coverage-py', 'server/node-inspector', 'web/browser');
    await assertSameFunctions(toy, ['used', 'hello', 'greet'], ['unused', 'never']);
    assert.ok(!alive(Number(fs.readFileSync(path.join(toy.out, 'py.pid'), 'utf8'))));
    assert.ok(spied().some((line) => line.argv?.includes('collect')), 'coverage collect did not run');
    for (const line of spied()) {
      if (line.host) assert.ok(['127.0.0.1', 'localhost', '::1'].includes(line.host), `connected to ${line.host}`);
    }
    assert.ok(!fs.existsSync(path.join(toy.dir, '.testchimp', 'coverage-py')), 'wrote into the repo');
  });
}

test('a Python server that ignores SIGTERM is killed after 10 seconds, and is not measured', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  toy.env.PY_IGNORES_SIGTERM = '1';
  const began = Date.now();
  const result = await run(toy, inspect(toy));
  assert.ok(Date.now() - began >= 10_000, 'killed too soon');
  assert.equal(result.code, 0, result.stderr);
  assertNotMeasured(result, 'py/coverage-py', /killed/);
  assert.equal(result.collectors['server/node-inspector']?.status, 'measured');
  assert.ok(!alive(Number(fs.readFileSync(path.join(toy.out, 'py.pid'), 'utf8'))));
});

test('a Python server that wrote no data is not measured', async () => {
  const toy = await makeToy('toy-webserver');
  // Without `site`, coverage.py never starts.
  await addPython(toy, { flags: '-S' });
  const result = await run(toy, inspect(toy));
  assert.equal(result.code, 0, result.stderr);
  assertNotMeasured(result, 'py/coverage-py', /no data/);
});

test('a Python server that Playwright did not start is not measured', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy, { start: false });
  fs.rmSync(path.join(toy.dir, 'tests', 'py.spec.js'));
  const result = await run(toy, inspect(toy));
  assert.equal(result.code, 0, result.stderr);
  assertNotMeasured(result, 'py/coverage-py', /no data.*Playwright/);
});

for (const [what, signals] of [
  ['Ctrl+C', ['SIGINT']],
  ['Ctrl+C twice', ['SIGINT', 'SIGINT']],
  ['SIGTERM', ['SIGTERM']],
] as const) {
  test(`${what} with two servers: exit 130, nothing left running, no raw data`, async () => {
    const toy = await makeToy('toy-webserver');
    await addPython(toy);
    addSlowSpec(toy);
    delete toy.env.COVERAGE_CHIMP_KEEP_RAW;
    const { child, done } = startRun(toy, [...inspect(toy), '--', 'slow']);
    await until('the slow test', () => fs.existsSync(path.join(toy.out, 'started')));
    const pids = descendants(child.pid!);
    assert.ok(pids.length >= 5, `Playwright, worker, two servers and browser: ${pids}`);
    for (const [i, signal] of signals.entries()) {
      if (i) await new Promise((r) => setTimeout(r, 700));
      child.kill(signal);
    }
    const result = await done;
    assert.equal(result.code, 130, result.stderr);
    await until(`processes ${pids.join(' ')} to end`, () => !pids.some(alive), 10);
    for (const name of ['collector.jsonl', 'coverage', 'test-results', 'python', 'tmp']) {
      assert.ok(!fs.existsSync(path.join(toy.runDir, name)), `${name} is left behind`);
    }
  });
}

test('the second Ctrl+C does not wait for a server that will not stop', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  toy.env.PY_IGNORES_SIGTERM = '1';
  addSlowSpec(toy);
  const { child, done } = startRun(toy, ['--', 'slow']);
  await until('the slow test', () => fs.existsSync(path.join(toy.out, 'started')));
  const python = Number(fs.readFileSync(path.join(toy.out, 'py.pid'), 'utf8'));
  child.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 1500));
  const began = Date.now();
  child.kill('SIGINT');
  const result = await done;
  assert.ok(Date.now() - began < 5_000, `waited ${Date.now() - began} ms`);
  assert.equal(result.code, 130, result.stderr);
  await until('the server to end', () => !alive(python), 5);
});

test('a Next.js standalone build is mapped to the repo', async () => {
  const toy = await makeToy('toy-webserver');
  // As `next build` leaves it: the source map is beside the chunk in `.next`, and only the chunk is copied.
  fs.writeFileSync(
    path.join(toy.dir, 'build.cjs'),
    `const fs = require('node:fs');
     const source = fs.readFileSync('server/index.cjs', 'utf8');
     fs.mkdirSync('.next/server', { recursive: true });
     fs.mkdirSync('.next/standalone/.next/server', { recursive: true });
     const mappings = source.split('\\n').map((_, i) => (i ? 'AACA' : 'AAAA')).join(';');
     const map = { version: 3, sources: ['../../server/index.cjs'], names: [], mappings };
     fs.writeFileSync('.next/server/index.cjs.map', JSON.stringify(map));
     fs.writeFileSync('.next/server/index.cjs', source + '\\n//# sourceMapping' + 'URL=index.cjs.map\\n');
     fs.copyFileSync('.next/server/index.cjs', '.next/standalone/.next/server/index.cjs');
     fs.cpSync('web', '.next/standalone/.next/web', { recursive: true });`,
  );
  edit(
    path.join(toy.dir, 'playwright.config.js'),
    'exec node server/index.cjs',
    'node build.cjs && exec node .next/standalone/.next/server/index.cjs',
  );
  fs.appendFileSync(path.join(toy.dir, '.gitignore'), '.next\n');
  commit(toy);
  const result = await run(toy, inspect(toy));
  assertMeasured(result, 'server/node-inspector');
  await assertSameFunctions(toy, ['hello'], ['never']);
});

/** A stand-in for Next.js: its build reads the default config the way the real one does. */
function addFakeNext(toy: Toy, configShared: string): void {
  const dist = path.join(toy.dir, 'fake', 'node_modules', 'next', 'dist');
  fs.mkdirSync(path.join(dist, 'server'), { recursive: true });
  fs.mkdirSync(path.join(dist, 'bin'));
  fs.writeFileSync(path.join(dist, 'server', 'config-shared.js'), configShared);
  fs.writeFileSync(
    path.join(dist, 'bin', 'next'),
    `const shared = require('../server/config-shared.js');
     require('fs').writeFileSync(process.env.TOY_OUT + '/next-maps', String(shared.defaultConfig?.productionBrowserSourceMaps));`,
  );
  edit(
    path.join(toy.dir, 'playwright.config.js'),
    'exec node server/index.cjs',
    'node fake/node_modules/next/dist/bin/next build && exec node server/index.cjs',
  );
}

/** As in Next 16: a getter that cannot be redefined. */
const NEXT_CONFIG = `
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const defaultConfig = Object.freeze({ productionBrowserSourceMaps: false, other: 1 });
Object.defineProperty(exports, "defaultConfig", { enumerable: true, get: function() { return defaultConfig; } });
`;

test('--next-browser-maps turns on browser source maps for a build in the run, and only then', async () => {
  const toy = await makeToy('toy-webserver');
  addFakeNext(toy, NEXT_CONFIG);
  commit(toy);
  assert.equal((await run(toy)).code, 0);
  assert.equal(fs.readFileSync(path.join(toy.out, 'next-maps'), 'utf8'), 'false');
  toy.runDir += '-2';
  const result = await run(toy, ['--next-browser-maps']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(toy.out, 'next-maps'), 'utf8'), 'true');
});

test('--next-browser-maps leaves an unexpected Next.js alone and says so', async () => {
  const toy = await makeToy('toy-webserver');
  addFakeNext(toy, 'exports.somethingElse = {};');
  commit(toy);
  const result = await run(toy, ['--next-browser-maps']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(toy.out, 'next-maps'), 'utf8'), 'undefined');
  assert.match(result.stderr, /browser source maps/);
});

test("the user's server keeps its own fetch and module loading", async () => {
  const toy = await makeToy('toy-webserver');
  const fake = path.join(toy.dir, 'server', 'node_modules', 'playwright');
  fs.mkdirSync(fake, { recursive: true });
  fs.writeFileSync(path.join(fake, 'test.js'), 'module.exports = { test: () => {} };');
  // The line our ES module hook rewrites inside Playwright's processes.
  fs.writeFileSync(
    path.join(fake, 'test.mjs'),
    "import playwright from './test.js';\nexport const rewritten = typeof __chimpRequire !== 'undefined';\n",
  );
  fs.writeFileSync(
    path.join(toy.dir, 'server', 'probe.mjs'),
    `import fs from 'node:fs';
     const { rewritten } = await import('./node_modules/playwright/test.mjs');
     fs.writeFileSync(process.env.TOY_OUT + '/probe.json', JSON.stringify({ rewritten, fetch: String(globalThis.fetch) }));
     await import('./index.cjs');`,
  );
  edit(path.join(toy.dir, 'playwright.config.js'), 'exec node server/index.cjs', 'exec node server/probe.mjs');
  commit(toy);
  assert.equal((await run(toy)).code, 0);
  const probe = readOut(toy, 'probe.json');
  assert.ok(!probe.fetch.includes('refused download'), probe.fetch);
  assert.equal(probe.rewritten, false, 'our module hook is in their server');
});

test('an inspector port that another process holds is named as the reason', async () => {
  const toy = await makeToy('toy-webserver');
  const holder = net.createServer().listen(Number(toy.env.INSPECTOR_PORT), '127.0.0.1');
  try {
    const result = await run(toy, inspect(toy));
    assert.equal(result.code, 0, result.stderr);
    assertNotMeasured(result, 'server/node-inspector', /could not be opened/);
  } finally {
    holder.close();
  }
});

/** Another copy of the toy's app, on a port of its own, with its inspector on the toy's inspector port. */
async function holdInspector(toy: Toy): Promise<() => void> {
  const port = await freePort();
  const holder = spawn(process.execPath, [`--inspect=127.0.0.1:${toy.env.INSPECTOR_PORT}`, 'server/index.cjs'], {
    cwd: toy.dir,
    env: { ...toy.env, APP_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  // It does things of its own during the run, which must not end up in the result.
  const busy = setInterval(() => void fetch(`http://127.0.0.1:${port}/api/never`).catch(() => {}), 100);
  return () => {
    clearInterval(busy);
    holder.kill('SIGKILL');
  };
}

/** The toy's server, started by the test as a user would, before the run. */
async function userServer(toy: Toy, flags: string[]): Promise<() => void> {
  edit(path.join(toy.dir, 'playwright.config.js'), 'reuseExistingServer: false', 'reuseExistingServer: true');
  commit(toy);
  const server = spawn(process.execPath, [...flags, 'server/index.cjs'], {
    cwd: toy.dir,
    env: toy.env,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise((resolve) => server.stdout.once('data', resolve));
  return () => void server.kill('SIGKILL');
}

function editCollectors(toy: Toy, change: (collectors: any[]) => void): void {
  const file = path.join(toy.dir, '.testchimp', 'coverage.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(config.components.find((c: any) => c.name === 'server').collectors);
  fs.writeFileSync(file, JSON.stringify(config));
  commit(toy);
}

function editConfig(toy: Toy, change: (component: any) => void): void {
  const file = path.join(toy.dir, '.testchimp', 'coverage.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.components.forEach(change);
  fs.writeFileSync(file, JSON.stringify(config));
}
const command = (toy: Toy, from: string, to: string) => edit(path.join(toy.dir, 'playwright.config.js'), from, to);

test('another app holding the inspector port is not taken for the one under test', async () => {
  const toy = await makeToy('toy-webserver');
  const stop = await holdInspector(toy);
  try {
    const result = await run(toy, inspect(toy));
    assert.equal(result.code, 0, result.stderr);
    assertNotMeasured(result, 'server/node-inspector', /could not be opened/);
  } finally {
    stop();
  }
});

test('a cluster with two workers on one port is not measured', async () => {
  const toy = await makeToy('toy-webserver');
  fs.writeFileSync(
    path.join(toy.dir, 'server', 'cluster.cjs'),
    `const cluster = require('node:cluster');
     if (cluster.isPrimary) { cluster.fork(); cluster.fork(); } else require('./index.cjs');`,
  );
  command(toy, 'exec node server/index.cjs', 'exec node server/cluster.cjs');
  commit(toy);
  const result = await run(toy, inspect(toy));
  assert.equal(result.code, 0, result.stderr);
  assertNotMeasured(result, 'server/node-inspector', /more than one|could not be opened/i);
});

test('a second endpoint that nothing answers on means not measured', async () => {
  const toy = await makeToy('toy-webserver');
  const [port, dead] = [await freePort(), await freePort()];
  editCollectors(toy, (collectors) => collectors[0].endpoints.push(`127.0.0.1:${dead}`));
  const result = await run(toy, [...inspect(toy), '--inspect', `${port}:${dead}`]);
  assert.equal(result.code, 0, result.stderr);
  assertNotMeasured(result, 'server/node-inspector', new RegExp(String(port)));
});

test('one dead node collector of two means the whole component is not measured', async () => {
  const toy = await makeToy('toy-webserver');
  const dead = await freePort();
  editCollectors(toy, (collectors) => collectors.unshift({ ...collectors[0], endpoints: [`127.0.0.1:${dead}`] }));
  const result = await run(toy, inspect(toy));
  assert.equal(result.code, 0, result.stderr);
  const server = result.json.collectors.filter((c: any) => c.component === 'server');
  assert.deepEqual(server.map((c: any) => c.status), ['not_measured', 'not_measured'], JSON.stringify(server));
});

test('a server the user started is measured when --inspect names it and it holds the inspector itself', async () => {
  const toy = await makeToy('toy-webserver');
  const stop = await userServer(toy, [`--inspect=127.0.0.1:${toy.env.INSPECTOR_PORT}`]);
  try {
    assertMeasured(await run(toy, inspect(toy)), 'server/node-inspector');
  } finally {
    stop();
  }
});

test("a server the user started is not measured when another process has the inspector port", async () => {
  const toy = await makeToy('toy-webserver');
  const stop = await userServer(toy, []);
  const release = await holdInspector(toy);
  try {
    const result = await run(toy, inspect(toy));
    assert.equal(result.code, 0, result.stderr);
    assertNotMeasured(result, 'server/node-inspector', /another process|already listening/);
  } finally {
    release();
    stop();
  }
});

/** The toy's server exits by itself when asked to. */
function addExit(toy: Toy): void {
  edit(
    path.join(toy.dir, 'server', 'index.cjs'),
    "if (req.url === '/api/never')",
    "if (req.url === '/api/exit') return res.end('bye', () => process.exit(0));\n  if (req.url === '/api/never')",
  );
}

test('a server that exits by itself exits as it would without us, and a restarted one is not measured', { timeout: 120_000 }, async () => {
  const toy = await makeToy('toy-webserver');
  addExit(toy);
  command(toy, 'exec node server/index.cjs', 'while true; do node server/index.cjs; done');
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'exit.spec.js'),
    `const { test, expect } = require('@playwright/test');
     test('restart', async ({ request }) => {
       await request.get('/api/hello');
       await request.get('/api/exit');
       const up = () => request.get('/api/hello', { timeout: 1000 }).then((r) => r.status(), () => 0);
       await new Promise((r) => setTimeout(r, 500));
       await expect.poll(up, { timeout: 15000 }).toBe(200);
     });`,
  );
  commit(toy);
  const result = await run(toy, inspect(toy));
  assert.match(result.stderr, /3 passed/, result.stderr);
  assert.doesNotMatch(result.stderr, /Waiting for the debugger to disconnect/);
  assertNotMeasured(result, 'server/node-inspector', /restarted|exited by itself/);
});

test('a server that exits by itself for good is not measured', { timeout: 120_000 }, async () => {
  const toy = await makeToy('toy-webserver');
  addExit(toy);
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'zz-exit.spec.js'),
    `const { test } = require('@playwright/test');
     test('exit', async ({ request }) => {
       await request.get('/api/exit');
       await new Promise((r) => setTimeout(r, 2000));
     });`,
  );
  commit(toy);
  const result = await run(toy, inspect(toy));
  assert.doesNotMatch(result.stderr, /Waiting for the debugger to disconnect/);
  assertNotMeasured(result, 'server/node-inspector', /exited by itself/);
});

/** A server with enough code that reading its coverage takes seconds, and a SIGTERM handler with work to do. */
function addCleanup(toy: Toy, gracefulTimeout: number): void {
  const many = path.join(toy.dir, 'server', 'many');
  fs.mkdirSync(many);
  const functions = Array.from({ length: 100 }, (_, i) => `function f${i}(a) { return a > ${i} ? a : ${i}; }\nf${i}(1);`).join('\n');
  for (let i = 0; i < 1500; i++) fs.writeFileSync(path.join(many, `m${i}.cjs`), `${functions}\n`);
  fs.writeFileSync(
    path.join(toy.dir, 'server', 'cleans.cjs'),
    `for (let i = 0; i < 1500; i++) require('./many/m' + i + '.cjs');
     process.on('SIGTERM', () => setTimeout(() => {
       require('node:fs').writeFileSync(process.env.TOY_OUT + '/cleaned', 'yes');
       process.exit(0);
     }, 50));
     require('./index.cjs');`,
  );
  command(toy, 'exec node server/index.cjs', 'exec node server/cleans.cjs');
  command(
    toy,
    'reuseExistingServer: false,',
    `reuseExistingServer: false,\n    gracefulShutdown: { signal: 'SIGTERM', timeout: ${gracefulTimeout} },`,
  );
  commit(toy);
}

test("a short gracefulShutdown timeout gives up coverage, never the server's own cleanup", async () => {
  const toy = await makeToy('toy-webserver');
  addCleanup(toy, 150);
  const result = await run(toy, inspect(toy));
  assert.ok(fs.existsSync(path.join(toy.out, 'cleaned')), `the cleanup did not run\n${result.stderr}`);
  // How much is read in 150 ms depends on the machine. With all of it, the report is over its limit of functions.
  if (result.code === 1) return assert.match(result.json.error, /50,000 functions/);
  assert.equal(result.code, 0, result.stderr);
  const server = result.collectors['server/node-inspector']!;
  if (server.status !== 'measured') assert.match(server.reason!, /gracefulShutdown/);
});

test('with time to spare the server is measured and cleans up', async () => {
  const toy = await makeToy('toy-webserver');
  addCleanup(toy, 30_000);
  const result = await run(toy, inspect(toy));
  // The 150,000 functions of this project are over the limit of a report.
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.json.error, /50,000 functions/);
  assert.ok(fs.existsSync(path.join(toy.out, 'cleaned')));
});

test('collectors we do not support cannot touch files in their folders', async () => {
  const toy = await makeToy('toy-webserver');
  const planted = [
    ['go', 'covmeta.abc'],
    ['go', 'covcounters.abc.1.1'],
    ['dotnet', 'coverage.cobertura.xml'],
    ['rust', 'toy-1.profraw'],
    ['container', '.coverage.host.1'],
  ].map(([dir, file]) => path.join(toy.dir, '.testchimp', dir!, file!));
  for (const file of planted) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'mine');
  }
  const collectors = [
    { type: 'go-cover', mode: 'deferred', coverDir: '.testchimp/go' },
    { type: 'dotnet-coverage', mode: 'deferred', reportPath: '.testchimp/dotnet/coverage.cobertura.xml' },
    { type: 'rust-llvm-cov', mode: 'deferred', profileDir: '.testchimp/rust', binary: 'bin/toy' },
    { type: 'coverage-py', dataDir: '.testchimp/container', container: 'api' },
  ];
  collectors.forEach((collector, i) =>
    addComponent(toy, { name: `other${i}`, sourceRoots: ['server'], collectors: [{ ...collector, buildSha: { from: 'head' } }] }),
  );
  commit(toy);
  const result = await run(toy, inspect(toy));
  assertMeasured(result, 'server/node-inspector', 'web/browser');
  for (const [i, { type }] of collectors.entries()) {
    assert.equal(result.collectors[`other${i}/${type}`]?.status, 'not_supported');
  }
  for (const file of planted) assert.equal(fs.existsSync(file) && fs.readFileSync(file, 'utf8'), 'mine', file);
});

test('a killed Python server is not measured, whatever its process is called', { skip: process.platform !== 'linux' }, async () => {
  const toy = await makeToy('toy-webserver');
  // Another Python process writes its data first, so that there is a result to be wrong about.
  await addPython(toy, { prefix: '"$TOY_PYTHON" py/once.py && exec ' });
  fs.writeFileSync(path.join(toy.dir, 'py', 'once.py'), 'def once():\n    return 1\n\nonce()\n');
  commit(toy);
  toy.env.PY_IGNORES_SIGTERM = '1';
  toy.env.PY_RENAMES = '1';
  const result = await run(toy, inspect(toy));
  assert.equal(result.code, 0, result.stderr);
  assertNotMeasured(result, 'py/coverage-py', /killed/);
});

test('what a forked Python worker ran is in the result', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy, { paths: ['/api/fork'] });
  const result = await run(toy, inspect(toy));
  assertMeasured(result, 'py/coverage-py');
  await assertSameFunctions(toy, ['used', 'in_fork'], ['unused']);
});

test('a Python worker that ends without writing its data means not measured', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy, { paths: ['/api/killed'] });
  const result = await run(toy, inspect(toy));
  assert.equal(result.code, 0, result.stderr);
  assertNotMeasured(result, 'py/coverage-py', /without writing/);
});

test('a command that sets PYTHONPATH itself is still measured', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy, { prefix: 'PYTHONPATH=py ' });
  assertMeasured(await run(toy, inspect(toy)), 'py/coverage-py');
});

test("the project's gevent concurrency is kept in the settings coverage.py gets", async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  fs.writeFileSync(path.join(toy.dir, '.coveragerc'), '[run]\nconcurrency = gevent\n');
  commit(toy);
  await run(toy, inspect(toy));
  const settings = fs.readFileSync(path.join(toy.runDir, 'python', 'server.coveragerc'), 'utf8');
  assert.match(settings, /^concurrency = gevent$/m);
  assert.match(settings, /^patch = _exit$/m);
});

// Each of these starts the server in a plain run, so it has to start under us too, hook or no hook.
for (const [how, command] of [
  ['a script that replaces PYTHONPATH', 'sh serve.sh'],
  ['python -I', '"$TOY_PYTHON" -I -m coverage run py/server.py'],
] as const) {
  test(`a server started with coverage run starts when our hook cannot load: ${how}`, async () => {
    const toy = await makeToy('toy-webserver');
    await addPython(toy, { command });
    fs.writeFileSync(path.join(toy.dir, 'serve.sh'), 'PYTHONPATH=py exec "$TOY_PYTHON" -m coverage run py/server.py\n');
    commit(toy);
    const result = await run(toy, inspect(toy));
    assert.equal(result.code, 0, result.stderr);
    assertNotMeasured(result, 'py/coverage-py', /hook/);
  });
}

test('a server started with coverage run is measured when our hook loads', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy, { command: '"$TOY_PYTHON" -m coverage run py/server.py' });
  assertMeasured(await run(toy, inspect(toy)), 'py/coverage-py');
  await assertSameFunctions(toy, ['used'], ['unused']);
});

// The run folder of every toy has a space and brackets in its path.
for (const [how, command] of [
  ['single quotes', `sh -c 'cd . && PYTHONPATH=py "$TOY_PYTHON" py/server.py'`],
  ['double quotes', 'sh -c "cd . && PYTHONPATH=py $TOY_PYTHON_BARE py/server.py"'],
  ['env', 'env PYTHONPATH=py "$TOY_PYTHON" py/server.py'],
] as const) {
  test(`a command that sets PYTHONPATH inside ${how} still starts and is measured`, async () => {
    const toy = await makeToy('toy-webserver');
    toy.env.TOY_PYTHON_BARE = path.join(PYTHON_ENV, 'bin', 'python');
    await addPython(toy, { command });
    assertMeasured(await run(toy, inspect(toy)), 'py/coverage-py');
  });
}

test("the hook's folder outside the run folder is deleted with the raw data", async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  toy.env.COVERAGE_CHIMP_KEEP_RAW = '';
  toy.env.TMPDIR = path.join(toy.out, 'tmp');
  fs.mkdirSync(toy.env.TMPDIR);
  assertMeasured(await run(toy, inspect(toy)), 'py/coverage-py');
  assert.deepEqual(fs.readdirSync(toy.env.TMPDIR).filter((name) => name.startsWith('coverage-chimp-')), []);
});

test('two Python servers with our hook are both measured, each as its own component', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  addSecondComponent(toy);
  await addSecondPython(toy, 'py2/server.py');
  assertMeasured(await run(toy, inspect(toy)), 'py/coverage-py', 'second/coverage-py');
});

// Both servers' scripts are under a source root, so which components the unvouched one reaches cannot be told.
test('a Python server without our hook inside a source root blocks every Python component', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  addSecondComponent(toy);
  await addSecondPython(toy, 'py2/server.py', '-I -m coverage run');
  const result = await run(toy, inspect(toy));
  assertNotMeasured(result, 'py/coverage-py', /without our hook/);
  assertNotMeasured(result, 'second/coverage-py', /without our hook/);
});

// The review's case: what the server of `second` ran of `py` would be missing from a result marked as measured.
test("a server without our hook that imports another component's code leaves that one not measured", async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  addSecondComponent(toy);
  // -B: -I ignores the variable that stops it writing __pycache__ into the source root.
  await addSecondPython(toy, 'py2/server.py', '-I -B');
  fs.writeFileSync(path.join(toy.dir, 'py', 'lib.py'), 'def for_second():\n    return 1\n');
  const second = path.join(toy.dir, 'py2', 'server.py');
  edit(second, 'def used_second():', 'import sys\nsys.path.insert(0, "py")\nimport lib\n\ndef used_second():\n    lib.for_second()');
  commit(toy);
  assertNotMeasured(await run(toy, inspect(toy)), 'py/coverage-py', /without our hook/);
});

test('a server without our hook outside every source root blocks Python, and the reason says which and why', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  await addSecondPython(toy, 'manage.py', '-I -B', 'runserver');
  const result = await run(toy, inspect(toy));
  assertNotMeasured(result, 'py/coverage-py', /without our hook.*python[\d.]* manage\.py.*started with -I/i);
});

test('a server whose PYTHONPATH a script replaces is named as the one without our hook', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  await addSecondPython(toy, 'tools/other.py');
  fs.writeFileSync(path.join(toy.dir, 'serve.sh'), 'PYTHONPATH=tools exec "$TOY_PYTHON" tools/other.py\n');
  edit(path.join(toy.dir, 'playwright.config.js'), JSON.stringify('"$TOY_PYTHON"  tools/other.py '), '"sh serve.sh"');
  commit(toy);
  const result = await run(toy, inspect(toy));
  // Where the process started and its PYTHONPATH are read from /proc, so only Linux can say which and why.
  const named = process.platform === 'linux' ? /without our hook.*tools\/other\.py.*PYTHONPATH/ : /without our hook.*other\.py/;
  assertNotMeasured(result, 'py/coverage-py', named);
});

/** A Python program without the hook that starts the toy's server with it, and passes on the signal that stops it. */
function writeStarter(toy: Toy, file: string): void {
  fs.mkdirSync(path.dirname(path.join(toy.dir, file)), { recursive: true });
  fs.writeFileSync(
    path.join(toy.dir, file),
    'import signal, subprocess, sys\n' +
      'child = subprocess.Popen(["/bin/sh", "-c", "\\"$TOY_PYTHON\\" py/server.py; true"])\n' +
      'signal.signal(signal.SIGTERM, lambda *a: None)\n' +
      'child.wait()\n',
  );
}

for (const [what, file] of [
  ['the parent of a hooked process', 'runner.py'],
  ['honcho', 'tools/honcho'],
] as const) {
  test(`a Python process without our hook that is ${what} blocks nothing`, async () => {
    const toy = await makeToy('toy-webserver');
    await addPython(toy, { command: `"$TOY_PYTHON" -I -B ${file}` });
    writeStarter(toy, file);
    commit(toy);
    const result = await run(toy, inspect(toy));
    assertMeasured(result, 'py/coverage-py');
    assert.equal(result.collectors['py/coverage-py']!.note, undefined);
  });
}

/** A component that is only a library: `shared/util.py`, which `file` is made to import. */
function addSharedLibrary(toy: Toy, file: string): void {
  fs.mkdirSync(path.join(toy.dir, 'shared'));
  fs.writeFileSync(path.join(toy.dir, 'shared', 'util.py'), 'def shared_value():\n    return 1\n');
  const server = path.join(toy.dir, file);
  edit(server, 'class Handler', 'import sys\nsys.path.insert(0, "shared")\nimport util\nutil.shared_value()\n\nclass Handler');
  toy.env.PYTHONDONTWRITEBYTECODE = '1';
  addComponent(toy, {
    name: 'shared',
    language: 'python',
    sourceRoots: ['shared'],
    collectors: [{ type: 'coverage-py', dataDir: '.testchimp/coverage-py', buildSha: { from: 'head' } }],
  });
  commit(toy);
}

test('an app and the library it imports are both measured, the library with the server that used it', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  addSharedLibrary(toy, 'py/server.py');
  const result = await run(toy, inspect(toy));
  assertMeasured(result, 'py/coverage-py', 'shared/coverage-py');
  assert.equal(result.collectors['py/coverage-py']!.note, undefined);
  assert.match(result.collectors['shared/coverage-py']!.note ?? '', /no Python server of its own.*py\/server\.py/i);
  assert.match(result.stderr, /shared \(coverage-py\).*py\/server\.py/);
});

test('a server that imports the library of another hooked server is measured', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  addSecondComponent(toy);
  await addSecondPython(toy, 'py2/server.py');
  fs.writeFileSync(path.join(toy.dir, 'py2', 'shared.py'), 'VALUE = 1\n');
  toy.env.PYTHONDONTWRITEBYTECODE = '1';
  edit(path.join(toy.dir, 'py', 'server.py'), 'def used():', 'import sys\nsys.path.insert(0, "py2")\nimport shared\n\ndef used():');
  commit(toy);
  const result = await run(toy, inspect(toy));
  assertMeasured(result, 'py/coverage-py', 'second/coverage-py');
  assert.equal(result.collectors['second/coverage-py']!.note, undefined);
});

test('a Python component whose code no server ran is not measured', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  fs.mkdirSync(path.join(toy.dir, 'py2'));
  fs.writeFileSync(path.join(toy.dir, 'py2', 'idle.py'), 'VALUE = 1\n');
  addSecondComponent(toy);
  commit(toy);
  const result = await run(toy, inspect(toy));
  assertMeasured(result, 'py/coverage-py');
  assertNotMeasured(result, 'second/coverage-py', /ran none of the code/);
});

// As `uvicorn package.module:app` does: the program is outside the project and names the server's module.
test('a server started through a module that names it belongs to the component of that name', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy, { command: '"$TOY_PYTHON" -m tools.launch py.server:Handler' });
  fs.mkdirSync(path.join(toy.dir, 'tools'));
  fs.writeFileSync(path.join(toy.dir, 'tools', 'launch.py'), 'import importlib, sys\nimportlib.import_module(sys.argv[1].split(":")[0])\n');
  toy.env.PYTHONDONTWRITEBYTECODE = '1';
  addSharedLibrary(toy, 'py/server.py');
  const result = await run(toy, inspect(toy));
  assertMeasured(result, 'py/coverage-py', 'shared/coverage-py');
  assert.equal(result.collectors['py/coverage-py']!.note, undefined);
  assert.match(result.collectors['shared/coverage-py']!.note ?? '', /py\.server:Handler/);
});

test('a component with two Python servers is not measured when one of them has no hook', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  await addSecondPython(toy, 'py/second.py', '-I');
  assertNotMeasured(await run(toy, inspect(toy)), 'py/coverage-py', /hook/);
});

test('code that another hooked server imports does not prove the server it belongs to', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy);
  addSecondComponent(toy);
  await addSecondPython(toy, 'py2/server.py', '-I -m coverage run');
  fs.writeFileSync(path.join(toy.dir, 'py2', 'shared.py'), 'VALUE = 1\n');
  toy.env.PYTHONDONTWRITEBYTECODE = '1';
  const first = path.join(toy.dir, 'py', 'server.py');
  edit(first, 'def used():', 'import sys\nsys.path.insert(0, "py2")\nimport shared\n\ndef used():');
  commit(toy);
  const result = await run(toy, inspect(toy));
  assertNotMeasured(result, 'second/coverage-py', /hook/);
});

test('two servers started with coverage run are tied to their components too', async () => {
  const toy = await makeToy('toy-webserver');
  await addPython(toy, { command: '"$TOY_PYTHON" -m coverage run py/server.py' });
  addSecondComponent(toy);
  await addSecondPython(toy, 'py2/server.py', '-m coverage run');
  assertMeasured(await run(toy, inspect(toy)), 'py/coverage-py', 'second/coverage-py');
});

// `check` pairs this server by the file its command names. What it runs is a script outside the component.
test('a worked out inspector pair counts only when the server that opened it is inside the component', async () => {
  const toy = await makeToy('toy-webserver');
  fs.writeFileSync(path.join(toy.dir, 'boot.cjs'), "require('./server/index.cjs');\n");
  fs.writeFileSync(path.join(toy.dir, 'server', 'package.json'), '{}');
  command(toy, 'exec node server/index.cjs', 'exec node boot.cjs server/index.cjs');
  commit(toy);
  const found = await run(toy);
  assertNotMeasured(found, 'server/node-inspector', /worked out.*pass --inspect/);
  const pair = `server.*app port ${toy.env.APP_PORT}.*inspector port ${toy.env.INSPECTOR_PORT}`;
  assert.match(found.stderr, new RegExp(`Inspector: ${pair}.*worked out`));
  const given = await run(toy, inspect(toy));
  assertMeasured(given, 'server/node-inspector');
  assert.match(given.stderr, new RegExp(`Inspector: ${pair}.*--inspect`));
});

// What a build step leaves: the script that runs is not under the source root, but is of the same package.
test('a compiled server of the package its sources are in is paired and measured', async () => {
  const toy = await makeToy('toy-webserver');
  fs.renameSync(path.join(toy.dir, 'server'), path.join(toy.dir, 'src'));
  fs.mkdirSync(path.join(toy.dir, 'dist'));
  fs.writeFileSync(path.join(toy.dir, 'dist', 'server.cjs'), "require('../src/index.cjs');\n");
  command(toy, 'exec node server/index.cjs', 'exec node dist/server.cjs');
  editConfig(toy, (component) => component.name === 'server' && (component.sourceRoots = ['src']));
  commit(toy);
  const result = await run(toy);
  assertMeasured(result, 'server/node-inspector');
  assert.match(result.stderr, /Inspector: server, .*worked out/);
  await assertSameFunctions(toy, ['hello', 'greet'], ['never']);
});
