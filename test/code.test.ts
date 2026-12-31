import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as lib from '@testchimp/code-coverage';
import { changesSince } from '../src/code/changes.ts';
import { codeResults } from '../src/code/results.ts';
import { findStartPoints } from '../src/code/startPoints.ts';
import { gitState } from '../src/check/git.ts';
import type { CollectorResult } from '../src/run/collectors.ts';
import { tempDir } from './helpers.ts';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const DAY = 24 * 3600 * 1000;

interface Repo {
  dir: string;
  git(...args: string[]): string;
  write(file: string, text: string): void;
  commit(daysAgo: number, message?: string): string;
}

function makeRepo(): Repo {
  const dir = fs.realpathSync(tempDir('chimp-code'));
  const run = (env: NodeJS.ProcessEnv, args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const repo: Repo = {
    dir,
    git: (...args) => run({}, args),
    write(file, text) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    },
    commit(daysAgo, message = 'change') {
      const date = new Date(NOW - daysAgo * DAY).toISOString();
      run({}, ['add', '-A']);
      run({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, ['commit', '-qm', message, '--allow-empty']);
      return run({}, ['rev-parse', 'HEAD']).trim();
    },
  };
  repo.git('init', '-q', '-b', 'main');
  repo.git('config', 'user.name', 'Priyanka Raman');
  repo.git('config', 'user.email', 'priyanka@corp.example');
  return repo;
}

const component = (name: string, root: string, more: object = {}) => ({ name, language: 'javascript' as const, sourceRoots: [root], ...more });
const configOf = (...components: object[]) => lib.parseCodeCoverageConfig({ schemaVersion: 1, components });
const CONFIG = configOf(component('app', 'src'));
const measured = (name = 'app', more: Partial<CollectorResult> = {}): CollectorResult => ({
  component: name,
  type: 'browser',
  status: 'measured',
  ...more,
});

async function unitsOf(repo: Repo, file: string) {
  return (await lib.scanSource(file, fs.readFileSync(path.join(repo.dir, file), 'utf8')))!.units;
}

/** A collector log as the reporter writes it: line evidence, then which test ran what. */
async function writeLog(
  repo: Repo,
  ran: { file: string; name: string; component?: string; covered?: number[]; side?: string }[],
  tests: Record<string, string[]> = {},
): Promise<string> {
  const evidence = [];
  const idOf = new Map<string, string>();
  for (const r of ran) {
    const unit = (await unitsOf(repo, r.file)).find((u) => u.name === r.name)!;
    const functionId = lib.functionIdFor(r.file, unit.signature);
    idOf.set(r.name, functionId);
    evidence.push({
      functionId,
      bodyHash: unit.bodyHash,
      side: r.side ?? 'CODE_SIDE_CLIENT',
      componentName: r.component ?? 'app',
      executableRelLines: unit.codeRelLines,
      coveredRelLines: r.covered ?? unit.codeRelLines,
    });
  }
  const bits = lib.buildTestBitsets(
    idOf.values(),
    new Map(Object.entries(tests).map(([ref, names]) => [ref, new Set(names.map((n) => idOf.get(n)!))])),
  );
  const lines = [
    { url: '/api/ingest_code_function_evidence', body: { batchInvocationId: 'b', evidence } },
    {
      url: '/api/ingest_code_test_evidence',
      body: {
        batchInvocationId: 'b',
        chunkIndex: 0,
        functionIds: bits.functionIds,
        tests: Object.entries(bits.tests).map(([testExecutionRef, coveredBitset]) => ({ testExecutionRef, coveredBitset })),
      },
    },
  ];
  const file = path.join(tempDir(), 'collector.jsonl');
  fs.writeFileSync(file, lines.map((l) => JSON.stringify({ method: 'POST', ...l })).join('\n') + '\n');
  return file;
}

const SOURCE = `export function used(a) {
  if (a) {
    return 1;
  }
  return 2;
}

export function unused() {
  return 'SECRET-BODY';
}
`;

function simpleRepo(): Repo {
  const repo = makeRepo();
  repo.write('src/a.js', SOURCE);
  repo.commit(1, 'SECRET-MESSAGE');
  return repo;
}

const byName = <T extends { name: string }>(list: T[], name: string) => list.find((f) => f.name === name)!;

test('every function of a measured component is listed, with its lines and tests, in a fixed order', async () => {
  const repo = simpleRepo();
  const log = await writeLog(repo, [{ file: 'src/a.js', name: 'used', covered: [0, 1, 2] }], {
    't2-b_attempt_0': ['used'],
    't1-a_attempt_0': ['used'],
    't1-a_attempt_1_r2': ['used'],
  });
  const result = await codeResults(log, repo.dir, CONFIG, [measured()]);
  assert.deepEqual(result.components, [{ name: 'app', language: 'javascript', status: 'measured' }]);
  const used = byName(result.functions, 'used');
  assert.deepEqual(Object.keys(used), [
    'id', 'component', 'path', 'name', 'signature', 'startLine', 'endLine', 'executable', 'coveredE2e', 'unit', 'tests',
  ]);
  assert.equal(used.id, lib.functionIdFor('src/a.js', used.signature));
  assert.equal(used.coveredE2e, 3);
  assert.equal(used.unit, null);
  assert.deepEqual(used.tests, ['t1-a', 't2-b']);
  const unused = byName(result.functions, 'unused');
  assert.equal(unused.coveredE2e, 0);
  assert.ok(unused.executable > 0);
  assert.deepEqual(unused.tests, []);
  assert.deepEqual(result.functions.map((f) => f.startLine), [...result.functions.map((f) => f.startLine)].sort((a, b) => a - b));
  assert.equal(JSON.stringify(await codeResults(log, repo.dir, CONFIG, [measured()])), JSON.stringify(result));
  for (const secret of ['SECRET-BODY', 'SECRET-MESSAGE', 'Priyanka', 'corp.example']) {
    assert.ok(!JSON.stringify(result).includes(secret), secret);
  }
});

test('a component that is not measured has its reason and no number; a note reaches a measured one', async () => {
  const repo = makeRepo();
  for (const name of ['ok', 'dirty', 'go', 'bare', 'silent']) repo.write(`${name}/a.js`, `export function ${name}() {\n  return 1;\n}\n`);
  repo.commit(1);
  const config = configOf(...['ok', 'dirty', 'go', 'bare', 'silent'].map((n) => component(n, n)));
  const log = await writeLog(repo, [
    { file: 'ok/a.js', name: 'ok', component: 'ok' },
    { file: 'dirty/a.js', name: 'dirty', component: 'dirty' },
  ]);
  const result = await codeResults(log, repo.dir, config, [
    measured('ok', { note: 'No Python server of its own was seen.' }),
    measured('dirty', { status: 'not_measured', reason: 'There are uncommitted changes.' }),
    measured('go', { status: 'not_measured', reason: 'Another collector of this component was not measured.' }),
    measured('go', { status: 'not_supported', type: 'go-cover', reason: 'Coverage Chimp cannot measure a deferred go-cover collector yet.' }),
    measured('silent'),
  ]);
  const of = (name: string) => byName(result.components, name);
  assert.deepEqual(of('ok'), { name: 'ok', language: 'javascript', status: 'measured', reason: 'No Python server of its own was seen.' });
  assert.equal(of('dirty').status, 'not_measured');
  assert.equal(of('dirty').reason, 'There are uncommitted changes.');
  assert.equal(of('go').status, 'not_supported');
  assert.match(of('go').reason!, /go-cover/);
  assert.equal(of('bare').status, 'not_measured');
  assert.match(of('bare').reason!, /no collector/i);
  // Said to be fine, but nothing that was collected is of this code.
  assert.equal(of('silent').status, 'not_measured');
  assert.deepEqual([...new Set(result.functions.map((f) => f.component))], ['ok']);
});

test('a name that holds what looks like a person or a secret does not carry it', async () => {
  const repo = makeRepo();
  repo.write(
    'src/a.js',
    `export const handlers = { 'jane.doe@corp.example': () => 1 };
router.get('/keys/sk-live-4f9a0c2e7b1d', (req, res) => { res.send(); });
router.get('/orders/:id', (req, res) => { res.send(); });
`,
  );
  repo.commit(1);
  const units = await unitsOf(repo, 'src/a.js');
  const log = await writeLog(repo, [{ file: 'src/a.js', name: units[0]!.name }]);
  const result = await codeResults(log, repo.dir, CONFIG, [measured()]);
  const text = JSON.stringify(result);
  assert.ok(!text.includes('jane.doe') && !text.includes('sk-live'), text);
  assert.ok(text.includes('/orders/:id'), text);
});

test('unit reports count only when newer than the commit and every source file', async () => {
  const repo = makeRepo();
  repo.write('src/a.js', SOURCE);
  repo.write('src/b.js', 'export function other() {\n  return 1;\n}\n');
  repo.write('.gitignore', 'coverage/\n');
  repo.commit(1);
  const lcov = 'SF:src/a.js\nDA:2,1\nDA:3,1\nDA:4,0\nDA:5,0\nDA:9,0\nend_of_record\n';
  repo.write('coverage/lcov.info', lcov);
  const report = (layers: string[]) =>
    configOf(component('app', 'src', { testReports: [{ layers, format: 'lcov', path: 'coverage/lcov.info' }] }));
  const config = report(['unit']);
  const log = await writeLog(repo, [{ file: 'src/a.js', name: 'used' }]);
  const at = (file: string, ms: number) => fs.utimesSync(path.join(repo.dir, file), new Date(ms), new Date(ms));
  const unit = async (c = config) => {
    const result = await codeResults(log, repo.dir, c, [measured()]);
    return { functions: result.functions, notes: result.notes.join(' ') };
  };

  at('src/a.js', NOW - 2 * DAY);
  at('src/b.js', NOW - 2 * DAY);
  at('coverage/lcov.info', NOW);
  let got = await unit();
  assert.equal(byName(got.functions, 'used').unit, 2);
  assert.equal(byName(got.functions, 'unused').unit, 0);
  // A file that the report does not know of was not measured, which is not the same as 0.
  assert.equal(byName(got.functions, 'other').unit, null);
  assert.equal(byName((await unit(report(['integration']))).functions, 'used').unit, null);

  at('coverage/lcov.info', NOW - 1.5 * DAY);
  got = await unit();
  assert.equal(byName(got.functions, 'used').unit, null, 'older than the commit');
  assert.match(got.notes, /older/);

  at('coverage/lcov.info', NOW);
  at('src/b.js', NOW + DAY);
  assert.equal(byName((await unit()).functions, 'used').unit, null, 'older than a source file');
});

test('a JaCoCo report is left alone when the tool is not here: nothing is downloaded', async () => {
  const repo = makeRepo();
  repo.write('src/a.js', SOURCE);
  repo.commit(1);
  repo.write('jacoco.exec', 'x');
  const config = configOf(component('app', 'src', { testReports: [{ layers: ['unit'], format: 'jacoco-exec', path: 'jacoco.exec', classesDirs: ['src'] }] }));
  const log = await writeLog(repo, [{ file: 'src/a.js', name: 'used' }]);
  const before = process.env.TESTCHIMP_TOOLS_DIR;
  const tools = tempDir();
  process.env.TESTCHIMP_TOOLS_DIR = tools;
  try {
    const result = await codeResults(log, repo.dir, config, [measured()]);
    assert.match(result.notes.join(' '), /JaCoCo/);
    assert.deepEqual(fs.readdirSync(tools), []);
  } finally {
    if (before === undefined) delete process.env.TESTCHIMP_TOOLS_DIR;
    else process.env.TESTCHIMP_TOOLS_DIR = before;
  }
});

/** 40 days of history: two tags, a branch off main, and more than 15 commits. */
function history(): { repo: Repo; shas: Record<string, string> } {
  const repo = makeRepo();
  const shas: Record<string, string> = {};
  const step = (name: string, daysAgo: number) => {
    repo.write(`src/${name}.js`, `export function ${name}() {\n  return 1;\n}\n`);
    shas[name] = repo.commit(daysAgo);
  };
  step('first', 40);
  repo.git('tag', 'v1.0.0');
  step('second', 35);
  repo.git('tag', '-a', 'jane.doe@corp.example', '-m', 'x');
  step('third', 20);
  step('fourth', 10);
  repo.git('checkout', '-qb', 'feature');
  for (let i = 0; i < 17; i++) step(`f${i}`, 5 - i * 0.2);
  repo.git('tag', 'at-head');
  shas.head = shas.f16!;
  return { repo, shas };
}

test('start points: tags, the branch point, dates, then commits, each commit once, at most 32', async () => {
  const { repo, shas } = history();
  const { points } = await findStartPoints(repo.dir);
  const kinds = points.map((p) => p.kind);
  assert.deepEqual(kinds, [...kinds].sort((a, b) => ['tag', 'branch', 'date', 'commit'].indexOf(a) - ['tag', 'branch', 'date', 'commit'].indexOf(b)));
  const of = (kind: string) => points.filter((p) => p.kind === kind);
  // The newest tag first. The one on HEAD would show no change.
  assert.deepEqual(of('tag').map((p) => p.sha), [shas.second, shas.first]);
  assert.deepEqual(of('tag').map((p) => p.label), ['tag 2026-11-15', 'v1.0.0']);
  assert.deepEqual(of('branch').map((p) => [p.sha, p.label]), [[shas.fourth, 'main']]);
  // 7 days before HEAD is the commit of 10 days ago, which the branch point has; 14 and 30 days have their own.
  assert.deepEqual(of('date').map((p) => [p.sha, p.label]), [[shas.third, '14 days ago'], [shas.second, '30 days ago']].filter(([sha]) => sha !== shas.second));
  assert.equal(of('commit').length, 15);
  assert.equal(new Set(points.map((p) => p.sha)).size, points.length);
  assert.equal(new Set(points.map((p) => p.id)).size, points.length);
  assert.ok(points.every((p) => p.sha !== shas.head && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(p.date)));
  assert.ok(!JSON.stringify(points).includes('corp.example'));

  for (let i = 0; i < 40; i++) repo.git('tag', `n${i}`, `HEAD~${(i % 20) + 1}`);
  assert.ok((await findStartPoints(repo.dir)).points.length <= 32);
});

test('start points reach back 3 months when the history does', async () => {
  const repo = makeRepo();
  repo.write('src/old.js', 'export function old() {\n  return 1;\n}\n');
  const old = repo.commit(100);
  repo.write('src/mid.js', 'export function mid() {\n  return 1;\n}\n');
  const mid = repo.commit(45);
  repo.write('src/recent.js', 'export function recent() {\n  return 1;\n}\n');
  repo.commit(8);
  repo.write('src/head.js', 'export function head() {\n  return 1;\n}\n');
  repo.commit(1);
  const { points } = await findStartPoints(repo.dir);
  const dates = points.filter((p) => p.kind === 'date').map((p) => [p.label, p.sha]);
  // 90 days before HEAD is the commit of 100 days ago. The commit of 45 days ago is the answer for 14 and 30 days
  // too, and each commit is listed once, under the shortest span.
  assert.deepEqual(dates.filter(([label]) => label === '90 days ago'), [['90 days ago', old]]);
  assert.deepEqual(dates.filter(([label]) => label === '14 days ago'), [['14 days ago', mid]]);
  assert.ok(!dates.some(([label]) => label === '30 days ago'));
});

test('start points say what is missing: no commit, one commit, no tags, shallow, detached', async () => {
  const empty = makeRepo();
  const none = await findStartPoints(empty.dir);
  assert.deepEqual(none.points, []);
  assert.match(none.notes.join(' '), /no commit/i);

  const one = simpleRepo();
  const single = await findStartPoints(one.dir);
  assert.deepEqual(single.points, []);
  assert.match(single.notes.join(' '), /only one commit/i);
  assert.match(single.notes.join(' '), /no tags/i);

  const { repo } = history();
  const clone = path.join(tempDir(), 'clone');
  execFileSync('git', ['clone', '-q', '--depth', '3', '--no-tags', `file://${repo.dir}`, clone]);
  const shallow = await findStartPoints(clone);
  assert.match(shallow.notes.join(' '), /shallow/i);
  assert.match(shallow.notes.join(' '), /no tags/i);
  assert.equal(shallow.points.filter((p) => p.kind === 'commit').length, 2);

  repo.git('checkout', '-q', '--detach');
  const detached = await findStartPoints(repo.dir);
  assert.match(detached.notes.join(' '), /detached/i);
  assert.ok(detached.points.length > 0);
});

const fn = (name: string, body = '1') => `export function ${name}(x) {\n  return ${name.length} + ${body};\n}\n`;

/** Since the first commit: one added, one modified, one moved, one deleted, one with a new signature. */
function changedRepo() {
  const repo = makeRepo();
  repo.write('src/a.js', fn('modified') + fn('gone', 'x * 7') + fn('same') + 'export function sig(a) {\n  return a;\n}\n');
  repo.write('src/old.js', fn('wandering', 'x * 3'));
  repo.write('other/o.js', fn('elsewhere'));
  const base = repo.commit(3);
  repo.write('src/a.js', fn('modified', '2') + fn('same') + fn('added') + 'export function sig(a, b) {\n  return a + b;\n}\n');
  fs.rmSync(path.join(repo.dir, 'src/old.js'));
  repo.write('src/new.js', fn('wandering', 'x * 3'));
  repo.write('other/o.js', fn('elsewhere', '2'));
  repo.commit(1);
  return { repo, base };
}

const CHANGE_CONFIG = configOf(component('app', 'src'), component('other', 'other'));
const point = (sha: string, id = `commit-${sha.slice(0, 12)}`) => ({ id, kind: 'commit' as const, label: sha.slice(0, 7), sha, date: '2026-12-17T12:00:00.000Z' });
const idOf = async (repo: Repo, file: string, name: string) =>
  lib.functionIdFor(file, (await unitsOf(repo, file)).find((u) => u.name === name)!.signature);

test('since a start point: added, modified, moved and deleted, of measured components only', async () => {
  const { repo, base } = changedRepo();
  const result = await changesSince(repo.dir, [point(base)], 60_000, { config: CHANGE_CONFIG, measured: ['app'] });
  const [since] = result.startPoints;
  const ids = async (...names: [string, string][]) => (await Promise.all(names.map(([f, n]) => idOf(repo, f, n)))).sort();
  assert.deepEqual(since!.functions.added, await ids(['src/a.js', 'added']));
  assert.deepEqual(since!.functions.modified, await ids(['src/a.js', 'modified'], ['src/a.js', 'sig']));
  assert.deepEqual(since!.functions.moved, await ids(['src/new.js', 'wandering']));
  assert.deepEqual(since!.functions.deleted, [{ path: 'src/a.js', name: 'gone' }]);
  assert.equal(since!.specs, null);
  assert.equal(result.defaultStartPoint, since!.id);
  assert.deepEqual(Object.keys(since!).filter((k) => k !== 'specNote'), ['id', 'kind', 'label', 'sha', 'date', 'functions', 'specs']);
});

test('at the time limit it stops and keeps what is finished', async () => {
  const { repo, base } = changedRepo();
  const head = repo.git('rev-parse', 'HEAD').trim();
  const points = [point(base, 'one'), point(head, 'two')];
  const options = { config: CHANGE_CONFIG, measured: ['app'] };
  const nothing = await changesSince(repo.dir, points, 0, options);
  assert.deepEqual(nothing.startPoints, []);
  assert.equal(nothing.defaultStartPoint, null);
  assert.match(nothing.notes.join(' '), /time/i);

  // A clock that passes the limit while the second point is worked on.
  let time = 0;
  let late = false;
  const labelled = points.map((p) => ({ ...p }));
  Object.defineProperty(labelled[1], 'sha', { get: () => ((late = true), head), enumerable: true });
  const part = await changesSince(repo.dir, labelled, 60_000, { ...options, now: () => (late ? (time += 100_000) : 0) });
  assert.deepEqual(part.startPoints.map((p) => p.id), ['one']);
  assert.match(part.notes.join(' '), /1 of 2/);
});

const SPEC = (field: string) =>
  `openapi: 3.0.0\ninfo: {title: x, version: '1'}\npaths:\n  /orders:\n    get:\n      responses:\n        '200':\n          content:\n            application/json:\n              schema: {type: object, properties: {${field}: {type: string}}}\n`;

test('a spec is stored once, followed when it moved, and null with a note when it is not committed', async () => {
  const repo = makeRepo();
  repo.write('src/a.js', fn('one'));
  const none = repo.commit(6);
  repo.write('api/openapi.yaml', SPEC('total'));
  const first = repo.commit(5);
  repo.write('src/a.js', fn('two'));
  const second = repo.commit(4);
  fs.mkdirSync(path.join(repo.dir, 'spec'));
  repo.git('mv', 'api/openapi.yaml', 'spec/openapi.yaml');
  repo.commit(2);
  repo.write('spec/openapi.yaml', SPEC('status'));
  repo.commit(1);
  const options = { config: CONFIG, measured: ['app'], specs: [{ service: 'api', file: 'spec/openapi.yaml' }] };
  const points = [point(first), point(second), point(none)];
  const result = await changesSince(repo.dir, points, 60_000, options);
  const [a, b, c] = result.startPoints;
  assert.equal(result.specs.length, 2);
  assert.deepEqual(a!.specs, b!.specs);
  assert.notDeepEqual(result.currentSpec, a!.specs);
  assert.deepEqual(result.specs.map((s) => s.id), [...result.specs.map((s) => s.id)].sort());
  assert.ok(result.specs.some((s) => s.id === a!.specs![0]!.specId && JSON.stringify(s.doc).includes('total')));
  assert.equal(c!.specs, null);
  assert.match(c!.specNote!, /not committed/);

  repo.write('generated.yaml', SPEC('total'));
  const untracked = await changesSince(repo.dir, [point(first)], 60_000, {
    ...options,
    specs: [{ service: 'api', file: 'generated.yaml' }],
  });
  assert.equal(untracked.startPoints[0]!.specs, null);
  assert.match(untracked.startPoints[0]!.specNote!, /not committed/);
  assert.deepEqual(untracked.currentSpec, []);
  assert.deepEqual(untracked.specs, []);
});

test('an object that a partial clone does not have is a note, and is not fetched', async () => {
  const { repo, base } = changedRepo();
  repo.git('config', 'uploadpack.allowfilter', 'true');
  const clone = path.join(tempDir(), 'partial');
  execFileSync('git', ['clone', '-q', '--filter=blob:none', `file://${repo.dir}`, clone], { stdio: 'ignore' });
  const objects = () => execFileSync('git', ['count-objects', '-v'], { cwd: clone, encoding: 'utf8' });
  const before = objects();
  const result = await changesSince(clone, [point(base)], 60_000, { config: CHANGE_CONFIG, measured: ['app'] });
  assert.deepEqual(result.startPoints, []);
  assert.match(result.notes.join(' '), /not in this clone/);
  assert.equal(objects(), before);
});

test('every git command is offline', async () => {
  const { repo, base } = changedRepo();
  const bin = tempDir();
  const seen = path.join(bin, 'seen');
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh\necho "$GIT_NO_LAZY_FETCH,$GIT_ALLOW_PROTOCOL,$GIT_TERMINAL_PROMPT $*" >> "${seen}"\nexec "${real}" "$@"\n`,
    { mode: 0o755 },
  );
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try {
    const log = await writeLog(repo, [{ file: 'src/a.js', name: 'same' }]);
    await codeResults(log, repo.dir, CHANGE_CONFIG, [measured()]);
    await findStartPoints(repo.dir);
    await changesSince(repo.dir, [point(base)], 60_000, {
      config: CHANGE_CONFIG,
      measured: ['app'],
      specs: [{ service: 'api', file: 'src/a.js' }],
    });
    gitState(repo.dir, [], []);
  } finally {
    process.env.PATH = before;
  }
  const lines = fs.readFileSync(seen, 'utf8').trim().split('\n');
  assert.ok(lines.length > 10);
  assert.deepEqual(lines.filter((l) => !l.startsWith('1,file,0 ') || / (fetch|pull|clone)\b/.test(l)), []);
});

// CHIMP_TEST_MILLIWAYS=<clone at v1.1.0>,<collector.jsonl of a run of it>
const [milliways, milliwaysLog] = (process.env.CHIMP_TEST_MILLIWAYS ?? '').split(',');

test('Milliways since v1.0.0: 80 functions changed, 52 of them run by E2E', { skip: !milliwaysLog }, async () => {
  const config = lib.loadCodeCoverageConfig(milliways!)!;
  const names = config.components.map((c) => c.name);
  const results = await codeResults(milliwaysLog!, milliways!, config, names.map((n) => measured(n)));
  const { points } = await findStartPoints(milliways!);
  const tag = points.find((p) => p.label === 'v1.0.0')!;
  const changes = await changesSince(milliways!, points, 60_000, {
    config,
    measured: names,
    specs: [{ service: 'backend', file: 'backend/openapi.yaml' }],
  });
  const since = changes.startPoints.find((p) => p.id === tag.id)!;
  const changed = [...since.functions.added, ...since.functions.modified, ...since.functions.moved];
  const run = new Set(results.functions.filter((f) => f.coveredE2e !== 0).map((f) => f.id));
  console.log({
    functions: results.functions.length,
    changed: changed.length,
    run: changed.filter((id) => run.has(id)).length,
    deleted: since.functions.deleted.length,
    startPoints: changes.startPoints.length,
    specs: changes.specs.length,
    notes: [...results.notes, ...changes.notes],
  });
  assert.equal(changed.length, 80);
  assert.equal(changed.filter((id) => run.has(id)).length, 52);
});

test('a release with many tags on one commit takes one start point, so each release keeps its own', async () => {
  const repo = makeRepo();
  const releases: string[] = [];
  for (const [i, daysAgo] of [9, 6, 3].entries()) {
    repo.write('src/a.js', fn('one', String(i)));
    releases.push(repo.commit(daysAgo));
    for (let p = 0; p < 12; p++) repo.git('tag', `pkg${p}-v1.${i}.0`);
  }
  repo.write('src/a.js', fn('one', '9'));
  repo.commit(1);
  const tags = (await findStartPoints(repo.dir)).points.filter((p) => p.kind === 'tag');
  assert.deepEqual(tags.map((p) => p.sha), [...releases].reverse());
  assert.deepEqual(tags.map((p) => p.label), ['pkg9-v1.2.0', 'pkg9-v1.1.0', 'pkg9-v1.0.0']);
});

const use = (call: string) => `app.use((req, res, next) => {\n  ${call}();\n  next();\n});\n`;

async function sinceEdit(before: Record<string, string>, after: Record<string, string>) {
  const repo = makeRepo();
  for (const [file, text] of Object.entries(before)) repo.write(file, text);
  const base = repo.commit(3);
  for (const file of Object.keys(before)) if (!(file in after)) fs.rmSync(path.join(repo.dir, file));
  for (const [file, text] of Object.entries(after)) repo.write(file, text);
  repo.commit(1);
  const result = await changesSince(repo.dir, [point(base)], 60_000, { config: CONFIG, measured: ['app'] });
  /** The id of the callback that calls `call`, as it is now. */
  const idOfCall = async (file: string, call: string) => {
    const line = after[file]!.split('\n').findIndex((l) => l.includes(`${call}();`)) + 1;
    const unit = (await unitsOf(repo, file)).find((u) => u.kind === 'callback' && u.startLine <= line && u.endLine >= line)!;
    return lib.functionIdFor(file, unit.signature);
  };
  return { functions: result.startPoints[0]!.functions, idOfCall };
}

const NOTHING = { added: [], modified: [], moved: [], deleted: [] };

test('a middleware put above others is the only one added', async () => {
  const { functions, idOfCall } = await sinceEdit({ 'src/app.js': use('one') + use('two') }, { 'src/app.js': use('zero') + use('one') + use('two') });
  assert.deepEqual(functions, { ...NOTHING, added: [await idOfCall('src/app.js', 'zero')] });
});

test('anonymous functions in another order are unchanged, and one moved to another file is moved', async () => {
  const swapped = await sinceEdit({ 'src/app.js': use('one') + use('two') }, { 'src/app.js': use('two') + use('one') });
  assert.deepEqual(swapped.functions, NOTHING);
  const moved = await sinceEdit(
    { 'src/app.js': use('one') + use('two') },
    { 'src/app.js': use('two'), 'src/other.js': use('one') },
  );
  assert.deepEqual(moved.functions, { ...NOTHING, moved: [await moved.idOfCall('src/other.js', 'one')] });
});

test('a changed anonymous function is the only one modified, also beside one that was removed', async () => {
  const changed = await sinceEdit(
    { 'src/app.js': use('one') + use('two') + use('three') },
    { 'src/app.js': use('one') + use('deux') + use('three') },
  );
  assert.deepEqual(changed.functions, { ...NOTHING, modified: [await changed.idOfCall('src/app.js', 'deux')] });
  const removed = await sinceEdit({ 'src/app.js': use('one') + use('two') }, { 'src/app.js': use('two') });
  assert.deepEqual(removed.functions, { ...NOTHING, deleted: [{ path: 'src/app.js', name: 'app.use()' }] });
});

test('a function whose body is not what was measured keeps its tests, and its covered lines are unknown', async () => {
  const repo = simpleRepo();
  const log = await writeLog(repo, [{ file: 'src/a.js', name: 'used' }, { file: 'src/a.js', name: 'unused' }], {
    't1-a_attempt_0': ['used', 'unused'],
  });
  repo.write('src/a.js', SOURCE.replace("return 'SECRET-BODY';", "return 'other';"));
  repo.commit(0);
  const result = await codeResults(log, repo.dir, CONFIG, [measured()]);
  const unused = byName(result.functions, 'unused');
  assert.equal(unused.coveredE2e, null);
  assert.ok(unused.executable > 0);
  assert.deepEqual(unused.tests, ['t1-a']);
  assert.ok(byName(result.functions, 'used').coveredE2e! > 0);
  assert.match(result.notes.join(' '), /1 function/);
});

test('no function has tests and 0 covered lines', async () => {
  const repo = simpleRepo();
  const log = await writeLog(
    repo,
    [{ file: 'src/a.js', name: 'used' }, { file: 'src/a.js', name: 'unused', covered: [] }],
    { 't1-a_attempt_0': ['used', 'unused'] },
  );
  const unused = byName((await codeResults(log, repo.dir, CONFIG, [measured()])).functions, 'unused');
  assert.equal(unused.coveredE2e, null);
  assert.deepEqual(unused.tests, ['t1-a']);
});
