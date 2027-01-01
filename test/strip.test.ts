import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { SpecDoc } from '../src/api/spec.ts';
import { apiResult, apiUploads, appOrigins, stripCalls, stripCallsCounted, type Upload } from '../src/api/strip.ts';
import { looksSensitive, templatePath } from '../src/api/paths.ts';
import { CLI, ROOT, bodies, chimp, makeToy, readLog, start, runToy, tempDir, withServer, type Version } from './helpers.ts';

const PLANTED = {
  email: 'jane.doe@corp.example',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dBjftJeZ4CVPmB92K27uhbUJU1p1r',
  card: '4111111111111111',
  uuid: '3f2b8c1e-9a4d-4e6f-b7a2-1c5d8e9f0a3b',
  name: 'Priyanka',
  slug: 'priyanka-raman',
  token: 'sk-live-4f9a0c2e7b1d',
  hex: '9f86d081884c7d659a2feaa0c55ad015',
  host: 'secret-host',
};
const SECRETS = Object.values(PLANTED);
const APP = 'http://127.0.0.1:3000';
const TEST_A = 'c7e1e0c9796922838f3d-a32a3674c72497b9fd55';
const TEST_B = 'aaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbbbbbb';

/** Searches the whole output, in any case and also URL-encoded. */
function assertNone(output: unknown, secrets = SECRETS): void {
  const text = JSON.stringify(output);
  for (const secret of secrets) {
    for (const form of [secret, encodeURIComponent(secret)]) {
      assert.ok(!text.toLowerCase().includes(form.toLowerCase()), `${secret} is in ${text}`);
    }
  }
}

const json = (body: unknown) => ({ kind: 'JSON', contentType: 'application/json', jsonBody: JSON.stringify(body) });
const form = (formFields: object) => ({ kind: 'FORM_URLENCODED', contentType: 'application/x-www-form-urlencoded', formFields });
const call = (endpoint: string, more: object = {}) => ({
  endpoint,
  origin: APP,
  httpMethod: 'POST',
  responseCode: 200,
  interactionType: 'REAL',
  ...more,
});
const upload = (interactions: object[], test = TEST_A): Upload => ({
  interactions,
  coverageChimpTestId: test,
  // What the reporter sends with every upload: none of it may come through.
  ...({ testLocator: { folderPath: [PLANTED.name], fileName: PLANTED.email, testName: `login ${PLANTED.name}` }, branchName: PLANTED.slug } as object),
});

/** Every planted secret everywhere a value or a name can be. */
function nasty() {
  const everywhere = () => ({
    ...Object.fromEntries(Object.entries(PLANTED).map(([kind, secret]) => [kind, secret])),
    ...Object.fromEntries(SECRETS.map((secret) => [secret, secret])),
    nested: { deeper: [{ [PLANTED.email]: PLANTED.jwt, value: PLANTED.name }, [PLANTED.card]] },
    list: SECRETS,
    number: Number(PLANTED.card),
  });
  const query = Object.fromEntries(SECRETS.flatMap((s) => [[s, 'x'], [`q_${s.length}`, s]]));
  return [
    call(`/users/${PLANTED.slug}/${PLANTED.uuid}/${PLANTED.email}/${PLANTED.card}`, { requestPayload: json(everywhere()), responsePayload: json(everywhere()), queryParams: query }),
    call(`/api/${encodeURIComponent(PLANTED.email)}/${PLANTED.name}/${PLANTED.jwt}/${PLANTED.token}/${PLANTED.hex}`, { requestPayload: form(everywhere()), responsePayload: json([everywhere()]) }),
    call('/users', { requestPayload: { kind: 'XML', xmlBody: `<a>${SECRETS.join(' ')}</a>` }, responsePayload: json(SECRETS.join(' ')), queryParams: query }),
    call('/users', { requestPayload: { kind: 'JSON', jsonBody: `{"cut off": "${PLANTED.email}` }, responsePayload: { kind: 'OMITTED', contentType: PLANTED.name } }),
    call('/users', { requestPayload: { kind: 'UNKNOWN', textBody: SECRETS.join(' ') }, httpMethod: PLANTED.name }),
    call('/users', { responseCode: PLANTED.card }),
    call(`/users?q=${PLANTED.email}#${PLANTED.jwt}`),
    call(`/users;jsessionid=${PLANTED.hex}`, { interactionType: PLANTED.name, environment: PLANTED.name, testId: PLANTED.email }),
    call('/users', { origin: `http://${PLANTED.host}.example` }),
    call(`http://${PLANTED.name}:${PLANTED.token}@127.0.0.1:3000/users/me`, { origin: undefined }),
  ];
}

