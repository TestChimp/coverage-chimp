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
import json, os, signal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

def used():
    return {"py": "used"}

def unused():
    return "unused"

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps(used() if self.path == "/api/used" else {}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass

if os.environ.get("PY_IGNORES_SIGTERM"):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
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
async function addPython(toy: Toy, options: { start?: boolean; flags?: string } = {}): Promise<void> {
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
       expect((await request.get('http://127.0.0.1:${port}/api/used')).status()).toBe(200);
     });`,
  );
  addComponent(toy, {
    name: 'py',
    language: 'python',
    sourceRoots: ['py'],
    collectors: [{ type: 'coverage-py', dataDir: '.testchimp/coverage-py', buildSha: { from: 'head' } }],
  });
  if (options.start !== false) {
    addWebServer(
      toy,
      `{ command: '"$TOY_PYTHON" ${options.flags ?? ''} py/server.py', url: 'http://127.0.0.1:${port}', reuseExistingServer: false }`,
    );
  }
  commit(toy);
}

const inspect = (toy: Toy) => ['--inspect', `${toy.env.APP_PORT}:${toy.env.INSPECTOR_PORT}`];

function startRun(toy: Toy, extra: string[] = []) {
  return start([CLI, 'run', '--tests', toy.dir, '--run-dir', toy.runDir, '--json', ...extra], { env: toy.env });
}

async function run(toy: Toy, extra: string[] = []) {
  const result = await startRun(toy, extra).done;
  const json = JSON.parse(result.stdout);
  const collectors: Record<string, { status: string; reason?: string }> = Object.fromEntries(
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

test('a server without --inspect is not measured, and the reason says what to pass', async () => {
  const toy = await makeToy('toy-webserver');
  const result = await run(toy);
  assert.equal(result.code, 0, result.stderr);
  assertNotMeasured(result, 'server/node-inspector', /--inspect/);
});

test('a webServer start we do not recognise is an error, not a run with real settings reported as fine', async () => {
  const toy = await makeToy('toy-webserver');
  // A Playwright whose internal function has another name.
  const modules = path.join(toy.dir, 'node_modules');
  const real = fs.realpathSync(modules);
  fs.rmSync(modules);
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

test("Next.js standalone output is mapped to the repo, in memory only", async () => {
  const toy = await makeToy('toy-webserver');
  edit(
    path.join(toy.dir, 'playwright.config.js'),
    'exec node server/index.cjs',
    'mkdir -p .next/standalone && cp -r server web .next/standalone/ && exec node .next/standalone/server/index.cjs',
  );
  fs.appendFileSync(path.join(toy.dir, '.gitignore'), '.next\n');
  commit(toy);
  const before = fs.readFileSync(path.join(toy.dir, '.testchimp', 'coverage.json'), 'utf8');
  const result = await run(toy, inspect(toy));
  assertMeasured(result, 'server/node-inspector');
  await assertSameFunctions(toy, ['hello'], ['never']);
  assert.equal(fs.readFileSync(path.join(toy.dir, '.testchimp', 'coverage.json'), 'utf8'), before);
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

test('a short gracefulShutdown timeout does not cut off the reading of live coverage', async () => {
  const toy = await makeToy('toy-webserver');
  edit(
    path.join(toy.dir, 'playwright.config.js'),
    'reuseExistingServer: false,',
    "reuseExistingServer: false,\n    gracefulShutdown: { signal: 'SIGTERM', timeout: 1 },",
  );
  commit(toy);
  const result = await run(toy, inspect(toy));
  assertMeasured(result, 'server/node-inspector');
  await assertSameFunctions(toy, ['hello'], ['never']);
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
