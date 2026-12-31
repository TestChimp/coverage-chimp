/** What a run must never do, however it ends. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  CLI, ROOT, addSlowSpec, addSpy, alive, bodies, chimp, counts, descendants, git, makeToy, plainRun, readLog, readOut, runToy, start,
  tempDir, until, withServer, type Toy,
} from './helpers.ts';

const RAW = ['collector.jsonl', 'coverage', 'cache', 'tools', 'home', 'batch-id', 'test-results', 'python', 'tmp'];

function assertNoRawData(toy: Toy): void {
  for (const name of RAW) assert.ok(!fs.existsSync(path.join(toy.runDir, name)), `${name} is left behind`);
}

/** `runToy` as a user runs it: raw data is not kept. */
function startToy(toy: Toy, extra: string[] = []) {
  delete toy.env.COVERAGE_CHIMP_KEEP_RAW;
  return start([CLI, 'run', '--tests', toy.dir, '--run-dir', toy.runDir, ...extra], { env: toy.env });
}

async function assertGone(pids: number[]): Promise<void> {
  await until(`processes ${pids.join(' ')} to end`, () => !pids.some(alive), 10);
}

for (const version of ['latest', 'v140'] as const) {
test(`a server started by webServer gets our settings, not the project's key and address (Playwright ${version})`, async () => {
  const toy = await makeToy('toy-webserver', version);
  const result = await runToy(toy);
  assert.equal(result.code, 0, result.stdout + result.stderr);

  const server = readOut(toy, 'server.json').settings;
  const shell = Object.fromEntries(
    fs
      .readFileSync(path.join(toy.out, 'shell-env'), 'utf8')
      .split('\n')
      .filter((line) => /^(TESTCHIMP_|EXPLORECHIMP_)/.test(line))
      .map((line) => line.split(/=(.*)/s).slice(0, 2)),
  );
  for (const [what, settings] of Object.entries({ node: server, shell })) {
    assert.ok(!/sk-live|example\.invalid|prod/.test(JSON.stringify(settings)), `${what}: ${JSON.stringify(settings)}`);
    assert.equal(settings.TESTCHIMP_API_KEY, 'local', what);
    assert.match(settings.TESTCHIMP_INGRESS_URL, /^http:\/\/127\.0\.0\.1:\d+$/, what);
    assert.equal(settings.EXPLORECHIMP_ENABLED, undefined, what);
  }
});
}

test('the project cannot change which tests run or where results go', async () => {
  const toy = await makeToy('toy-wrapped');
  toy.env.TOY_CHANGES_THE_RUN = '1';
  await withServer(toy, async () => {
    const result = await runToy(toy);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(counts(result.stdout), { passed: 2, failed: 1 }, result.stdout);
    assert.ok(!/smart.?smoke/i.test(result.stdout + result.stderr));
    assert.match(result.stdout, /executionMode=ci/);
    assert.match(result.stdout, /EXPLORECHIMP_ENABLED=\(undefined\)/);
  });
});

/** Adds a Java server to the toy, with a fresh home folder, and runs it. */
async function runWithJavaComponent(cachedJar?: string) {
  const toy = await makeToy('toy-cjs');
  const file = path.join(toy.dir, '.testchimp', 'coverage.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.components.push({
    name: 'java',
    language: 'java',
    sourceRoots: ['java'],
    collectors: [{ type: 'jacoco-tcp', endpoint: '127.0.0.1:1', classesDir: 'classes', buildSha: { from: 'head' } }],
  });
  fs.writeFileSync(file, JSON.stringify(config));
  git(toy.dir, '-c', 'user.name=toy', '-c', 'user.email=toy@example.invalid', 'commit', '-qam', 'java');
  const home = tempDir('chimp-home');
  const tools = path.join(home, '.testchimp', 'tools');
  if (cachedJar) {
    fs.mkdirSync(tools, { recursive: true });
    fs.writeFileSync(path.join(tools, 'jacococli-0.8.14.jar'), cachedJar);
  }
  toy.env.HOME = home;
  const spied = addSpy(toy);
  return withServer({ ...toy, env: { ...toy.env, NODE_OPTIONS: '' } }, async () => {
    const inspect = `${toy.env.APP_PORT}:${toy.env.INSPECTOR_PORT}`;
    const result = await runToy(toy, ['--json', '--inspect', inspect]);
    assert.equal(result.code, 0, result.stderr);
    return { toy, home, tools, result, spied };
  });
}