test('with no spec, nothing of a body or a query is kept, and odd parts of a path become {id}', () => {
  const calls = stripCalls([upload(nasty()), upload(nasty(), PLANTED.name)], null, [APP]);
  assertNone(calls);
  for (const c of calls) {
    assert.deepEqual(
      [c.requestFields, c.requestEnums, c.queryParams, c.responseFields, c.responseEnums],
      [[], [], [], [], []],
    );
  }
  assert.deepEqual([...new Set(calls.map((c) => c.path))], ['/api/{id}/{id}/{id}/{id}/{id}', '/users', '/users/me', '/users/{id}/{id}/{id}/{id}', '/{id}']);
});

test('path parts with no spec', () => {
  for (const [from, to] of [
    ['/api/v1/users/42', '/api/v1/users/{id}'],
    ['/api/orders/3f2b8c1e-9a4d-4e6f-b7a2-1c5d8e9f0a3b/items', '/api/orders/{id}/items'],
    ['/files/9f86d081884c7d659a2feaa0c55ad015', '/files/{id}'],
    ['/reset-password/AbCdEf123456', '/reset-password/{id}'],
    ['/u/alice', '/{id}/{id}'],
    ['/users/john.smith', '/users/{id}'],
    ['/users/john%20smith', '/users/{id}'],
    ['/teams/acme-corp/members/', '/teams/{id}/members'],
    ['/userProfiles/search_results/data.json', '/userProfiles/search_results/data.json'],
    ['/categories/statuses/', '/categories/statuses'],
    ['/', '/'],
  ]) {
    assert.equal(templatePath(from!), to, from);
  }
});

const object = (properties: object, more: object = {}) => ({ type: 'object', properties, ...more });
const content = (schema: object) => ({ content: { 'application/json': { schema } } });
const string = { type: 'string' };
const choice = (...values: any[]) => ({ enum: values });

const SPEC = {
  openapi: '3.0.0',
  paths: {
    '/users/{id}': {
      post: {
        parameters: [
          { name: 'view', in: 'query', schema: string },
          { name: 'tags', in: 'query', schema: { type: 'array', items: string } },
          { name: 'X-Trace', in: 'header', schema: string },
          { name: 'id', in: 'path', schema: string },
        ],
        requestBody: content({ $ref: '#/components/schemas/User' }),
        responses: {
          '200': content({ type: 'array', items: { $ref: '#/components/schemas/User' } }),
          '4XX': content(object({ code: choice('TAKEN') })),
          default: content(object({ oops: string })),
        },
      },
    },
    '/users/me': { get: { responses: { '200': content(object({ name: string })) } } },
    '/users': { post: { requestBody: { content: { 'application/x-www-form-urlencoded': { schema: object({ plan: choice('free', 'pro'), size: choice(1, 2), agree: choice(true), name: string, colors: { type: 'array', items: choice('red') } }) } } }, responses: {} } },
    '/report.csv': { get: { responses: {} } },
  },
  components: {
    schemas: {
      User: {
        allOf: [
          { $ref: '#/components/schemas/Named' },
          object({
            role: choice('admin', 'member'),
            backup: choice('member'),
            secret: choice('***', 'none'),
            level: choice(1, 2),
            friends: { type: 'array', items: { $ref: '#/components/schemas/User' } },
            tags: { type: 'array', items: choice('red') },
            labels: { type: 'object', additionalProperties: choice('red') },
            'a/b~c': string,
          }),
        ],
      },
      Named: { oneOf: [object({ name: string, kind: choice('person') }), object({ kind: choice('bot') })] },
      Loop: { allOf: [{ $ref: '#/components/schemas/Loop' }] },
    },
  },
} as unknown as SpecDoc;

