/** `check`: what it finds out about a project, and that it starts nothing and runs nothing. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { chimp, git, makeToy, runToy, tempDir, withServer, type Toy, type Version } from './helpers.ts';
import { childEnv } from '../src/run/env.ts';

function commit(toy: Toy): void {
  git(toy.dir, 'add', '-A');
  git(toy.dir, '-c', 'user.name=toy', '-c', 'user.email=toy@example.invalid', 'commit', '-qm', 'more', '--allow-empty');
}

function write(toy: Toy, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(toy.dir, file)), { recursive: true });
  fs.writeFileSync(path.join(toy.dir, file), text);
}

async function check(toy: Toy, extra: string[] = []) {
  const finished = await chimp(['check', '--tests', toy.dir, '--json', ...extra], toy.env);
  return { ...finished, json: JSON.parse(finished.stdout) };
}

function config(toy: Toy, change: (config: any) => void): void {
  const file = path.join(toy.dir, '.testchimp', 'coverage.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(json);
  fs.writeFileSync(file, JSON.stringify(json));
  commit(toy);
}

for (const version of ['latest', 'v140'] as Version[]) {
  test(`check reads the project without starting its server or running a test (Playwright ${version})`, async () => {
    const toy = await makeToy('toy-webserver', version);
    write(toy, 'gs.js', "module.exports = () => require('fs').writeFileSync(process.env.TOY_OUT + '/setup', '');\n");
    fs.appendFileSync(
      path.join(toy.dir, 'playwright.config.js'),
      "module.exports.globalSetup = './gs.js'; module.exports.retries = 2; module.exports.workers = 3;\n",
    );
    commit(toy);
    const before = git(toy.dir, 'status', '--porcelain', '--ignored');
    const result = await check(toy);
    assert.equal(result.code, 0, result.stderr);
    const r = result.json;
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.match(r.playwright.version, /^1\./);
    assert.equal(r.configFile, path.join(fs.realpathSync(toy.dir), 'playwright.config.js'));
    assert.ok(r.tests.count > 0);
    assert.equal(r.tests.files, 1);
    assert.equal(r.retries, 2);
    assert.equal(r.workers, 3);
    assert.equal(r.webServers.length, 1);
    assert.equal(r.webServers[0].command, 'node server/index.cjs');
    assert.equal(r.webServers[0].port, Number(toy.env.APP_PORT));
    assert.equal(r.webServers[0].running, false);
    assert.equal(r.remoteBaseUrl, false);
    assert.equal(r.coverageConfig.valid, true);
    assert.deepEqual(r.inspect, [
      { appPort: Number(toy.env.APP_PORT), inspectorPort: Number(toy.env.INSPECTOR_PORT), component: 'server' },
    ]);
    assert.deepEqual(r.inspectUnresolved, []);
    assert.equal(r.git.commit, git(toy.dir, 'rev-parse', 'HEAD').trim());
    assert.equal(r.git.shallow, false);
    assert.equal(r.git.uncommittedTotal, 0);
    assert.deepEqual(fs.readdirSync(toy.out), [], 'something of the project ran');
    assert.equal(git(toy.dir, 'status', '--porcelain', '--ignored'), before);
    assert.ok(!JSON.stringify(r).includes('sk-live'), 'a key from webServer.env is in the output');
  });
}

test('secrets in a start command, a URL or a mock pattern are not printed', async () => {
  const toy = await makeToy('toy-webserver');
  write(
    toy,
    'playwright.config.js',
    `module.exports = { testDir: 'tests', use: { baseURL: 'https://bob:hunter2pw@staging.example.com/?k=qsecret1' },
       webServer: { command: 'DATABASE_URL=postgres://u:pgpass99@db/x API_KEY=abc123def PORT=1 node s.js --token tok-999888', port: 1 } };\n`,
  );
  write(toy, 'tests/m.spec.js', `const { test } = require('@playwright/test');
    test('m', async ({ page }) => { await page.route('**/api/x?token=zzsecret', (r) => r.fulfill({})); });\n`);
  commit(toy);
  const result = await check(toy);
  const all = result.stdout + result.stderr;
  for (const secret of ['hunter2pw', 'qsecret1', 'pgpass99', 'abc123def', 'tok-999888', 'zzsecret']) {
    assert.ok(!all.includes(secret), secret);
  }
  assert.equal(result.json.webServers[0].command, 'node s.js');
});

test('an invalid coverage.json is named with the wrong value, and run stops on it', async () => {
  const toy = await makeToy('toy-webserver');
  config(toy, (c) => (c.components[1].framework = 'nextjs'));
  const result = await check(toy);
  assert.equal(result.code, 1);
  assert.equal(result.json.ok, false);
  assert.equal(result.json.coverageConfig.valid, false);
  assert.match(result.json.coverageConfig.error, /components\.1\.framework.*"nextjs"/);
  const run = await runToy(toy);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /"nextjs"/);
  assert.deepEqual(fs.readdirSync(toy.out), [], 'run started something');
});