test('a Java component with no JaCoCo jar is not measured, and nothing is downloaded or written to home', async () => {
  const { toy, home, result, spied } = await runWithJavaComponent();
  const json = JSON.parse(result.stdout);
  const notMeasured = json.collectors.filter((c: any) => c.status !== 'measured');
  assert.equal(notMeasured.length, 1, result.stdout);
  assert.equal(notMeasured[0].component, 'java');
  assert.match(notMeasured[0].reason, /does not download/);
  assert.match(result.stderr, /java \(jacoco-tcp\) was not measured/);
  const hosts = spied().flatMap((line) => (line.host ? [line.host] : []));
  for (const host of hosts) assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host), `connected to ${host}`);
  const statuses = Object.fromEntries(
    bodies(readLog(toy.runDir), '/coverage/batch_close')[0].collectors.map((c: any) => [c.componentName, c.status]),
  );
  assert.equal(statuses.web, 'CODE_COLLECTOR_OK');
  assert.equal(statuses.server, 'CODE_COLLECTOR_OK');
  assert.notEqual(statuses.java, 'CODE_COLLECTOR_OK');
  // The inventory of the project's source is cached in the run folder.
  assert.ok(fs.existsSync(path.join(toy.runDir, 'cache')));
  assert.ok(!fs.existsSync(path.join(home, '.testchimp')), 'wrote to ~/.testchimp');
});

test('a JaCoCo jar in ~/.testchimp is read, never changed', async () => {
  const { toy, tools } = await runWithJavaComponent('not the real jar');
  assert.equal(fs.readFileSync(path.join(toy.runDir, 'tools', 'jacococli-0.8.14.jar'), 'utf8'), 'not the real jar');
  assert.deepEqual(fs.readdirSync(tools), ['jacococli-0.8.14.jar']);
  assert.equal(fs.readFileSync(path.join(tools, 'jacococli-0.8.14.jar'), 'utf8'), 'not the real jar');
});

test('a Playwright that is killed is an error, and its server is stopped', async () => {
  const toy = await makeToy('toy-webserver');
  addSlowSpec(toy);
  const { done } = startToy(toy, ['--json', '--', 'slow']);
  await until('the slow test', () => fs.existsSync(path.join(toy.out, 'started')));
  const { runner, worker } = readOut(toy, 'started');
  const server = readOut(toy, 'server.json').pid;
  process.kill(runner, 'SIGKILL');
  const result = await done;
  assert.equal(result.code, 1, result.stderr);
  const json = JSON.parse(result.stdout);
  assert.equal(json.ok, false);
  assert.match(json.error, /SIGKILL|before it finished/);
  await assertGone([worker, server]);
  assertNoRawData(toy);
});

test('a log that cannot be written stops the run with an error', async () => {
  const toy = await makeToy('toy-webserver');
  addSlowSpec(
    toy,
    `const log = require('path').join(process.env.TESTCHIMP_COVERAGE_DIR, '..', 'collector.jsonl');
     fs.rmSync(log);
     fs.mkdirSync(log);
     fs.writeFileSync(process.env.TOY_OUT + '/pids', JSON.stringify({ worker: process.pid, runner: process.ppid }));
     await fetch(process.env.TESTCHIMP_INGRESS_URL + '/anything', { method: 'POST' }).catch(() => {});`,
  );
  const { done } = startToy(toy, ['--json', '--', 'slow']);
  const result = await done;
  assert.equal(result.code, 1, result.stderr);
  const json = JSON.parse(result.stdout);
  assert.match(json.error, /Could not write the run log/);
  const { runner, worker } = readOut(toy, 'pids');
  await assertGone([runner, worker, readOut(toy, 'server.json').pid]);
  assertNoRawData(toy);
});

test('raw data is deleted after a finished run, and private while it exists', async () => {
  const toy = await makeToy('toy-webserver');
  const kept = await runToy(toy);
  assert.equal(kept.code, 0, kept.stderr);
  assert.equal(fs.statSync(path.join(toy.runDir, 'collector.jsonl')).mode & 0o777, 0o600);

  toy.runDir += '-2';
  const result = await startToy(toy).done;
  assert.equal(result.code, 0, result.stderr);
  assertNoRawData(toy);
});