test('a value is kept only when it is an enum of that very field, and names only when the spec has them', () => {
  const user = {
    name: PLANTED.name,
    kind: 'person',
    role: 'admin',
    // An enum of another field, the wrong case and the wrong type.
    backup: 'admin',
    level: '1',
    secret: '***',
    friends: [{ role: 'member', name: PLANTED.email, friends: [{ role: PLANTED.card }] }],
    tags: ['red', PLANTED.name],
    labels: { [PLANTED.email]: 'red' },
    'a/b~c': PLANTED.jwt,
    constructor: PLANTED.name,
    toString: PLANTED.name,
    [PLANTED.email]: 'admin',
  };
  const [c] = stripCalls(
    [upload([call(`/users/${PLANTED.slug}`, { requestPayload: json(user), responsePayload: json([user, user]), queryParams: { view: PLANTED.name, 'tags[]': PLANTED.email, 'X-Trace': 'x', id: '1', [PLANTED.token]: '1' } })])],
    SPEC,
    [APP],
  );
  assertNone(c);
  assert.equal(c!.path, '/users/{id}');
  const fields = ['/a~1b~0c', '/backup', '/friends', '/friends/*/friends', '/friends/*/friends/*/role', '/friends/*/name', '/friends/*/role', '/kind', '/labels', '/level', '/name', '/role', '/secret', '/tags'].sort();
  assert.deepEqual(c!.requestFields, fields);
  assert.deepEqual(c!.requestEnums, [
    { pointer: '/friends/*/role', value: 'member' },
    { pointer: '/kind', value: 'person' },
    { pointer: '/role', value: 'admin' },
    { pointer: '/tags/*', value: 'red' },
  ]);
  assert.deepEqual(c!.responseFields, fields.map((f) => `/*${f}`));
  assert.deepEqual(c!.responseEnums, c!.requestEnums.map((e) => ({ ...e, pointer: `/*${e.pointer}` })));
  assert.deepEqual(c!.queryParams, ['tags', 'view']);
});

test('the response of a status is the one declared for it, its range or the default', () => {
  const body = json({ code: 'TAKEN', oops: PLANTED.name });
  const calls = stripCalls([upload([409, 500].map((responseCode) => call('/users/1', { responseCode, responsePayload: body })))], SPEC, [APP]);
  assert.deepEqual(calls.map((c) => [c.status, c.responseFields, c.responseEnums]), [
    [409, ['/code'], [{ pointer: '/code', value: 'TAKEN' }]],
    [500, ['/oops'], []],
  ]);
});

test('form fields and their enums, which arrive as text', () => {
  const [c] = stripCalls(
    [upload([call('/users', { requestPayload: form({ colors: 'red', plan: 'pro', size: '2', agree: 'true', name: PLANTED.name, [PLANTED.email]: 'pro' }) })])],
    SPEC,
    [APP],
  );
  assertNone(c);
  assert.deepEqual(c!.requestFields, ['/agree', '/colors', '/name', '/plan', '/size']);
  assert.deepEqual(c!.requestEnums, [
    { pointer: '/agree', value: true },
    { pointer: '/colors/*', value: 'red' },
    { pointer: '/plan', value: 'pro' },
    { pointer: '/size', value: 2 },
  ]);
});

test('with a spec, every planted secret is still gone, and a path the spec does not have keeps only its words', () => {
  const calls = stripCalls([upload(nasty())], SPEC, [APP]);
  assertNone(calls);
  assert.deepEqual([...new Set(calls.map((c) => c.path))], ['/users', '/users/{id}', '/users/{value}/{value}/{value}/{value}', '/{value}', '/{value}/{value}/{value}/{value}/{value}/{value}']);
  // A literal path wins over `{id}`. A method it does not have, as the POST above, is matched by `{id}`.
  const [me] = stripCalls([upload([call('/users/me', { httpMethod: 'GET', responsePayload: json({ name: PLANTED.name }) })])], SPEC, [APP]);
  assert.deepEqual([me!.path, me!.responseFields], ['/users/me', ['/name']]);
});

test('calls of one kind are put together, with the mocked flag and the tests that made them, sorted', () => {
  const uploads = [
    upload([call('/users/2'), call('/users/1', { interactionType: 'MOCKED' })], TEST_A),
    upload([call('/users/3')], TEST_B),
    upload([call('/users/4'), call('/users/4', { httpMethod: 'get' })], 'not an id'),
  ];
  const calls = stripCalls(uploads, null, [APP]);
  assert.deepEqual(calls.map((c) => [c.method, c.path, c.status, c.mocked, c.count, c.tests]), [
    ['GET', '/users/{id}', 200, false, 1, []],
    ['POST', '/users/{id}', 200, false, 3, [TEST_B, TEST_A]],
    ['POST', '/users/{id}', 200, true, 1, [TEST_A]],
  ]);
  assert.equal(JSON.stringify(stripCalls([...uploads].reverse(), null, [APP])), JSON.stringify(calls));
});