for (const [what, change] of [
  ['a buildSha url', (c: any) => (c.components[1].collectors[0].buildSha = { from: 'url', url: 'https://example.com/sha' })],
  ['an inspector endpoint', (c: any) => (c.components[1].collectors[0].endpoints = ['10.0.0.5:9229'])],
] as const) {
  test(`${what} on another machine is refused`, async () => {
    const toy = await makeToy('toy-webserver');
    config(toy, change);
    const result = await check(toy);
    assert.match(result.json.coverageConfig.error, /outside this machine.*(example\.com|10\.0\.0\.5)/);
    assert.equal((await runToy(toy)).code, 1);
    assert.deepEqual(fs.readdirSync(toy.out), []);
  });
}

test('a base URL on another machine stops run unless --allow-remote', async () => {
  const toy = await makeToy('toy-cjs');
  fs.appendFileSync(path.join(toy.dir, 'playwright.config.js'), "module.exports.use.baseURL = 'http://example.com';\n");
  write(toy, 'tests/toy.spec.js', "const { test } = require('@playwright/test'); test('ran', () => require('fs').writeFileSync(process.env.TOY_OUT + '/ran', ''));\n");
  commit(toy);
  const result = await check(toy);
  assert.equal(result.code, 1);
  assert.equal(result.json.remoteBaseUrl, true);
  assert.deepEqual(result.json.baseUrls, [{ url: 'http://example.com', local: false }]);
  const refused = await runToy(toy);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /--allow-remote/);
  assert.deepEqual(fs.readdirSync(toy.out), []);
  assert.equal((await check(toy, ['--allow-remote'])).json.ok, true);
  await runToy(toy, ['--allow-remote']);
  assert.ok(fs.existsSync(path.join(toy.out, 'ran')));
});

test('a config that cannot be loaded stops run, and a test file that cannot be loaded does not', async () => {
  const toy = await makeToy('toy-cjs');
  write(toy, 'tests/broken.spec.js', 'syntax(\n');
  commit(toy);
  const partly = await check(toy);
  assert.equal(partly.json.ok, true);
  assert.match(partly.json.tests.errors[0], /SyntaxError/);
  write(toy, 'playwright.config.js', "throw new Error('no such environment');\n");
  commit(toy);
  const broken = await check(toy);
  assert.equal(broken.code, 1);
  assert.equal(broken.json.tests.count, null);
  assert.match(broken.json.problems[0].message, /no such environment/);
});

test('an unsupported Playwright is reported, not thrown', async () => {
  const toy = await makeToy('toy-cjs');
  fs.unlinkSync(path.join(toy.dir, 'node_modules'));
  write(toy, 'node_modules/@playwright/test/package.json', '{"version":"1.39.0"}');
  const result = await check(toy);
  assert.equal(result.code, 1);
  assert.deepEqual(result.json.playwright, { version: '1.39.0', supported: false });
  assert.equal(result.json.tests.count, null);
});

test('uncommitted source files and a shallow clone are reported', async () => {
  const toy = await makeToy('toy-webserver');
  commit(toy);
  const clone = path.join(tempDir(), 'clone');
  git(toy.dir, 'clone', '-q', '--depth=1', `file://${toy.dir}`, clone);
  fs.symlinkSync(fs.realpathSync(path.join(toy.dir, 'node_modules')), path.join(clone, 'node_modules'));
  fs.appendFileSync(path.join(clone, 'server', 'index.cjs'), '// changed\n');
  fs.writeFileSync(path.join(clone, 'web', 'new.js'), '1;\n');
  fs.writeFileSync(path.join(clone, 'tests', 'new.spec.js'), '\n');
  const index = fs.statSync(path.join(clone, '.git', 'index')).mtimeMs;
  const result = await check({ ...toy, dir: clone });
  assert.equal(result.json.git.shallow, true);
  assert.deepEqual(result.json.git.uncommittedSourceFiles, ['server/index.cjs', 'web/new.js']);
  assert.equal(fs.statSync(path.join(clone, '.git', 'index')).mtimeMs, index, 'the index was rewritten');
});

const BLIND = `const { test, chromium } = require('@playwright/test');
const helpers = require('../helpers/pages');
// browser.newPage() in a comment, and in a string:
const note = 'chromium.launch()';
test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage();
});
test('own', async ({ browser, page, context, playwright }) => {
  const a = await browser.newPage();
  const admin = await browser.newContext();
  const b = await admin.newPage();
  const own = await chromium.launch();
  const kept = await chromium.launchPersistentContext('/tmp/x');
  const popup = page.waitForEvent('popup');
  const tab = await context.newPage();
  const api = await playwright.request.newContext();
});
`;

