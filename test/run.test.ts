import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  CLI, ROOT, addSpy, apiCalls, bodies, chimp, counts, functionsRun, git, makeToy, plainRun, readLog, runToy, start, tempDir,
  withServer, type Toy, type Version,
} from './helpers.ts';

async function assertMeasured(toy: Toy): Promise<void> {
  await withServer(toy, async () => {
    const plain = await plainRun(toy);
    assert.deepEqual(plain, { passed: 2, failed: 1 });
    // A suite's own reporter leaves files behind in a plain run.
    git(toy.dir, 'clean', '-qfdx', '-e', 'node_modules');

    const result = await runToy(toy);
    const output = result.stdout + result.stderr;
    assert.equal(result.code, 0, output);
    assert.deepEqual(counts(result.stdout), plain, output);

    const posts = readLog(toy.runDir);
    const functions = await functionsRun(toy, posts);
    for (const name of ['greet', 'unused', 'hello', 'never']) assert.ok(functions.all.has(name), `${name} in source`);
    assert.ok(functions.run.has('greet'), 'greet run');
    assert.ok(functions.run.has('hello'), 'hello run');
    assert.ok(!functions.run.has('unused'), 'unused not run');
    assert.ok(!functions.run.has('never'), 'never not run');
    assert.ok(apiCalls(posts).includes('GET /api/hello 200'), apiCalls(posts).join(', '));
    // Once each: a suite that already reports to TestChimp must not report twice.
    assert.equal(bodies(posts, '/ingest_smarttest_execution_report').length, 3);
    assert.equal(bodies(posts, '/coverage/batch_open').length, 1);
    assert.deepEqual(
      bodies(posts, '/coverage/batch_close').flatMap((b) => b.collectors.map((c: any) => c.status)),
      ['CODE_COLLECTOR_OK', 'CODE_COLLECTOR_OK'],
    );
  });
  // Nothing changed or added, ignored files included.
  assert.equal(git(toy.dir, 'status', '--porcelain', '--ignored').trim(), '!! node_modules');
  assert.equal(fs.statSync(toy.runDir).mode & 0o777, 0o700);
}

const FIXTURES: [string, Version][] = [
  ['toy-cjs', 'latest'],
  ['toy-esm', 'latest'],
  ['toy-ts', 'latest'],
  ['toy-wrapped', 'latest'],
  ['toy-node-options', 'latest'],
  ['toy-cjs', 'v140'],
  ['toy-esm', 'v140'],
  ['toy-node-options', 'v140'],
];

for (const [fixture, version] of FIXTURES) {
  test(`${fixture} is measured (Playwright ${version})`, async () => assertMeasured(await makeToy(fixture, version)));
}

test('the project keeps its own reporters and teardown', async () => {
  const toy = await makeToy('toy-reporters');
  await assertMeasured(toy);
  for (const file of ['own-reporter', 'own-teardown', 'results.json']) {
    assert.ok(fs.existsSync(path.join(toy.out, file)), file);
  }
});

test('--json prints one object on stdout and Playwright output on stderr', async () => {
  const toy = await makeToy('toy-cjs');
  await withServer(toy, async () => {
    const result = await runToy(toy, ['--json', '--', '--grep', 'api hello']);
    assert.equal(result.code, 0, result.stderr);
    const json = JSON.parse(result.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.wrapped, true);
    assert.equal(json.playwrightExitCode, 0);
    assert.equal(json.runDir, toy.runDir);
    assert.equal(json.batchId, bodies(readLog(toy.runDir), '/coverage/batch_open')[0].batchInvocationId);
    assert.deepEqual(counts(result.stderr), { passed: 1 });
  });
});