test('raw data is deleted when the CLI itself crashes, and nothing is left running', async () => {
  const toy = await makeToy('toy-webserver');
  addSlowSpec(toy);
  const crash = path.join(toy.out, 'crash.cjs');
  fs.writeFileSync(
    crash,
    `if (process.argv[1] === ${JSON.stringify(CLI)}) {
       const timer = setInterval(() => {
         if (!require('fs').existsSync(process.env.TOY_OUT + '/started')) return;
         clearInterval(timer);
         throw new Error('crash for the test');
       }, 100);
     }`,
  );
  toy.env.NODE_OPTIONS = `--require "${crash}"`;
  const result = await startToy(toy, ['--', 'slow']).done;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /crash for the test/);
  const { runner, worker } = readOut(toy, 'started');
  await assertGone([runner, worker, readOut(toy, 'server.json').pid]);
  assertNoRawData(toy);
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  test(`${signal} exits 130 and leaves no process and no raw data`, async () => {
    const toy = await makeToy('toy-webserver');
    addSlowSpec(toy);
    const { child, done } = startToy(toy, ['--', 'slow']);
    await until('the slow test', () => fs.existsSync(path.join(toy.out, 'started')));
    const pids = descendants(child.pid!);
    assert.ok(pids.length >= 4, `Playwright, worker, server and browser: ${pids}`);
    child.kill(signal);
    const result = await done;
    assert.equal(result.code, 130, result.stdout + result.stderr);
    // The reporter closed its batch, so the collector was still listening after the signal.
    assert.match(result.stdout, /Batch invocation id/);
    await assertGone(pids);
    assertNoRawData(toy);
  });
}

test('--run-dir refuses the repo and folders that are not ours', async () => {
  const toy = await makeToy('toy-cjs');
  const run = (runDir: string) => chimp(['run', '--tests', toy.dir, '--run-dir', runDir], toy.env);

  const inside = await run(path.join(toy.dir, 'out'));
  assert.equal(inside.code, 2, inside.stderr);
  assert.match(inside.stderr, /inside the repo/);
  assert.equal(git(toy.dir, 'status', '--porcelain', '--ignored').trim(), '!! node_modules');

  const link = path.join(tempDir(), 'link');
  fs.symlinkSync(toy.dir, link);
  assert.equal((await run(path.join(link, 'out'))).code, 2);

  const theirs = tempDir();
  fs.chmodSync(theirs, 0o755);
  fs.writeFileSync(path.join(theirs, 'keep'), '');
  const existing = await run(theirs);
  assert.equal(existing.code, 2, existing.stderr);
  assert.equal(fs.statSync(theirs).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(theirs), ['keep']);

  // Their files of the names we write stay, in the repo and elsewhere, and an empty folder of theirs is not taken.
  for (const dir of [toy.dir, theirs]) fs.writeFileSync(path.join(dir, 'bundle.json'), 'theirs');
  for (const dir of [toy.dir, theirs]) {
    assert.equal((await run(dir)).code, 2);
    assert.equal(fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8'), 'theirs');
  }
  const empty = tempDir();
  assert.equal((await run(empty)).code, 2);
  assert.deepEqual(fs.readdirSync(empty), []);
});

/** Adds a `globalSetup` that starts a background process and writes its pid. */
function addBackgroundProcess(toy: Toy, options: { detached: boolean }): () => number {
  fs.writeFileSync(
    path.join(toy.dir, 'background.js'),
    `const { spawn } = require('child_process');
     module.exports = () => {
       const child = spawn('sleep', ['120'], { stdio: 'ignore', detached: ${options.detached}, env: process.env });
       child.unref();
       require('fs').writeFileSync(process.env.TOY_OUT + '/background', String(child.pid));
     };`,
  );
  const config = path.join(toy.dir, 'playwright.config.js');
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace("testDir: 'tests',", "testDir: 'tests',\n  globalSetup: './background.js',"));
  return () => Number(fs.readFileSync(path.join(toy.out, 'background'), 'utf8'));
}

function stopBackground(pid: number): void {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      // Gone, or not a group.
    }
  }
}