test('possible blind spots are found by line and kind, in tests and their helpers', async () => {
  const toy = await makeToy('toy-cjs');
  write(toy, 'tests/blind.spec.js', BLIND);
  write(toy, 'helpers/pages.js', 'exports.open = async (browser) => (await browser.newContext()).newPage();\n');
  // Outside the repo, reached by a symlink and by a relative import: never read.
  const outside = tempDir();
  fs.writeFileSync(path.join(outside, 'x.spec.js'), 'browser.newPage();\n');
  fs.symlinkSync(outside, path.join(toy.dir, 'tests', 'linked'));
  fs.symlinkSync(path.join(outside, 'x.spec.js'), path.join(toy.dir, 'helpers', 'x.js'));
  fs.appendFileSync(path.join(toy.dir, 'tests', 'blind.spec.js'), "require('../helpers/x');\n");
  commit(toy);
  const result = await check(toy);
  const found = result.json.blindSpots.map((b: any) => `${b.file}:${b.line} ${b.kind}`);
  assert.deepEqual(found, [
    'helpers/pages.js:1 own-context',
    'tests/blind.spec.js:6 page-in-beforeAll',
    'tests/blind.spec.js:9 own-page',
    'tests/blind.spec.js:10 own-context',
    'tests/blind.spec.js:12 browser-launch',
    'tests/blind.spec.js:13 persistent-context',
    'tests/blind.spec.js:14 popup-or-second-tab',
    'tests/blind.spec.js:15 popup-or-second-tab',
  ]);
  assert.match(result.json.blindSpotsNote, /possible gaps.*not certain/i);
});

test('mocked requests are listed, and said plainly when most test files mock the API', async () => {
  const toy = await makeToy('toy-cjs');
  fs.rmSync(path.join(toy.dir, 'tests', 'toy.spec.js'));
  write(toy, 'tests/a.spec.js', `const { test } = require('@playwright/test');
    test('a', async ({ page }) => { await page.route('**/api/users', (r) => r.fulfill({ json: [] })); });\n`);
  write(toy, 'tests/b.spec.js', `const { test } = require('@playwright/test');
    test('b', async ({ context }) => { await context.routeFromHAR('h.har', { url: '**/api/**' }); });\n`);
  write(toy, 'tests/c.spec.js', `const { test } = require('@playwright/test');
    test('c', async ({ page }) => {
      await page.route('**/api/**', (r) => r.continue());
      await page.route('https://www.google-analytics.com/**', (r) => r.abort());
    });\n`);
  commit(toy);
  const { json } = await check(toy);
  assert.deepEqual(
    json.mocksBackend.map((m: any) => [m.kind, m.pattern, m.external, m.files]),
    [
      ['har', '**/api/**', false, ['tests/b.spec.js']],
      ['route', '**/api/users', false, ['tests/a.spec.js']],
      ['route', 'https://www.google-analytics.com', true, ['tests/c.spec.js']],
    ],
  );
  assert.deepEqual(json.mocking, { testFiles: 3, testFilesMocking: 2, testFilesImportingMocks: 0, mostTestFilesMock: true });
  assert.ok(json.warnings.some((w: string) => /Most test files mock the API/.test(w)));
});

test('1,000 test files are checked in seconds', { timeout: 120_000 }, async () => {
  const toy = await makeToy('toy-cjs');
  for (let i = 0; i < 1000; i++) {
    write(toy, `tests/f${i}.spec.js`, `const { test } = require('@playwright/test');
      test('t${i}', async ({ page, browser }) => { await page.route('**/api/${i % 5}', (r) => r.fulfill({})); await browser.newPage(); });\n`);
  }
  commit(toy);
  const began = Date.now();
  const { json } = await check(toy);
  const seconds = (Date.now() - began) / 1000;
  assert.equal(json.tests.files, 1001);
  assert.equal(json.blindSpotsTotal, 1000);
  assert.equal(json.blindSpots.length, 200);
  assert.ok(seconds < 30, `took ${seconds} s`);
  process.stderr.write(`check of 1,000 test files: ${seconds} s\n`);
});

const listen = (port: number) =>
  new Promise<net.Server>((resolve) => {
    const server = net.createServer().listen(port, '127.0.0.1', () => resolve(server));
  });

test('an app already running on the webServer port is said not to be measured', async () => {
  const toy = await makeToy('toy-webserver');
  fs.appendFileSync(path.join(toy.dir, 'playwright.config.js'), 'module.exports.webServer.reuseExistingServer = true;\n');
  commit(toy);
  const other = await listen(Number(toy.env.APP_PORT));
  try {
    const { json } = await check(toy);
    assert.equal(json.webServers[0].running, true);
    assert.ok(json.warnings.some((w: string) => /already running.*not be measured unless you stop it/.test(w)));
  } finally {
    other.close();
  }
});

