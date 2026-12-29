import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildBundle, type Bundle, type BuildInput } from '../src/bundle/build.ts';
import { scrub } from '../src/bundle/scrub.ts';
import { counts, summary } from '../src/bundle/summary.ts';
import { selection } from '../src/run/selection.ts';
import { LIMITS, schemaErrors, serialize } from '../src/bundle/validate.ts';
import { ROOT, makeToy, runToy, tempDir, withServer } from './helpers.ts';

const SCHEMA = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema', 'bundle.v1.json'), 'utf8'));
const EMAIL = 'jane.doe@corp.example';
const TOKEN = 'sk-live-4f9a0c2e7b1d';
const LONG = 'Zx81kQ0pLm22nB7vRt5yUc93';
const APP = 'http://127.0.0.1:3000';
const ID = 'c7e1e0c9796922838f3d-a32a3674c72497b9fd55';
const SPEC = `openapi: 3.0.0
paths:
  /users:
    post:
      requestBody:
        content:
          application/json:
            schema: { type: object, properties: { role: { type: string, enum: [admin, user] } } }
      responses: { '200': { description: ok } }
`;

function repoWith(files: Record<string, string>): string {
  const dir = fs.realpathSync(tempDir('chimp-bundle'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  git('add', '-A');
  git('-c', 'user.name=Priyanka', '-c', `user.email=${EMAIL}`, 'commit', '-qm', `by ${EMAIL}`);
  git('tag', 'v1.0.0');
  return dir;
}

function input(more: Partial<BuildInput> = {}, files: Record<string, string> = { 'docs/openapi.yaml': SPEC }): BuildInput {
  const repo = repoWith({ 'tests/a.spec.js': '// a', ...files });
  const log = path.join(tempDir(), 'collector.jsonl');
  const json = (body: unknown) => ({ kind: 'JSON', jsonBody: JSON.stringify(body) });
  fs.writeFileSync(
    log,
    `${JSON.stringify({
      url: '/api/ingest_api_operation_interactions',
      body: {
        coverageChimpTestId: ID,
        interactions: [
          {
            endpoint: `/users?q=${EMAIL}`,
            origin: APP,
            httpMethod: 'POST',
            responseCode: 200,
            interactionType: 'REAL',
            requestPayload: json({ role: 'admin', [EMAIL]: TOKEN }),
            responsePayload: json({ token: LONG }),
          },
        ],
      },
    })}\n`,
  );
  const raw = (id: string, title: string, line: number, outcome: 'expected' | 'unexpected' = 'expected') => ({
    id,
    file: path.join(repo, 'tests', 'a.spec.js'),
    line,
    title,
    outcome,
    ran: true,
  });
  return {
    repo,
    collectorLog: log,
    tests: [raw('2', `signs in ${EMAIL} @smoke`, 10, 'unexpected'), raw(ID, `uses ${TOKEN} and ${LONG} in ${os.homedir()}/x`, 3)],
    collectors: [],
    apiCapture: { status: 'measured' },
    origins: [APP],
    blindSpots: [{ file: 'tests/a.spec.js', line: 12, kind: 'popup-or-second-tab' }],
    cliVersion: '0.1.0',
    createdAt: '2026-12-29T00:00:00.000Z',
    ...more,
  };
}

test('the bundle matches the schema, has the spec and the tests, and nothing planted', async () => {
  const { bundle } = await buildBundle(input());
  assert.deepEqual(schemaErrors(bundle, SCHEMA), []);
  const text = serialize(bundle);
  for (const secret of [EMAIL, TOKEN, LONG, os.homedir() + '/', 'Priyanka']) assert.ok(!text.includes(secret), secret);
  assert.equal(bundle.commit.tag, 'v1.0.0');
  assert.equal(bundle.api.hasSpec, true);
  assert.equal(bundle.api.calls[0]!.path, '/users');
  assert.deepEqual(bundle.api.calls[0]!.requestEnums, [{ pointer: '/role', value: 'admin' }]);
  const tagged = bundle.tests.find((t) => t.id === '2')!;
  assert.match(tagged.title, /signs in \(email\) @smoke/);
  assert.equal(tagged.status, 'failed');
  assert.equal(tagged.blindSpot, 'popup-or-second-tab');
  assert.equal(bundle.tests.find((t) => t.id === ID)!.blindSpot, undefined);
});

test('the same input gives the same bytes', async () => {
  const given = input();
  const first = serialize((await buildBundle(given)).bundle);
  const again = serialize((await buildBundle({ ...given, tests: [...given.tests].reverse() })).bundle);
  assert.equal(again, first);
});

test('API calls that were not captured are not_measured with the reason, and a bad spec gives its reason', async () => {
  const { bundle, notes } = await buildBundle(
    input({ apiCapture: { status: 'not_measured', reason: 'No capture.' } }, { 'openapi.json': 'not a spec' }),
  );
  assert.deepEqual([bundle.api.status, bundle.api.reason, bundle.api.calls, bundle.api.hasSpec], ['not_measured', 'No capture.', [], false]);
  assert.ok(notes.some((n) => /openapi\.json was not used/.test(n)), notes.join());
  assert.deepEqual(schemaErrors(bundle, SCHEMA), []);
});

test('a spec named in coverage.json is found', async () => {
  const config = { schemaVersion: 1, components: [{ name: 'server', sourceRoots: ['tests'], openapi: 'backend/api.yaml' }] };
  const { bundle } = await buildBundle(input({}, { '.testchimp/coverage.json': JSON.stringify(config), 'backend/api.yaml': SPEC }));
  assert.deepEqual(bundle.api.currentSpec.map((s) => s.service), ['server']);
});

test('every limit is named', async () => {
  const { bundle } = await buildBundle(input());
  const fn = { id: 'f', component: 'c', path: 'p', name: 'n', signature: 's', startLine: 1, endLine: 1, executable: 1, coveredE2e: 0, unit: null, tests: [] };
  const many = (more: Partial<Bundle>): Bundle => ({ ...bundle, ...more });
  assert.throws(() => serialize(many({ code: { functions: Array(50_001).fill(fn) } })), /50,000 functions/);
  const calls = Array.from({ length: 5001 }, (_, i) => ({ ...bundle.api.calls[0]!, path: `/p${i}` }));
  assert.throws(() => serialize(many({ api: { ...bundle.api, calls } })), /5,000 API operations/);
  const specs = Array.from({ length: 31 }, (_, i) => ({ id: `${i}`, doc: bundle.api.specs[0]!.doc }));
  assert.throws(() => serialize(many({ api: { ...bundle.api, specs } })), /30 spec versions/);
  assert.throws(() => serialize(many({ projectName: 'x'.repeat(501) })), /500 characters/);
  assert.throws(() => serialize(bundle, { ...LIMITS, plainBytes: 100 }), /over a limit.*MB/);
  assert.throws(() => serialize(bundle, { ...LIMITS, gzippedBytes: 10 }), /gzipped/);
  let deep: any = {};
  for (let i = 0; i < 200_000; i++) deep = { oneOf: [deep] };
  assert.throws(() => serialize(many({ api: { ...bundle.api, specs: [{ id: 'a', doc: deep }] } })), /too wide or too deeply nested/);
});

test('names keep what is plain and lose what is not', () => {
  assert.equal(scrub('shows the cart @smoke'), 'shows the cart @smoke');
  assert.equal(scrub('tests/e2e/checkout-v2.spec.ts'), 'tests/e2e/checkout-v2.spec.ts');
  assert.equal(scrub('/home/jane/repo/a.ts', '/home/jane'), '~/repo/a.ts');
  assert.equal(scrub('calls +61 412 345 678 now'), 'calls (number) now');
  assert.ok(!scrub(`fixtures/${EMAIL}/a.ts`).includes('jane'));
});

test('a run writes the bundle, prints a summary, and leaves no raw data or planted secret', async () => {
  const toy = await makeToy('toy-cjs');
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'planted.spec.js'),
    `const { test } = require('@playwright/test');
     test('signs in ${EMAIL}', async ({ page, request }) => {
       await page.goto('/?key=${TOKEN}');
       await page.click('#b');
       await request.post('/api/hello?token=${LONG}', { data: { email: '${EMAIL}', password: '${TOKEN}' } });
     });`,
  );
  delete toy.env.COVERAGE_CHIMP_KEEP_RAW;
  const result = await withServer(toy, () => runToy(toy));
  assert.equal(result.code, 0, result.stderr);
  const file = path.join(toy.runDir, 'bundle.json');
  assert.ok(result.stdout.includes(file), result.stdout);
  for (const line of [/Tests: \d+/, /Functions: \d+/, /API operations: \d+/, /Not included: source code/, /coverage-chimp upload/]) {
    assert.match(result.stdout, line);
  }
  const bundle = JSON.parse(fs.readFileSync(file, 'utf8')) as Bundle;
  assert.deepEqual(schemaErrors(bundle, SCHEMA), []);
  assert.ok(bundle.tests.some((t) => t.status === 'failed'));
  assert.ok(bundle.code.functions.some((f) => f.tests.length));
  assert.ok(bundle.api.calls.some((c) => c.tests.length));
  for (const name of fs.readdirSync(toy.runDir, { recursive: true, encoding: 'utf8' })) {
    const at = path.join(toy.runDir, name);
    if (!fs.statSync(at).isFile()) continue;
    const text = fs.readFileSync(at, 'utf8');
    for (const secret of [EMAIL, TOKEN, LONG]) assert.ok(!text.includes(secret), `${secret} is in ${name}`);
  }
  assert.ok(!fs.existsSync(path.join(toy.runDir, 'collector.jsonl')));
  assert.ok(!fs.existsSync(path.join(toy.runDir, 'tests.json')));
  assert.ok(!fs.existsSync(path.join(toy.runDir, 'preload.log')));
});