test('the server is stopped even when the run folder disappears', async () => {
  const toy = await makeToy('toy-webserver');
  addSlowSpec(
    toy,
    `fs.writeFileSync(process.env.TOY_OUT + '/pids', JSON.stringify({ worker: process.pid, runner: process.ppid }));
     fs.rmSync(require('path').dirname(process.env.TESTCHIMP_COVERAGE_DIR), { recursive: true, force: true });
     await fetch(process.env.TESTCHIMP_INGRESS_URL + '/anything', { method: 'POST' }).catch(() => {});`,
  );
  const result = await startToy(toy, ['--json', '--', 'slow']).done;
  assert.equal(result.code, 1, result.stderr);
  // Playwright can also die of the missing folder before the log write fails; either way the run is an error.
  assert.match(JSON.parse(result.stdout).error, /Could not write the run log|did not load into any test/);
  const { runner, worker } = readOut(toy, 'pids');
  await assertGone([runner, worker, readOut(toy, 'server.json').pid]);
});

test('processes started by the project keep exactly the environment they were given', async () => {
  const toy = await makeToy('toy-cjs');
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'child.spec.js'),
    `const { test, expect } = require('@playwright/test');
     const { spawn } = require('child_process');
     const output = (command, args, options) =>
       new Promise((resolve) => {
         let text = '';
         const child = spawn(command, args, options);
         child.stdout.on('data', (d) => (text += d));
         child.on('close', () => resolve(text));
       });
     const print = 'JSON.stringify([process.env.PATH, process.env.MINE, process.env.NODE_OPTIONS])';
     test('inherited', async () => {
       const env = Object.create(process.env);
       env.MINE = 'mine';
       const [PATH, mine] = JSON.parse(await output(process.execPath, ['-p', print], { env }));
       expect(PATH).toBe(process.env.PATH);
       expect(mine).toBe('mine');
     });
     test('cleared options', async () => {
       const env = { ...process.env, NODE_OPTIONS: '' };
       const [, , options] = JSON.parse(await output(process.execPath, ['-p', print], { env }));
       expect(options).toBe('');
     });
     // The same shape as Playwright's own webServer start.
     test('own settings', async () => {
       const env = { PATH: process.env.PATH, TESTCHIMP_MINE: 'mine', NODE_OPTIONS: '--no-warnings' };
       const text = await output('echo "$TESTCHIMP_MINE|$NODE_OPTIONS|$TESTCHIMP_API_KEY"', [], { env, shell: true, detached: true });
       expect(text.trim()).toBe('mine|--no-warnings|');
     });`,
  );
  const result = await runToy(toy, ['--', 'child']);
  // These tests use no page and no API, so there is nothing to report.
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /Nothing was measured/);
  assert.deepEqual(counts(result.stdout), { passed: 3 }, result.stdout);
});

test('a detached process from globalSetup survives Ctrl+C', async () => {
  const toy = await makeToy('toy-webserver');
  const background = addBackgroundProcess(toy, { detached: true });
  addSlowSpec(toy);
  const { child, done } = startToy(toy, ['--', 'slow']);
  await until('the slow test', () => fs.existsSync(path.join(toy.out, 'started')));
  try {
    child.kill('SIGINT');
    const result = await done;
    assert.equal(result.code, 130, result.stdout + result.stderr);
    await assertGone([readOut(toy, 'server.json').pid]);
    assert.ok(alive(background()), "the project's process was stopped");
  } finally {
    stopBackground(background());
  }
});

test("a killed Playwright: the project's processes are left running, and we say so", async () => {
  const toy = await makeToy('toy-webserver');
  const background = addBackgroundProcess(toy, { detached: false });
  addSlowSpec(toy);
  const { done } = startToy(toy, ['--', 'slow']);
  await until('the slow test', () => fs.existsSync(path.join(toy.out, 'started')));
  const { runner, worker } = readOut(toy, 'started');
  try {
    process.kill(runner, 'SIGKILL');
    const result = await done;
    assert.equal(result.code, 1, result.stderr);
    await assertGone([worker, readOut(toy, 'server.json').pid]);
    assert.ok(alive(background()), "the project's process was stopped");
    assert.match(result.stderr, new RegExp(`Left running: process ${background()} `));
  } finally {
    stopBackground(background());
  }
});