test('two Node servers are told apart by their folders, and an unclear case names the endpoints', async () => {
  const toy = await makeToy('toy-webserver');
  write(toy, 'api/package.json', '{"scripts":{"start":"node main.js"}}');
  write(toy, 'jobs/main.js', '1;\n');
  write(
    toy,
    'playwright.config.js',
    `module.exports = { testDir: 'tests', webServer: [
       { command: 'npm run start', cwd: 'api', port: 4001 },
       { command: 'node main.js', cwd: 'jobs', port: 4002 },
       { command: 'python -m http.server 4003', port: 4003 } ] };\n`,
  );
  const node = (name: string, root: string, port: number) => ({
    name,
    language: 'javascript',
    sourceRoots: [root],
    collectors: [{ type: 'node-inspector', endpoints: [`127.0.0.1:${port}`] }],
  });
  config(toy, (c) => (c.components = [node('api', 'api', 9301), node('jobs', 'jobs', 9302)]));
  assert.deepEqual((await check(toy)).json.inspect, [
    { appPort: 4001, inspectorPort: 9301, component: 'api' },
    { appPort: 4002, inspectorPort: 9302, component: 'jobs' },
  ]);
  config(toy, (c) => (c.components = [node('billing', 'billing', 9303)]));
  const { json } = await check(toy);
  assert.deepEqual(json.inspect, []);
  assert.match(json.inspectUnresolved[0].reason, /billing.*127\.0\.0\.1:9303.*4001, 4002, 4003.*--inspect <app port>:9303/);
});

test('a dev script that runs a frontend server is not taken for the backend', async () => {
  const toy = await makeToy('toy-webserver');
  write(toy, 'web/package.json', '{"scripts":{"dev":"vite"}}');
  write(toy, 'playwright.config.js', "module.exports = { testDir: 'tests', webServer: { command: 'bun run dev', cwd: 'web', port: 5173 } };\n");
  commit(toy);
  const { json } = await check(toy);
  assert.deepEqual(json.inspect, []);
  assert.match(json.inspectUnresolved[0].reason, /No webServer entry.*--inspect=127\.0\.0\.1:/);
});

test('run works out the inspector itself, for a webServer and for a server the user started', async () => {
  const started = await makeToy('toy-webserver');
  const first = await runToy(started, ['--json']);
  assert.equal(first.code, 0, first.stderr);
  const status = (text: string) => JSON.parse(text).collectors.map((c: any) => `${c.component} ${c.status}`);
  assert.deepEqual(status(first.stdout), ['web measured', 'server measured']);

  const own = await makeToy('toy-cjs');
  const second = await withServer(own, () => runToy(own, ['--json']));
  assert.deepEqual(status(second.stdout), ['web measured', 'server measured'], second.stderr);
});