test("other origins and static files are dropped and counted", () => {
  const get = (endpoint: string, more: object = {}) => call(endpoint, { httpMethod: 'GET', ...more });
  const of = (type: string) => ({ responsePayload: { kind: 'OMITTED', contentType: type } });
  const { calls, dropped } = stripCallsCounted(
    [
      upload([
        get('/api/users'),
        get('/api/users', { origin: 'http://localhost:3000' }),
        get('/api/users', { origin: 'http://[::1]:3000' }),
        get('/api/users', { origin: 'http://127.0.0.1:3001' }),
        get('/api/users', { origin: 'https://127.0.0.1:3000' }),
        get('/api/users', { origin: 'https://api.stripe.com' }),
        get('/api/users', { origin: 'http://app.localhost:3000' }),
        get('/api/users', { origin: undefined }),
        get('/api/users', { origin: 'null' }),
        get('/main.js'),
        get('/assets/logo.SVG'),
        get('/_next/static/chunks/a'),
        get('/@fs/home/priyanka/app/x'),
        get('/node_modules/.vite/deps/x'),
        get('/', of('text/html; charset=utf-8')),
        get('/logo', of('image/png')),
        call('/api/login', of('text/html')),
        get('/report.csv'),
        { nonsense: true },
      ]),
      { interactions: 'no' as any },
    ],
    SPEC,
    [APP, `http://${PLANTED.host}:9`, 'nonsense'],
  );
  assert.deepEqual(dropped, { otherOrigin: 4, unknownOrigin: 2, staticFile: 7, unreadable: 1 });
  assert.deepEqual(calls.map((c) => [c.method, c.path, c.count]), [['GET', '/report.csv', 1], ['GET', '/{value}/users', 3], ['POST', '/{value}/{value}', 1]]);
});

test("the app's origins are those check found", () => {
  const checked = {
    baseUrls: [{ url: 'http://localhost:3000' }, { url: 'https://staging.example.com' }],
    webServers: [{ url: 'http://127.0.0.1:8000' }, { url: null }],
  };
  assert.deepEqual(appOrigins(checked), ['http://localhost:3000', 'https://staging.example.com', 'http://127.0.0.1:8000']);
});

test('uploads are read from the raw log, a line at a time', () => {
  const file = path.join(tempDir(), 'collector.jsonl');
  const big = 'x'.repeat(3_000_000);
  const line = (url: string, body: unknown) => `${JSON.stringify({ method: 'POST', url, body })}\n`;
  fs.writeFileSync(
    file,
    line('/api/coverage/batch_open', {}) +
      line('/api/ingest_api_operation_interactions', { interactions: [{ endpoint: '/é' }], big }) +
      'not json\n' +
      line('/api/ingest_api_operation_interactions?x=1', { interactions: [] }),
  );
  assert.deepEqual([...apiUploads(file)].map((u) => u.interactions), [[{ endpoint: '/é' }], []]);
});

for (const [fixture, version] of [['toy-cjs', 'latest'], ['toy-esm', 'latest'], ['toy-cjs', 'v140']] as [string, Version][]) {
  test(`a real run says where each call went and which test made it (${fixture}, Playwright ${version})`, async () => {
    const toy = await makeToy(fixture, version);
    await withServer(toy, async () => {
      const checked = JSON.parse((await chimp(['check', '--tests', toy.dir, '--json'], toy.env)).stdout);
      const result = await runToy(toy);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      const log = path.join(toy.runDir, 'collector.jsonl');
      const { calls, dropped } = stripCallsCounted(apiUploads(log), null, appOrigins(checked));
      assert.deepEqual(dropped, { otherOrigin: 0, unknownOrigin: 0, staticFile: 0, unreadable: 0 });
      // Once from the page and once from the `request` fixture.
      assert.deepEqual(calls.map((c) => [c.method, c.path, c.status, c.count, c.tests.length]), [['GET', '/api/hello', 200, 2, 2]]);
      // The same ids as the code evidence has. That lists only the test with browser code.
      const refs = bodies(readLog(toy.runDir), '/ingest_code_test_evidence').flatMap((b) => b.tests.map((t: any) => t.testExecutionRef));
      assert.ok(refs.length);
      for (const ref of refs) assert.ok(calls[0]!.tests.includes(ref.replace(/_attempt_\d+$/, '')), `${ref} not in ${calls[0]!.tests}`);
    });
  });
}