test('run folders older than a day are deleted, those with a delete token are kept', async () => {
  const { removeOldRuns } = await import('../src/run/runDir.ts');
  const runs = tempDir('chimp-runs');
  const make = (name: string, ageDays: number, files: string[]) => {
    const dir = path.join(runs, name);
    fs.mkdirSync(dir);
    for (const file of files) fs.writeFileSync(path.join(dir, file), '');
    const then = new Date(Date.now() - ageDays * 86_400_000);
    fs.utimesSync(dir, then, then);
  };
  make('old', 2, ['.coverage-chimp-run']);
  make('new', 0, ['.coverage-chimp-run']);
  make('uploaded', 2, ['.coverage-chimp-run', 'upload.json']);
  make('expired', 40, ['.coverage-chimp-run', 'upload.json']);
  make('not-ours', 2, []);
  removeOldRuns(runs);
  assert.deepEqual(fs.readdirSync(runs).sort(), ['new', 'not-ours', 'uploaded']);
});

test('no single source gets a home path, email or token into the file', async () => {
  const { bundle } = await buildBundle(input());
  const home = os.homedir();
  const planted = `handlers.'${home}/secret-dir/keys'`;
  const fn = { id: 'a'.repeat(32), component: 'c', path: 'p', name: planted, signature: `${planted}(x: ${EMAIL}, ${LONG})`, startLine: 1, endLine: 1, executable: 1, coveredE2e: 0, unit: null, tests: [ID] };
  const spec = bundle.api.specs[0]!;
  const text = serialize({
    ...bundle,
    components: [{ name: 'c', language: 'javascript', status: 'measured', notes: [`at ${home}/x ${EMAIL}`] }],
    code: { functions: [fn, { ...fn, name: 'signUp(email: string, password: string)', signature: 'handleOAuth2CallbackForUser()' }] },
    api: { ...bundle.api, specs: [{ id: spec.id, doc: { ...spec.doc, paths: { [`/x/${EMAIL}`]: {} } } }] },
    startPoints: bundle.startPoints.map((p) => ({ ...p, label: `${home}/t`, functions: { ...p.functions, deleted: [{ path: 'p', name: planted }] } })),
  });
  for (const secret of [EMAIL, LONG, `${home}/`]) assert.ok(!text.includes(secret), secret);
  const out = JSON.parse(text) as Bundle;
  assert.equal(out.code.functions[0]!.name, "handlers.'~/secret-dir/keys'");
  // Ids stay, and so do names that are only long.
  assert.equal(out.code.functions[0]!.id, 'a'.repeat(32));
  assert.deepEqual(out.code.functions[0]!.tests, [ID]);
  assert.equal(out.code.functions[1]!.name, 'signUp(email: string, password: string)');
  assert.equal(out.code.functions[1]!.signature, 'handleOAuth2CallbackForUser()');
  assert.equal(out.commit.sha, bundle.commit.sha);
});