test("the caller's TestChimp settings and proxy reach no child, and nothing leaves the machine", async () => {
  const toy = await makeToy('toy-wrapped');
  const spied = addSpy(toy);
  Object.assign(toy.env, {
    TESTCHIMP_API_KEY: 'planted-s3cret',
    TESTCHIMP_INGRESS_URL: 'https://example.invalid',
    TESTCHIMP_RELEASE: 'planted-s3cret',
    HTTP_PROXY: 'http://proxy.invalid:3128',
  });
  // The server is the test's own child, not the CLI's.
  await withServer({ ...toy, env: { ...toy.env, NODE_OPTIONS: '' } }, async () => {
    const result = await runToy(toy);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!(result.stdout + result.stderr).includes('planted-s3cret'));
  });
  const lines = spied();
  const children = lines.filter((l) => l.argv && l.argv[0] !== CLI);
  assert.ok(children.length >= 2, 'Playwright and a worker');
  for (const child of children) {
    assert.ok(!JSON.stringify(child.env).match(/planted-s3cret|example\.invalid/), JSON.stringify(child));
    for (const name of ['BACKEND_URL', 'INGRESS_URL', 'PLATFORM_BACKEND_URL']) {
      assert.match(child.env[`TESTCHIMP_${name}`], /^http:\/\/127\.0\.0\.1:\d+$/);
    }
  }
  const hosts = new Set(lines.filter((l) => l.host).map((l) => l.host));
  assert.ok(hosts.size > 0);
  for (const host of hosts) assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host), `connected to ${host}`);
  assert.equal(bodies(readLog(toy.runDir), '/ingest_smarttest_execution_report').length, 3);
});

/** A project whose installed "Playwright" only prints and exits, so our hooks never load into a test. */
function fakeProject(version: string): { dir: string; runDir: string } {
  const base = tempDir();
  const dir = path.join(base, 'repo');
  const pkg = path.join(dir, 'node_modules', '@playwright', 'test');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/test', version }));
  // It answers `--list` as far as `run` needs, and otherwise only claims that tests passed.
  const list = { configFile: path.join(dir, 'playwright.config.js'), projects: [], webServers: [], files: [], tests: 3, errors: [] };
  fs.writeFileSync(
    path.join(pkg, 'cli.js'),
    `const file = process.env.COVERAGE_CHIMP_LIST_FILE;
     if (file) require('fs').writeFileSync(file, ${JSON.stringify(JSON.stringify(list))});
     console.log("3 passed");\n`,
  );
  return { dir, runDir: path.join(base, 'run') };
}

test('Playwright older than 1.40 is refused', async () => {
  const { dir, runDir } = fakeProject('1.39.0');
  const result = await chimp(['run', '--tests', dir, '--run-dir', runDir]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /1\.39\.0/);
  assert.match(result.stderr, /1\.40 or newer/);
  assert.ok(!result.stdout.includes('3 passed'), 'Playwright was not started');
});

test('no Playwright is wrong usage', async () => {
  const dir = tempDir();
  const result = await chimp(['run', '--tests', dir, '--run-dir', path.join(tempDir(), 'run'), '--json']);
  assert.equal(result.code, 2);
  assert.match(JSON.parse(result.stdout).error, /Playwright was not found/);
});

test('a passing run that our hooks never saw fails and says nothing was measured', async () => {
  const { dir, runDir } = fakeProject('1.50.0');
  const result = await chimp(['run', '--tests', dir, '--run-dir', runDir, '--json']);
  assert.equal(result.code, 1, result.stderr);
  const json = JSON.parse(result.stdout);
  assert.equal(json.ok, false);
  assert.equal(json.wrapped, false);
  assert.match(json.error, /Nothing was measured/);
});

test('--help prints the usage', async () => {
  const result = await chimp(['--help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /coverage-chimp run --tests/);
});

test('wrong usage exits 2', async () => {
  for (const args of [[], ['nope'], ['run'], ['run', '--tests', '/does/not/exist'], ['run', '--what'], ['run', '--tests', '.', 'stray']]) {
    const result = await chimp(args);
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /coverage-chimp|tests folder/);
  }
});

test('the preload path survives quotes, backslashes and spaces in NODE_OPTIONS', async () => {
  const { requireOption } = await import('../src/run/env.ts');
  const dir = path.join(tempDir(), 'a "b" \\c (d) #e');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'p.cjs'), 'process.stdout.write("loaded");');
  const result = await start(['-e', ''], { env: { ...process.env, NODE_OPTIONS: requireOption(path.join(dir, 'p.cjs')) } }).done;
  assert.equal(result.stdout, 'loaded', result.stderr);
});

test('package.json: our own @testchimp packages follow latest, every other dependency is pinned exactly', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const [name, version] of Object.entries(pkg.dependencies)) {
    if (name.startsWith('@testchimp/')) assert.equal(version, 'latest', name);
    else assert.match(String(version), /^\d+\.\d+\.\d+$/, name);
  }
});