test('a schema that contains itself ends, also for the text of a form', { timeout: 20_000 }, () => {
  const spec = {
    openapi: '3.0.0',
    paths: { '/a': { post: { requestBody: content(object({ tree: { $ref: '#/components/schemas/Tree' } })) } } },
    components: { schemas: { Tree: { type: 'array', items: { $ref: '#/components/schemas/Tree' } } } },
  } as unknown as SpecDoc;
  const [c] = stripCalls([upload([call('/a', { requestPayload: form({ tree: PLANTED.name }) })])], spec, [APP]);
  assert.deepEqual([c!.requestFields, c!.requestEnums], [['/tree'], []]);
});

test('many calls against a large spec take seconds, not minutes', () => {
  const paths = Object.fromEntries(
    Array.from({ length: 2000 }, (_, i) => [`/things${i}/{id}/parts/{part}`, { post: { requestBody: content(object({ a: choice('b') })) } }]),
  );
  const calls = Array.from({ length: 40_000 }, (_, i) => call(`/things${i % 2000}/${i}/parts/${i}`, { requestPayload: json({ a: 'b' }) }));
  const started = Date.now();
  const found = stripCalls([upload(calls)], { openapi: '3.0.0', paths } as unknown as SpecDoc, [APP]);
  assert.equal(found.length, 2000);
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
});

/** Every file under a folder with a hash of what is in it. Links are not followed. */
function hashes(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .sort()
    .map((file) => `${path.relative(dir, file)} ${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`);
}

test('the fixture is changed only in memory: a run leaves every installed package file as it was', async () => {
  const toy = await makeToy('toy-cjs');
  const folders = [path.join(ROOT, 'node_modules', '@testchimp'), path.join(toy.dir, 'node_modules', '@testchimp'), path.join(toy.dir, 'node_modules', 'playwright')];
  const before = folders.map(hashes);
  assert.ok(before[0]!.some((line) => line.startsWith('playwright/dist/api-coverage/capture.js ')));
  await withServer(toy, async () => {
    const result = await runToy(toy);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.ok(readLog(toy.runDir).some((p) => p.body?.interactions?.[0]?.origin), 'the rewrite was in effect');
  });
  assert.deepEqual(folders.map(hashes), before);
});

test('a webServer with only a port is the app under every name of this machine', () => {
  const checked = { baseUrls: [], webServers: [{ url: null, port: 8000 }, { url: 'http://127.0.0.1:9000', port: 9000 }, { url: null, port: null }] };
  assert.deepEqual(appOrigins(checked), ['http://localhost:8000', 'http://127.0.0.1:8000', 'http://[::1]:8000', 'http://127.0.0.1:9000']);
});

test('check gives the ports and the local base URLs of the test code, which are then the app', async () => {
  const toy = await makeToy('toy-webserver');
  fs.writeFileSync(
    path.join(toy.dir, 'playwright.config.js'),
    "module.exports = { testDir: 'tests', webServer: { command: 'node server/index.cjs', port: Number(process.env.APP_PORT), reuseExistingServer: false } };",
  );
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'own.spec.js'),
    `const { test } = require('@playwright/test');
     test.use({ baseURL: 'http://127.0.0.1:4444/app' });
     test('x', async ({ browser, playwright }) => {
       await browser.newContext({ baseURL: 'http://localhost:4445' });
       await playwright.request.newContext({ baseURL: 'http://[::1]:4446' });
       await playwright.request.newContext({ baseURL: 'https://other.example.com' });
     });`,
  );
  const checked = JSON.parse((await chimp(['check', '--tests', toy.dir, '--json'], toy.env)).stdout);
  const port = toy.env.APP_PORT;
  assert.deepEqual(appOrigins(checked).sort(), [
    'http://127.0.0.1:4444',
    `http://127.0.0.1:${port}`,
    `http://[::1]:${port}`,
    'http://[::1]:4446',
    'http://localhost:4445',
    `http://localhost:${port}`,
  ].sort());
  assert.equal(checked.remoteBaseUrl, false, JSON.stringify(checked.baseUrls));
});