test('a pair worked out from a server already running is confirmed like any other', async () => {
  const toy = await makeToy('toy-cjs');
  write(toy, 'packages/api/router.cjs', 'exports.list = () => 1;\n');
  write(toy, 'packages/web/server.cjs', "const api = require('../api/router.cjs');\nconst http = require('node:http');\nconst serve = http.createServer;\nhttp.createServer = (handle) => serve((req, res) => (api.list(), handle(req, res)));\nrequire('../../server/index.cjs');\n");
  const port = Number(toy.env.INSPECTOR_PORT);
  const api = nodeComponent('api', 'packages/api', port);
  config(toy, (c) => (c.components = [{ ...api, collectors: [{ ...api.collectors[0], buildSha: { from: 'head' } }] }]));
  const app = spawn(process.execPath, [`--inspect=127.0.0.1:${port}`, 'packages/web/server.cjs'], {
    cwd: toy.dir,
    env: toy.env,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  try {
    await new Promise((resolve) => app.stdout!.once('data', resolve));
    const checked = await check(toy);
    assert.equal(checked.json.inspect[0].running, true, checked.stdout);
    const run = await runToy(toy, ['--json']);
    const [result] = JSON.parse(run.stdout).collectors;
    assert.equal(result.status, 'not_measured', run.stderr);
    assert.match(result.reason, /packages\/web\/server\.cjs.*--inspect /);
    // A pair the user gives is taken at their word.
    const given = await runToy(toy, ['--json', '--inspect', `${toy.env.APP_PORT}:${port}`]);
    assert.equal(JSON.parse(given.stdout).collectors[0].status, 'measured', given.stderr);
  } finally {
    app.kill('SIGKILL');
  }
});

test('Java and Python needs are stated', async () => {
  const toy = await makeToy('toy-cjs');
  write(toy, 'pom.xml', '<project/>\n');
  write(toy, 'requirements.txt', 'flask\n');
  commit(toy);
  toy.env.HOME = tempDir();
  const venv = path.join(path.dirname(path.dirname(new URL(import.meta.url).pathname)), 'test', 'python', '.venv');
  fs.symlinkSync(venv, path.join(toy.dir, '.venv'));
  const { json } = await check(toy);
  assert.equal(json.java.jacocoFound, false);
  assert.equal(json.java.jacocoVersion, '0.8.14');
  assert.equal(json.java.jacocoPath, path.join(toy.env.HOME, '.testchimp', 'tools', 'jacococli-0.8.14.jar'));
  assert.ok(json.warnings.some((w: string) => /JaCoCo tool is missing.*0\.8\.14/.test(w)));
  assert.equal(json.python.foundIn, 'project');
  assert.equal(json.python.coverageVersion, '7.17.5');
  assert.equal(json.python.startHook, true);
});

test('the start hook is in coverage.py from 7.13', async () => {
  const { hasStartHook } = await import('../src/check/python.ts');
  assert.deepEqual(['6.5.0', '7.10.7', '7.12.0', '7.13.0', '7.17.5', '8.0'].map(hasStartHook), [false, false, false, true, true, true]);
});

test('run never fetches a commit that is not here', async () => {
  const toy = await makeToy('toy-cjs');
  const bin = tempDir();
  const real = (await new Promise<string>((resolve) => {
    let out = '';
    const which = spawn('sh', ['-c', 'command -v git']);
    which.stdout.on('data', (d) => (out += d));
    which.on('close', () => resolve(out.trim()));
  }));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$@" >> "${toy.out}/git.log"\nexec ${real} "$@"\n`, { mode: 0o755 });
  config(toy, (c) => (c.components[1].collectors[0].buildSha = { from: 'env', var: 'BUILD_SHA' }));
  git(toy.dir, 'remote', 'add', 'origin', 'https://example.invalid/x.git');
  toy.env.BUILD_SHA = '0123456789abcdef0123456789abcdef01234567';
  toy.env.PATH = `${bin}:${toy.env.PATH}`;
  const result = await withServer(toy, () => runToy(toy, ['--json']));
  const log = fs.readFileSync(path.join(toy.out, 'git.log'), 'utf8');
  assert.match(log, /cat-file -e 0123456789/, result.stderr);
  assert.doesNotMatch(log, /^fetch /m);
});

test('a text for people without --json', async () => {
  const toy = await makeToy('toy-webserver');
  const result = await chimp(['check', '--tests', toy.dir], toy.env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Playwright: 1\./m);
  assert.match(result.stdout, /Ready to run\./);
  assert.doesNotMatch(result.stdout, /\u2014/);
});

test('the server of a Next app is told apart from a stub beside it', async () => {
  const toy = await makeToy('toy-webserver');
  write(
    toy,
    'playwright.config.js',
    `module.exports = { testDir: 'tests', use: { baseURL: 'http://localhost:3100' }, webServer: [
       { command: 'node stub.mjs', port: 4110 }, { command: 'node .next/standalone/server.js', port: 3100 } ] };\n`,
  );
  const app = {
    name: 'app',
    language: 'typescript',
    framework: 'next',
    sourceRoots: ['src'],
    collectors: [{ type: 'browser' }, { type: 'node-inspector', endpoints: ['127.0.0.1:5229'] }],
  };
  config(toy, (c) => (c.components = [app]));
  assert.deepEqual((await check(toy)).json.inspect, [{ appPort: 3100, inspectorPort: 5229, component: 'app' }]);
});

test('pages made in globalSetup are not gaps, and a Python component with no Python server is warned about', async () => {
  const toy = await makeToy('toy-webserver');
  write(toy, 'tests/setup.js', "const { chromium } = require('@playwright/test');\nmodule.exports = () => chromium.launch;\nasync () => chromium.launch();\n");
  fs.appendFileSync(path.join(toy.dir, 'playwright.config.js'), "module.exports.globalSetup = './tests/setup.js';\n");
  config(toy, (c) =>
    c.components.push({ name: 'api', language: 'python', sourceRoots: ['server'], collectors: [{ type: 'coverage-py', dataDir: 'x' }] }),
  );
  const { json } = await check(toy);
  assert.deepEqual(json.blindSpots, []);
  assert.ok(json.warnings.some((w: string) => /appears to start a Python server.*api/.test(w)), JSON.stringify(json.warnings));
});

test('Go tools run by Playwright cannot fetch, and promisify(execFile) still works', async () => {
  const dir = tempDir();
  const script = path.join(dir, 'node_modules', 'playwright', 'x.cjs');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(path.join(dir, 'go'), '#!/bin/sh\necho "$GOTOOLCHAIN $GOPROXY"\n', { mode: 0o755 });
  fs.writeFileSync(
    script,
    `const { execFile } = require('child_process');
     const run = require('util').promisify(execFile);
     execFile(${JSON.stringify(path.join(dir, 'go'))}, ['tool', 'covdata'], (e, out) => process.stdout.write(out));
     run('echo', ['both']).then(({ stdout }) => process.stdout.write(stdout));`,
  );
  const preload = path.join(path.dirname(path.dirname(new URL(import.meta.url).pathname)), 'dist', 'preload.cjs');
  const env = { PATH: process.env.PATH, COVERAGE_CHIMP_RUN_DIR: dir, COVERAGE_CHIMP_SETTINGS: '{}' };
  const child = spawn(process.execPath, ['--require', preload, script], { env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  await new Promise((resolve) => child.on('close', resolve));
  assert.deepEqual(out.trim().split('\n').sort(), ['both', 'local off']);
});

test('mocks in a helper that most test files import are said too', async () => {
  const toy = await makeToy('toy-cjs');
  fs.rmSync(path.join(toy.dir, 'tests', 'toy.spec.js'));
  write(toy, 'helpers/mock.js', "exports.mock = (page) => page.route('**/api/**', (r) => r.fulfill({}));\n");
  for (const name of ['a', 'b']) {
    write(toy, `tests/${name}.spec.js`, `const { test } = require('@playwright/test');
      const { mock } = require('../helpers/mock');
      test('${name}', async ({ page }) => mock(page));\n`);
  }
  commit(toy);
  const { json } = await check(toy);
  assert.deepEqual(json.mocking, { testFiles: 2, testFilesMocking: 0, testFilesImportingMocks: 2, mostTestFilesMock: false });
  assert.ok(json.warnings.some((w: string) => /import a helper that does/.test(w)), JSON.stringify(json.warnings));
});

const RAN = "test('ran', () => require('fs').writeFileSync(process.env.TOY_OUT + '/ran', ''));\n";

test('a remote baseURL set with test.use stops run unless --allow-remote, in a test file or a helper', async () => {
  const toy = await makeToy('toy-cjs');
  write(toy, 'tests/toy.spec.js', `const { test } = require('@playwright/test');
require('../helpers/env');
test.use({ baseURL: 'https://user:hunter2@staging.example.com/app?key=abc' });
${RAN}`);
  write(toy, 'helpers/env.js', "exports.live = (test) => test.use({\n  baseURL: `https://live.example.com`,\n});\n");
  commit(toy);
  const result = await check(toy);
  assert.equal(result.code, 1, result.stdout);
  assert.equal(result.json.remoteBaseUrl, true);
  const message = result.json.problems.find((p: any) => p.kind === 'remote-base-url').message;
  assert.match(message, /staging\.example\.com\S* \(tests\/toy\.spec\.js:3\)/);
  assert.match(message, /live\.example\.com \(helpers\/env\.js:2\)/);
  assert.doesNotMatch(result.stdout, /hunter2|key=abc/);
  const refused = await runToy(toy);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /--allow-remote/);
  assert.doesNotMatch(refused.stderr, /hunter2|key=abc/);
  assert.deepEqual(fs.readdirSync(toy.out), []);
  assert.equal((await check(toy, ['--allow-remote'])).json.ok, true);
  await runToy(toy, ['--allow-remote']);
  assert.ok(fs.existsSync(path.join(toy.out, 'ran')));
});

test('a baseURL in test.use that is not written out is a warning with its file and line', async () => {
  const toy = await makeToy('toy-cjs');
  write(toy, 'tests/toy.spec.js', `const { test } = require('@playwright/test');
const baseURL = process.env.SOMEWHERE;
test.describe('a', () => {
  test.use({ baseURL });
});
test.describe('b', () => {
  test.use({ baseURL: process.env.OTHER ?? 'https://example.com' });
});
test.describe('c', () => {
  test.use({ baseURL: 'http://127.0.0.1:3000' });
});
${RAN}`);
  commit(toy);
  const result = await check(toy);
  assert.equal(result.code, 0, result.stdout);
  const said = result.json.warnings.join('\n');
  assert.match(said, /tests\/toy\.spec\.js:4/);
  assert.match(said, /tests\/toy\.spec\.js:7/);
  assert.doesNotMatch(said, /toy\.spec\.js:10/);
  assert.match((await runToy(toy)).stderr, /tests\/toy\.spec\.js:4/);
});

test('other hosts in goto and request calls are warned about and do not stop run', async () => {
  const toy = await makeToy('toy-cjs');
  write(toy, 'tests/toy.spec.js', `const { test } = require('@playwright/test');
require('../helpers/login');
test.skip('away', async ({ page, request, playwright }) => {
  await page.goto('https://login.example.com/?token=abcdef');
  await request.post(\`https://api.example.com/v1/\${1}\`);
  const api = await playwright.request.newContext({ baseURL: 'https://other.example.com' });
  await api.get('https://fourth.example.com/x');
  await page.goto('http://localhost:3000/');
  await page.goto('/relative');
  new Map().get('https://not-a-request.example.com');
});
${RAN}`);
  write(toy, 'helpers/login.js', "exports.login = (page) => page.goto('https://sso.example.com/' + 'x');\n");
  // Named like a test, and Playwright does not list it, so it is not run.
  write(toy, 'tests/old.spec.js', "// test.use\nconst x = (test) => test.use({ baseURL: 'https://old.example.com' });\n");
  commit(toy);
  const result = await check(toy);
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.json.remoteBaseUrl, false);
  assert.deepEqual(
    result.json.otherHosts.map((h: any) => `${h.host} ${h.file}:${h.line}`),
    [
      'sso.example.com helpers/login.js:1',
      'login.example.com tests/toy.spec.js:4',
      'api.example.com tests/toy.spec.js:5',
      'other.example.com tests/toy.spec.js:6',
      'fourth.example.com tests/toy.spec.js:7',
    ],
  );
  assert.doesNotMatch(result.stdout, /abcdef/);
  const run = await runToy(toy);
  // It goes ahead. No app runs here, so it has nothing to report.
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /Nothing was measured/);
  assert.match(run.stderr, /login\.example\.com \(tests\/toy\.spec\.js:4\)/);
  assert.ok(fs.existsSync(path.join(toy.out, 'ran')));
});

const nodeComponent = (name: string, root: string, port: number) => ({
  name,
  language: 'javascript',
  sourceRoots: [root],
  collectors: [{ type: 'node-inspector', endpoints: [`127.0.0.1:${port}`] }],
});

for (const [how, servers] of [
  [
    'a server that only shares the top folder',
    `[ { command: 'node packages/web/server.cjs', port: 4001 }, { command: 'sh ./start.sh api', port: 4002 } ]`,
  ],
  [
    'the only Node server, beside one in a container',
    `[ { command: 'node packages/web/server.cjs', port: 4001 }, { command: 'docker compose up api', port: 4002 } ]`,
  ],
  ['the only server there is, with nothing to say it is the one', `[ { command: 'node packages/web/server.cjs', port: 4001 } ]`],
] as const) {
  test(`no inspector pair is made for ${how}`, async () => {
    const toy = await makeToy('toy-webserver');
    write(toy, 'packages/web/server.cjs', '1;\n');
    write(toy, 'packages/api/router.cjs', '1;\n');
    write(toy, 'start.sh', 'exit 0\n');
    write(toy, 'playwright.config.js', `module.exports = { testDir: 'tests', webServer: ${servers} };\n`);
    config(toy, (c) => (c.components = [nodeComponent('api', 'packages/api', 9301)]));
    const { json } = await check(toy);
    // The command that names the component may still be paired; the web server never is.
    assert.deepEqual(json.inspect.filter((i: any) => i.appPort === 4001), []);
    if (!json.inspect.length) assert.match(json.inspectUnresolved[0].reason, /--inspect <app port>:9301/);
  });
}

// Playwright takes what follows a `--`, or an option that wants a value, over our own `--list`.
for (const args of [['--', 'toy'], ['--', 'tests', '--', 'x'], ['--grep-invert'], ['--grep'], ['--reporter', 'line', '--', 'toy']]) {
  test(`check starts no server and runs no test with these arguments: ${args.join(' ')}`, async () => {
    const toy = await makeToy('toy-webserver');
    write(toy, 'tests/ran.spec.js', `const { test } = require('@playwright/test');\n${RAN}`);
    commit(toy);
    await check(toy, ['--', ...args]);
    assert.deepEqual(fs.readdirSync(toy.out), []);
  });
}

// The second lock, should an option ever take `--list` away again.
for (const version of ['latest', 'v140'] as Version[]) {
test(`while the tests are only being listed, nothing of the project can be started (Playwright ${version})`, async () => {
  const toy = await makeToy('toy-webserver', version);
  write(toy, 'tests/ran.spec.js', `const { test } = require('@playwright/test');\n${RAN}`);
  commit(toy);
  const scratch = tempDir();
  const env = childEnv(
    { runDir: scratch, batchId: 'x', collectorUrl: 'http://127.0.0.1:9', preload: path.resolve('dist/preload.cjs') },
    toy.env,
  );
  env.COVERAGE_CHIMP_LIST_FILE = path.join(scratch, 'list.json');
  const cli = createRequire(path.join(toy.dir, 'x.js')).resolve('@playwright/test/cli');
  const playwright = async () => {
    const child = spawn(process.execPath, [cli, 'test'], { cwd: toy.dir, env, stdio: 'ignore' });
    return new Promise((done) => child.on('close', done));
  };
  assert.notEqual(await playwright(), 0);
  assert.deepEqual(fs.readdirSync(toy.out), [], 'the server was started');
  // Without a server to start, the workers are what would run the tests.
  write(toy, 'playwright.config.js', "module.exports = { testDir: 'tests', testMatch: 'ran.spec.js' };\n");
  assert.notEqual(await playwright(), 0);
  assert.deepEqual(fs.readdirSync(toy.out), [], 'a test was run');
});
}

test('headers, tokens and passwords in start commands and addresses are never printed', async () => {
  const toy = await makeToy('toy-webserver');
  const commands = [
    'curl -H "X-Api-Key: abc123secret"',
    `curl --data '{"token":"tok-plain-9"}'`,
    'mysql -pHunter2',
    'curl https://hooks.slack.com/services/T00/B00/s3cretpath',
  ];
  const servers = commands.map((command, i) => ({ command, url: `http://127.0.0.1:${i + 1}/health/s3cretpath` }));
  write(
    toy,
    'playwright.config.js',
    `module.exports = { testDir: 'tests', use: { baseURL: 'http://localhost:9/s3cretpath' }, webServer: ${JSON.stringify(servers)} };\n`,
  );
  commit(toy);
  for (const extra of [['--json'], []]) {
    const result = await chimp(['check', '--tests', toy.dir, ...extra], toy.env);
    for (const secret of ['abc123secret', 'tok-plain-9', 'Hunter2', 's3cretpath']) {
      assert.ok(!(result.stdout + result.stderr).includes(secret), secret);
    }
    assert.match(result.stdout, /mysql/);
  }
});

const SECRETS = ['abc123secret', 'tok-plain-9', 'Hunter2', 's3cretpath', 'hunter2pw'];
const FAILED = [
  'Command failed: curl -H "X-Api-Key: abc123secret"',
  `curl --data '{"token":"tok-plain-9"}'`,
  'mysql -pHunter2',
  'curl https://hooks.slack.com/services/T00/B00/s3cretpath',
  'notify hooks.slack.com/services/T00/B00/s3cretpath',
  'curl -u bob:hunter2pw http://127.0.0.1:1',
  'DB_PASS=hunter2pw ./seed.sh',
  'PGPASS=hunter2pw PWD_ADMIN=hunter2pw psql',
].join(' ; ');

test('no secret of an error gets out on any path: problem, warning, test errors or wrong usage', async () => {
  const toy = await makeToy('toy-cjs');
  const clean = (result: { stdout: string; stderr: string }, how: string) => {
    for (const secret of SECRETS) assert.ok(!(result.stdout + result.stderr).includes(secret), `${how}: ${secret}`);
  };
  const thrown = `throw new Error(${JSON.stringify(FAILED)});\n`;
  // A test file that cannot load: a warning and the test errors.
  write(toy, 'tests/broken.spec.js', thrown);
  commit(toy);
  for (const extra of [['--json'], []]) {
    const result = await chimp(['check', '--tests', toy.dir, ...extra], toy.env);
    clean(result, `warning ${extra}`);
    assert.match(result.stdout, /Command failed.*<redacted>/);
  }
  // A config that cannot load: a problem, which run repeats as its error.
  write(toy, 'playwright.config.js', thrown);
  commit(toy);
  for (const name of ['check', 'run']) {
    for (const extra of [['--json'], []]) {
      const args = [name, '--tests', toy.dir, ...extra];
      const result = name === 'run' ? await runToy(toy, extra) : await chimp(args, toy.env);
      clean(result, `${name} ${extra}`);
      assert.match(result.stdout + result.stderr, /Command failed.*<redacted>/);
    }
  }
  // What was typed is echoed when it is wrong.
  for (const typed of ['--DB_PASS=hunter2pw', '--token=tok-plain-9']) {
    const result = await chimp(['check', typed, '--json'], toy.env);
    assert.equal(result.code, 2);
    clean(result, typed);
  }
});

test('a baseURL given to a context or to test.extend counts like one set with test.use', async () => {
  const toy = await makeToy('toy-cjs');
  write(toy, 'tests/toy.spec.js', `const base = require('@playwright/test').test;
const test = base.extend({ baseURL: 'https://extended.example.com' });
const fixture = base.extend({ baseURL: ['https://option.example.com', { option: true }] });
const own = base.extend({ baseURL: async ({}, use) => use('http://localhost:1') });
test.skip('a', async ({ browser }) => {
  await browser.newContext({ baseURL: 'https://context.example.com' });
  await browser.newPage({ baseURL: process.env.ELSEWHERE });
  await browser.newContext({ baseURL: 'http://127.0.0.1:1' });
});
${RAN}`);
  commit(toy);
  const result = await check(toy);
  assert.equal(result.code, 1, result.stdout);
  const message = result.json.problems.find((p: any) => p.kind === 'remote-base-url')?.message ?? '';
  for (const [host, line] of [['extended', 2], ['option', 3], ['context', 6]]) {
    assert.match(message, new RegExp(`${host}\\.example\\.com \\(tests/toy\\.spec\\.js:${line}\\)`));
  }
  const said = result.json.warnings.join('\n');
  assert.match(said, /tests\/toy\.spec\.js:4 /);
  assert.match(said, /tests\/toy\.spec\.js:7 /);
  assert.equal((await runToy(toy)).code, 1);
  assert.deepEqual(fs.readdirSync(toy.out), []);
});