test('a count of something not measured is null, with its status and reason', async () => {
  const built = await buildBundle(input({ apiCapture: { status: 'not_measured', reason: 'No capture.' } }));
  const bundle = { ...built.bundle, components: [{ name: 'web', language: 'javascript', status: 'not_measured' as const, reason: 'No maps.' }] };
  const n = counts({ ...built, bundle });
  assert.deepEqual(n.functions, { status: 'not_measured', reason: 'web: No maps.', count: null, run: null });
  assert.deepEqual(n.apiOperations, { status: 'not_measured', reason: 'No capture.', count: null });
  const none = counts({ ...built, bundle: { ...bundle, components: [] } }).functions;
  assert.deepEqual([none.status, none.count], ['not_measured', null]);
  assert.match(none.reason!, /coverage\.json/);
  const text = summary({ ...built, bundle }, 'f', 'd');
  assert.match(text, /Functions: none measured/);
  assert.doesNotMatch(text, /(Functions|API operations): 0/);
});

test('which Playwright arguments select a part of the suite', () => {
  for (const args of [
    ['--grep', 'x'], ['--grep=x'], ['-g', 'x'], ['--grep-invert', 'x'], ['tests/a.spec.js'], ['e2e'], ['--project', 'chromium'],
    ['--project=a'], ['--shard=1/2'], ['--last-failed'], ['--only-changed'], ['--only-changed', 'main'], ['--headed', 'a.spec.js'],
  ]) {
    assert.equal(selection(args).subset, true, args.join(' '));
  }
  for (const args of [[], ['--workers', '2'], ['-j', '1', '--retries=2', '--headed'], ['-c', 'x.config.js', '--reporter', 'list']]) {
    assert.equal(selection(args).subset, false, args.join(' '));
  }
  assert.deepEqual(selection(['-c', 'x.js', '--grep', 'a']).configArgs, ['-c', 'x.js']);
});