/** A copy of the built CLI with a copy of TestChimp's fixture of its own, which `change` may edit. */
function cliWithFixture(change: (fixture: string) => void): string {
  const dir = tempDir('chimp-cli');
  fs.cpSync(path.join(ROOT, 'dist'), path.join(dir, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  const link = (folder: string, but: string) => {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
    for (const name of fs.readdirSync(path.join(ROOT, folder))) {
      if (name !== but) fs.symlinkSync(path.join(ROOT, folder, name), path.join(dir, folder, name));
    }
  };
  link('node_modules', '@testchimp');
  link('node_modules/@testchimp', 'playwright');
  const fixture = path.join(dir, 'node_modules', '@testchimp', 'playwright');
  fs.cpSync(path.join(ROOT, 'node_modules', '@testchimp', 'playwright'), fixture, { recursive: true });
  change(fixture);
  return path.join(dir, 'dist', 'cli.js');
}

function replaceIn(file: string, from: string, to: string): void {
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(from), `${from} in ${file}`);
  fs.writeFileSync(file, text.replace(from, to));
}

const UNSUPPORTED = /this @testchimp\/playwright version.*is not supported for API calls yet/i;
const FIXTURE_CHANGES: [string, (fixture: string) => void, RegExp | null][] = [
  ['as installed', () => {}, null],
  ['the line of page calls changed', (f) => replaceIn(path.join(f, 'dist/api-coverage/capture.js'), '...maskedTarget(url),', '...maskedTarget( url ),'), UNSUPPORTED],
  ['the line of request calls changed', (f) => replaceIn(path.join(f, 'dist/api-coverage/request-capture.js'), '...(0, capture_1.maskedTarget)(url),', 'endpoint: url,'), UNSUPPORTED],
  ['a version we do not know', (f) => replaceIn(path.join(f, 'package.json'), '"version": "1.4.1"', '"version": "1.2.9"'), UNSUPPORTED],
];

for (const [what, change, reason] of FIXTURE_CHANGES) {
  test(`API calls are ${reason ? 'not measured, with the reason' : 'measured'}: ${what}`, async () => {
    const cli = cliWithFixture(change);
    const toy = await makeToy('toy-cjs');
    await withServer(toy, async () => {
      const run = await start([cli, 'run', '--tests', toy.dir, '--run-dir', toy.runDir, '--json'], { env: toy.env }).done;
      assert.equal(run.code, 0, run.stderr);
      const { apiCapture } = JSON.parse(run.stdout);
      const uploads = [...apiUploads(path.join(toy.runDir, 'collector.jsonl'))];
      const result = apiResult(apiCapture, uploads, null, [`http://127.0.0.1:${toy.env.APP_PORT}`]);
      if (!reason) {
        assert.deepEqual(apiCapture, { status: 'measured' });
        assert.equal(result.status === 'measured' && result.calls.length, 1, JSON.stringify(result));
        return;
      }
      assert.equal(apiCapture.status, 'not_measured');
      assert.match(apiCapture.reason, reason);
      assert.match(run.stderr, /API calls were not measured\. This @testchimp\/playwright version/);
      assert.deepEqual(result, apiCapture);
    });
  });
}

test('a TestChimp reporter of an old version in the project does not stop API calls from being measured', async () => {
  const toy = await makeToy('toy-wrapped');
  // The project's own copy, as the version it says it is: a copy of the folders it needs, and the rest linked.
  const shared = path.join(ROOT, 'test', 'playwrights', 'latest', 'node_modules');
  const modules = path.join(toy.dir, 'node_modules');
  fs.unlinkSync(modules);
  fs.mkdirSync(path.join(modules, '@testchimp'), { recursive: true });
  for (const name of fs.readdirSync(shared)) if (name !== '@testchimp') fs.symlinkSync(path.join(shared, name), path.join(modules, name));
  for (const name of fs.readdirSync(path.join(shared, '@testchimp'))) {
    if (name !== 'playwright') fs.symlinkSync(path.join(shared, '@testchimp', name), path.join(modules, '@testchimp', name));
  }
  const own = path.join(modules, '@testchimp', 'playwright');
  fs.cpSync(path.join(shared, '@testchimp', 'playwright'), own, { recursive: true });
  replaceIn(path.join(own, 'package.json'), '"version": "1.4.1"', '"version": "1.2.9"');
  await withServer(toy, async () => {
    const run = await start([CLI, 'run', '--tests', toy.dir, '--run-dir', toy.runDir, '--json'], { env: toy.env }).done;
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout).apiCapture, { status: 'measured' });
  });
});