test('a run in a partial clone fetches nothing, not even an object that is missing', async () => {
  const toy = await makeToy('toy-cjs');
  const gone = 'web/unused.js';
  fs.writeFileSync(path.join(toy.dir, gone), 'export function unused() {\n  return 1;\n}\n');
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'git.spec.js'),
    `const { test } = require('@playwright/test');
     const { execFileSync } = require('child_process');
     const fs = require('fs');
     test('git', () => {
       let read = true;
       try { execFileSync('git', ['cat-file', '-p', 'HEAD:${gone}'], { stdio: 'ignore' }); } catch { read = false; }
       const env = [process.env.GIT_NO_LAZY_FETCH, process.env.GIT_ALLOW_PROTOCOL, process.env.GIT_TERMINAL_PROMPT];
       fs.writeFileSync(process.env.TOY_OUT + '/git.json', JSON.stringify({ read, env }));
     });`,
  );
  git(toy.dir, 'add', '-A');
  git(toy.dir, '-c', 'user.name=toy', '-c', 'user.email=toy@example.invalid', 'commit', '-qm', 'more');
  git(toy.dir, 'config', 'uploadpack.allowfilter', 'true');
  const clone = path.join(tempDir(), 'partial');
  git(path.dirname(clone), 'clone', '-q', '--filter=blob:none', '--no-checkout', `file://${toy.dir}`, clone);
  git(clone, 'sparse-checkout', 'set', '--no-cone', '/*', `!/${gone}`);
  git(clone, 'checkout', '-q');
  fs.symlinkSync(path.join(ROOT, 'test', 'playwrights', 'latest', 'node_modules'), path.join(clone, 'node_modules'));
  assert.ok(!fs.existsSync(path.join(clone, gone)));
  const objects = () => git(clone, 'count-objects', '-v');
  const before = objects();
  toy.dir = clone;
  // Git settings that let a fetch from the clone's `file` remote through, so that only ours can stand in its way.
  for (const name of Object.keys(toy.env)) if (name.startsWith('GIT_')) delete toy.env[name];
  const settings = path.join(toy.out, 'gitconfig');
  fs.writeFileSync(settings, '[protocol "file"]\n\tallow = always\n');
  Object.assign(toy.env, { GIT_CONFIG_GLOBAL: settings, GIT_CONFIG_NOSYSTEM: '1' });
  await withServer(toy, async () => {
    const result = await runToy(toy);
    assert.deepEqual(readOut(toy, 'git.json'), { read: false, env: ['1', null, null] }, result.stdout + result.stderr);
    assert.equal(objects(), before, result.stdout + result.stderr);
  });
});

test("a suite that fetches in its own run does so as it would without us", async () => {
  const toy = await makeToy('toy-cjs');
  const bare = path.join(tempDir(), 'remote.git');
  git(toy.dir, 'clone', '-q', '--bare', toy.dir, bare);
  fs.writeFileSync(
    path.join(toy.dir, 'setup-git.js'),
    `const { spawnSync } = require('child_process');
     const fs = require('fs');
     module.exports = () => {
       const run = (...args) => {
         const { status, stdout, stderr } = spawnSync('git', args, { encoding: 'utf8' });
         return { status, stdout, stderr };
       };
       fs.writeFileSync(process.env.TOY_OUT + '/remotes.json', JSON.stringify({
         file: run('ls-remote', ${JSON.stringify(`file://${bare}`)}),
         // Nothing listens there, so no network is needed for it to fail in the same way each time.
         https: run('-c', 'protocol.allow=always', 'ls-remote', 'https://127.0.0.1:1/repo.git'),
         env: [process.env.GIT_ALLOW_PROTOCOL || null, process.env.GIT_TERMINAL_PROMPT || null],
       }));
     };`,
  );
  const config = path.join(toy.dir, 'playwright.config.js');
  fs.appendFileSync(config, "module.exports.globalSetup = './setup-git.js';\n");
  delete toy.env.GIT_ALLOW_PROTOCOL;
  delete toy.env.GIT_TERMINAL_PROMPT;
  await withServer(toy, async () => {
    await plainRun(toy);
    const without = readOut(toy, 'remotes.json');
    assert.equal(without.file.status, 0, without.file.stderr);
    assert.match(without.https.stderr, /127\.0\.0\.1/);
    fs.rmSync(path.join(toy.out, 'remotes.json'));
    const result = await runToy(toy);
    assert.deepEqual(readOut(toy, 'remotes.json'), without, result.stdout + result.stderr);
  });
});