test('a run of a part of the suite is partial, with the count of the whole suite', async () => {
  const toy = await makeToy('toy-cjs');
  const result = await withServer(toy, () => runToy(toy, ['--', '--grep', 'click']));
  assert.equal(result.code, 0, result.stderr);
  const bundle = JSON.parse(fs.readFileSync(path.join(toy.runDir, 'bundle.json'), 'utf8')) as Bundle;
  assert.deepEqual(bundle.partial, { reason: 'Only the tests selected by the Playwright arguments ran.', testsRun: 1, testsTotal: 3 });
  assert.match(result.stdout, /Partial run: 1 of 3 tests ran/);
});

/** Settings of a user that change what git prints, with a signed commit at HEAD. */
function signedRepoInput(): BuildInput {
  const given = input();
  // Stands for gpg: it signs, and says what it thinks of a signature.
  const gpg = path.join(tempDir('chimp-gpg'), 'gpg');
  fs.writeFileSync(
    gpg,
    `#!/bin/sh
case "$*" in
  *--verify*) cat >/dev/null; echo '[GNUPG:] GOODSIG 0 toy'; echo 'gpg: Good signature' >&2 ;;
  *) cat >/dev/null; printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n'; echo '[GNUPG:] SIG_CREATED ' >&2 ;;
esac
`,
    { mode: 0o755 },
  );
  const git = (...args: string[]) => execFileSync('git', args, { cwd: given.repo, encoding: 'utf8' });
  for (const [name, value] of [
    ['user.name', 'Priyanka'], ['user.email', EMAIL], ['gpg.format', 'openpgp'], ['gpg.program', gpg], ['log.showSignature', 'true'],
    ['color.ui', 'always'], ['core.pager', 'false'],
  ]) git('config', name!, value!);
  git('commit', '-q', '-S', '--allow-empty', '-m', 'signed one');
  git('commit', '-q', '-S', '--allow-empty', '-m', 'signed two');
  assert.match(git('show', '-s', '--format=%ct', 'HEAD'), /signature/);
  return given;
}

test('a user\'s git settings, such as showing signatures, do not change what is read', async () => {
  const { bundle, notes } = await buildBundle(signedRepoInput());
  assert.match(bundle.commit.date, /^\d{4}-/);
  assert.ok(bundle.startPoints.length > 0, notes.join(' '));
  assert.ok(!notes.some((n) => /could not be read|failed/.test(n)), notes.join(' '));
});

/** A git that does `broken` for `git show`, in front of the real one. */
async function withBrokenShow(broken: string, body: () => Promise<unknown>): Promise<void> {
  const dir = tempDir('chimp-git');
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = show ] && { ${broken}; }; done\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${dir}:${before}`;
  try {
    await body();
  } finally {
    process.env.PATH = before;
  }
}

test('a git command that fails or prints something else is named, and gives no other reason', async () => {
  const given = input();
  for (const broken of ['exit 128', 'echo surprise; exit 0']) {
    await withBrokenShow(broken, () =>
      assert.rejects(buildBundle(given), (error: Error) => {
        assert.match(error.message, /`git show -s --format=%ct [0-9a-f]+` failed/);
        assert.doesNotMatch(error.message, /too wide|no git commit/);
        return true;
      }),
    );
  }
});

test('hosts of left-out calls are shown on the terminal and are nowhere in the bundle', async () => {
  const hosts = ['billing.internal.corp', 'db-7.prod.lan', 'api.stripe.com'];
  const given = input();
  fs.writeFileSync(
    given.collectorLog,
    `${JSON.stringify({
      url: '/api/ingest_api_operation_interactions',
      body: {
        interactions: hosts.map((host) => ({ endpoint: '/users', origin: `https://${host}:8443`, httpMethod: 'GET', responseCode: 200 })),
      },
    })}\n`,
  );
  const built = await buildBundle(given);
  assert.equal(built.bundle.api.status, 'not_measured');
  const file = serialize(built.bundle);
  const shown = summary(built, '/tmp/bundle.json', '/tmp/run');
  for (const host of hosts) {
    assert.ok(!file.includes(host), host);
    assert.ok(shown.includes(`https://${host}:8443`), shown);
  }
});