test('calls that all came without an address, or a capture that never loaded, are not an empty list', () => {
  const uploads = [upload([call('/users', { origin: undefined })])];
  const lost = apiResult({ status: 'measured' }, uploads, null, [APP]);
  assert.equal(lost.status, 'not_measured');
  assert.match(lost.status === 'not_measured' ? lost.reason : '', /where they went/);
  // No calls at all is a result: the tests made none.
  assert.equal(apiResult({ status: 'measured' }, [], null, [APP]).status, 'measured');
});

test('the value filter takes addresses, phone numbers, tokens and random strings', () => {
  const flagged = [
    '10.0.0.1', '192.168.1.1', '8.8.8.8', 'host-10.0.0.1:80', '2001:db8::8a2e:370:7334', '::1', 'fe80::1', '2001:db8:0:0:0:0:2:1',
    '555-1234', '555 1234', '+61 412 345 678', '+61 2 9999', '+1(555)0100', '4111_1111_1111_1111', '4111/1111/1111/1111',
    'glpat-aB3dE5fG7hJ9kL1m', 'npm_aB3dE5fG7h_J9kL1mN2', 'ghp_abc', 'gho_abc', 'github_pat_11ABC', 'xoxb-12-ab', 'xoxp-ab',
    'sk-abc', 'sk_live_abc', 'pk_live_abc', 'AKIAIOSFODNN7', 'AIzaSyA-abc', 'Bearer abc123def',
    'aB3dE5fG7h-J9kL1mN2pQ', 'Xk9_q2Lm8-Zr4t', 'aB3dE5fG7hJ9kL1mN2pQ',
  ];
  assert.deepEqual(flagged.filter((v) => !looksSensitive(v)), []);
  const kept = [
    'admin', 'in_progress', '2024-01-01', 'ERROR_1001', 'v2', 'ipv4', 'sha256', 'utf-8', 'oauth2_access_token_v2', 'address_line_2',
    'task_description', 'task_assignee_id', 'risk-assessment', 'desk_location', 'created_at', 'X-Trace-Id', 'application/json',
  ];
  assert.deepEqual(kept.filter((v) => looksSensitive(v)), []);
});

test('an enum value of the spec that the filter takes is never reported', () => {
  const values = ['10.0.0.1', '555-1234', 'glpat-aB3dE5fG7hJ9kL1m', 'up'];
  const spec = {
    openapi: '3.0.0',
    paths: { '/a': { post: { requestBody: content(object({ ip: choice(...values) })), responses: { '200': content(object({ ip: choice(...values) })) } } } },
  } as unknown as SpecDoc;
  const calls = stripCalls([upload(values.map((ip) => call('/a', { requestPayload: json({ ip }), responsePayload: json({ ip }) })))], spec, [APP]);
  assert.deepEqual(calls[0]!.requestEnums, [{ pointer: '/ip', value: 'up' }]);
  assert.deepEqual(calls[0]!.responseEnums, [{ pointer: '/ip', value: 'up' }]);
});

test('when no call is left and some could not be read or placed, API calls are not measured, with the counts', () => {
  const unread = { method: 'GET', path: '/a', status: 200 };
  const lost = call('/a', { origin: undefined });
  const asset = call('/main.js', { httpMethod: 'GET' });
  const other = call('/a', { origin: 'https://api.stripe.com' });
  const result = (interactions: object[]) => apiResult({ status: 'measured' }, [upload(interactions)], null, [APP]);
  for (const [interactions, unknown, unreadable] of [
    [[unread], 0, 1],
    [[lost, asset], 1, 0],
    [[lost, lost, unread, other], 2, 1],
  ] as [object[], number, number][]) {
    const found = result(interactions);
    assert.equal(found.status, 'not_measured', JSON.stringify(found));
    const reason = found.status === 'not_measured' ? found.reason : '';
    assert.match(reason, new RegExp(`\\b${unknown}\\b.*where they went.*\\b${unreadable}\\b.*could not be read`));
  }
  // A static file that is dropped is no call, and a call that is left is a result.
  assert.equal(result([asset]).status, 'measured');
  assert.equal(result([other, call('/a')]).status, 'measured');
  assert.equal(result([unread, call('/a')]).status, 'measured');
});

test('words that are also surnames are not kept, and what follows a kind of person or company is never kept', () => {
  for (const word of ['bank', 'page', 'price', 'day', 'field']) {
    for (const form of [word, `${word}s`, `page-${word}`]) assert.equal(templatePath(`/api/${form}`), '/api/{id}', form);
  }
  for (const owner of ['users', 'orgs', 'accounts', 'customers', 'members', 'people', 'profiles', 'tenants', 'teams', 'Users']) {
    for (const next of ['summary', 'status', 'export.csv']) {
      assert.equal(templatePath(`/api/${owner}/${next}/settings`), `/api/${owner}/{id}/settings`, `${owner}/${next}`);
    }
  }
  // The rule goes by the word before, whether or not that word was kept itself.
  assert.equal(templatePath('/users/teams/billing'), '/users/{id}/{id}');
});

test('me, self and current after users, accounts and profiles stay, since they name no one', () => {
  for (const owner of ['users', 'accounts', 'profiles']) {
    for (const self of ['me', 'self', 'current']) assert.equal(templatePath(`/api/${owner}/${self}/settings`), `/api/${owner}/${self}/settings`);
  }
  assert.equal(templatePath('/teams/me'), '/teams/{id}');
  assert.equal(templatePath('/customers/current'), '/customers/{id}');
});

test('when every call went to another origin, API calls are not measured, with the count and the hosts', () => {
  const to = (origin: string) => call('/private/path?q=secret', { origin });
  const found = apiResult(
    { status: 'measured' },
    [upload([to('http://127.0.0.1:8000'), to('http://localhost:8000'), to('https://user:pw@api.example.com/x?k=1')])],
    null,
    [APP],
  );
  assert.equal(found.status, 'not_measured', JSON.stringify(found));
  const reason = found.status === 'not_measured' ? found.reason : '';
  assert.match(reason, /\b3\b.*--api-origin <url>/);
  // The reason is published, and a host can be an internal name. The hosts are given apart, for the terminal.
  assert.doesNotMatch(reason, /localhost|example|8000|private|secret|user|pw@|k=1/);
  assert.deepEqual(found.status === 'not_measured' && found.otherOrigins, ['http://localhost:8000', 'https://api.example.com:443']);
});

test('--api-origin makes calls to an API on another port the app\'s; without it they are not measured, never 0', async () => {
  const toy = await makeToy('toy-cjs');
  const other = await makeToy('toy-cjs');
  fs.writeFileSync(
    path.join(toy.dir, 'tests', 'toy.spec.js'),
    `const { test, expect } = require('@playwright/test');
     test('page', async ({ page }) => { await page.goto('/'); });
     test('api elsewhere', async ({ request }) => {
       expect((await request.get(process.env.OTHER_API + '/api/hello')).status()).toBe(200);
     });`,
  );
  const api = `http://127.0.0.1:${other.env.APP_PORT}`;
  toy.env.OTHER_API = api;
  await withServer(other, () =>
    withServer(toy, async () => {
      const bundle = async (extra: string[]) => {
        const run = await runToy(toy, extra);
        assert.equal(run.code, 0, run.stderr);
        return JSON.parse(fs.readFileSync(path.join(toy.runDir, 'bundle.json'), 'utf8'));
      };
      const listed = `http://localhost:${other.env.APP_PORT}`;
      const json = await runToy(toy, ['--json']);
      assert.deepEqual(JSON.parse(json.stdout).summary.apiOperations.leftOutHosts, [listed]);
      const printed = await runToy(toy);
      assert.ok(printed.stdout.includes(`Calls went to: ${listed}`), printed.stdout);
      const without = await bundle([]);
      assert.equal(without.api.status, 'not_measured', JSON.stringify(without.api));
      assert.ok(!JSON.stringify(without).includes(String(other.env.APP_PORT)), without.api.reason);
      const named = await bundle(['--api-origin', 'https://unused.example.com', '--api-origin', api]);
      assert.deepEqual([named.api.status, named.api.calls.length], ['measured', 1], JSON.stringify(named.api));
    }),
  );
  const bad = await runToy(toy, ['--api-origin', 'localhost:8000']);
  assert.equal(bad.code, 2, bad.stderr);
  assert.match(bad.stderr, /--api-origin needs/);
});
