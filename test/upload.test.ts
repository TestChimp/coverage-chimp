import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { test as plain } from 'node:test';

/** Every test fails by assertion within 10 s: a retry regression cannot hang the run. */
const test = (name: string, fn: () => Promise<void> | void) => plain(name, { timeout: 10_000 }, fn);
import { gunzipSync } from 'node:zlib';
import { apiBase, upload } from '../src/upload.ts';
import { CLI, start, tempDir } from './helpers.ts';

const TOKEN = 'delete-token-Zx81kQ0pLm22';
const EMAIL = 'jane.owner@example.test';
const MASKED = 'j***@example.test';
const BUNDLE = JSON.stringify({
  version: 1,
  projectName: 'shop-front',
  createdAt: '2026-12-29T08:15:00.000Z',
  tests: [{ id: '1' }],
  components: [],
  code: { functions: [] },
  api: { calls: [] },
});

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function fakeServer(answers: { status: number; headers?: Record<string, string>; body?: object }[]) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      const answer = answers[Math.min(seen.length, answers.length) - 1]!;
      res.writeHead(answer.status, answer.headers);
      res.end(answer.body ? JSON.stringify(answer.body) : '');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return { url, seen, close: () => server.close() };
}

function setUp() {
  const home = tempDir('chimp-home');
  const runDir = path.join(home, '.coverage-chimp', 'runs', 'one');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, '.coverage-chimp-run'), '');
  fs.writeFileSync(path.join(runDir, 'bundle.json'), BUNDLE);
  return { home, runDir };
}

function cli(args: string[], home: string, url: string, stdin?: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, COVERAGE_CHIMP_EMAIL: '', COVERAGE_CHIMP_MAX_WAIT_MS: '20', HOME: home, COVERAGE_CHIMP_API_URL: url, ...extraEnv };
  const started = start([CLI, ...args], { env });
  return stdin === undefined ? started.done : (started.child.stdin?.end(stdin), started.done);
}

const created = (url: string, sent = true) => ({
  status: 201,
  body: {
    id: 'rep_1',
    viewUrl: `${url}/coverage-report/rep_1`,
    deleteToken: TOKEN,
    expiresAt: '2027-01-28T00:00:00Z',
    email: { sent, maskedTo: MASKED },
  },
});

const failed = (status: number, code: string, message: string, retryAfter?: number) => ({
  status,
  ...(retryAfter !== undefined && { headers: { 'retry-after': String(retryAfter) } }),
  body: { error: { code, message } },
});

test('upload needs a yes', async () => {
  const { home } = setUp();
  const server = await fakeServer([{ status: 201 }]);
  const result = await cli(['upload', '--email', EMAIL], home, server.url);
  server.close();
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stdout + result.stderr, /1 test name/);
  assert.match(result.stderr, /Nothing was uploaded/);
  assert.equal(server.seen.length, 0);
});

test('upload posts the gzipped bundle, retries, prints the links and keeps the token private; delete sends it', async () => {
  const { home, runDir } = setUp();
  let server = await fakeServer([{ status: 500 }]);
  const port = server.url;
  server.close();
  const answers: Parameters<typeof fakeServer>[0] = [];
  server = await fakeServer(answers);
  answers.push({ status: 503, headers: { 'retry-after': '0' } }, { status: 429, headers: { 'retry-after': '0' } }, created(server.url));
  assert.notEqual(server.url, port);

  const result = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(server.seen.length, 3);
  const [{ method, url, headers, body }] = server.seen.slice(-1) as [Seen];
  assert.deepEqual([method, url, headers['content-encoding']], ['POST', '/api/public/coverage_reports', 'gzip']);
  assert.equal(gunzipSync(body).toString(), BUNDLE);
  assert.match(result.stdout, new RegExp(`Report: +${server.url}/coverage-report/rep_1\n`));
  assert.match(result.stdout, /use Delete on the report page/);
  assert.ok(!(result.stdout + result.stderr).includes(TOKEN), 'the delete token must not reach captured output');
  const stored = path.join(runDir, 'upload.json');
  assert.equal(fs.statSync(stored).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(stored, 'utf8')).deleteToken, TOKEN);
  assert.equal((await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url)).code, 2);

  answers.length = 0;
  answers.push({ status: 204 });
  server.seen.length = 0;
  const gone = await cli(['delete', 'rep_1'], home, server.url);
  server.close();
  assert.equal(gone.code, 0, gone.stderr);
  assert.deepEqual([server.seen[0]!.method, server.seen[0]!.url], ['DELETE', '/api/public/coverage_reports/rep_1']);
  assert.equal(server.seen[0]!.headers['x-delete-token'], TOKEN);
  assert.ok(!fs.existsSync(stored));
  assert.ok(!(gone.stdout + gone.stderr).includes(TOKEN));
});

test('a typed yes uploads, and --json prints one object', async () => {
  const { home } = setUp();
  const answers: Parameters<typeof fakeServer>[0] = [];
  const server = await fakeServer(answers);
  answers.push(created(server.url));
  const env = { ...process.env, COVERAGE_CHIMP_EMAIL: '', HOME: home, COVERAGE_CHIMP_API_URL: server.url };
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [CLI, 'upload', '--json', '--email', EMAIL], { env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stdin.end('yes\n');
  const code = await new Promise((resolve) => child.on('close', resolve));
  server.close();
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).id, 'rep_1');
  assert.ok(!out.includes(TOKEN), 'the delete token must not be in --json output');
  assert.equal('delete' in JSON.parse(out), false);
});

test('upload without a folder says which project and run it picked, and asks', async () => {
  const { home } = setUp();
  const server = await fakeServer([{ status: 201 }]);
  const result = await cli(['upload', '--email', EMAIL], home, server.url, 'no\n');
  server.close();
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stdout, /shop-front.*2026-12-29T08:15:00\.000Z[\s\S]*Upload\? \[yes\/no\]/);
  assert.equal(server.seen.length, 0);
});

test('--yes without a folder is refused and sends nothing', async () => {
  const { home, runDir } = setUp();
  const server = await fakeServer([{ status: 201 }]);
  const result = await cli(['upload', '--yes', '--email', EMAIL], home, server.url);
  server.close();
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /name the run folder.*upload <run folder> --yes/);
  assert.ok(result.stderr.includes('shop-front') && result.stderr.includes(runDir), result.stderr);
  assert.equal(server.seen.length, 0);
});

test('it gives up after 5 retries', async () => {
  const { home } = setUp();
  const server = await fakeServer([{ status: 503, headers: { 'retry-after': '0' } }]);
  const result = await cli(['upload', path.join(home, '.coverage-chimp', 'runs', 'one'), '--yes', '--email', EMAIL], home, server.url);
  server.close();
  assert.equal(result.code, 1);
  assert.equal(server.seen.length, 6);
  assert.match(result.stderr, /503/);
});

test('the address is production', () => {
  assert.equal(apiBase({}), 'https://coverage.testchimp.io');
});

test('COVERAGE_CHIMP_ENV=staging is staging, and no other value is taken', () => {
  assert.equal(apiBase({ COVERAGE_CHIMP_ENV: 'staging' }), 'https://coverage-staging.testchimp.io');
  assert.throws(() => apiBase({ COVERAGE_CHIMP_ENV: 'stagign' }), /staging/);
});

test('a loopback address overrides both, and any other is refused', () => {
  const local = { COVERAGE_CHIMP_ENV: 'staging', COVERAGE_CHIMP_API_URL: 'http://127.0.0.1:4000' };
  assert.equal(apiBase(local), 'http://127.0.0.1:4000');
  assert.throws(() => apiBase({ COVERAGE_CHIMP_API_URL: 'https://coverage-staging.testchimp.io' }), /this machine/);
  assert.equal(apiBase({ COVERAGE_CHIMP_API_URL: 'http://localhost:4000/' }), 'http://localhost:4000');
  for (const url of ['https://example.com', 'http://127.0.0.1.example.com', 'http://user@localhost:1@evil.example', 'nonsense']) {
    assert.throws(() => apiBase({ COVERAGE_CHIMP_API_URL: url }), /this machine/, url);
  }
});

// ---- private reports: the owner's email, the output and the errors ----

function twoRuns() {
  const { home, runDir } = setUp();
  return { home, runDir };
}

test('the owner email goes in the X-Owner-Email header, normalised, and nowhere else', async () => {
  const { home, runDir } = twoRuns();
  const answers: Parameters<typeof fakeServer>[0] = [];
  const server = await fakeServer(answers);
  answers.push(created(server.url));
  const result = await cli(['upload', runDir, '--yes', '--email', ` ${EMAIL.toUpperCase()} `], home, server.url);
  server.close();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(server.seen[0]!.headers['x-owner-email'], EMAIL);
  assert.ok(!server.seen[0]!.url.includes('jane'), server.seen[0]!.url);
  assert.ok(!server.seen[0]!.body.toString('latin1').includes('example.test'));
  const everything = result.stdout + result.stderr + fs.readFileSync(path.join(runDir, 'upload.json'), 'utf8');
  assert.ok(!everything.includes(EMAIL) && !everything.includes('jane.owner'), everything);
  assert.ok(everything.includes(MASKED));
});

test('COVERAGE_CHIMP_EMAIL is used when there is no flag, and the flag wins', async () => {
  const { home, runDir } = twoRuns();
  const answers: Parameters<typeof fakeServer>[0] = [];
  const server = await fakeServer(answers);
  answers.push(created(server.url), created(server.url));
  const viaEnv = await cli(['upload', runDir, '--yes'], home, server.url, undefined, { COVERAGE_CHIMP_EMAIL: 'env.owner@example.test' });
  assert.equal(viaEnv.code, 0, viaEnv.stderr);
  assert.equal(server.seen[0]!.headers['x-owner-email'], 'env.owner@example.test');
  fs.rmSync(path.join(runDir, 'upload.json'));
  const both = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url, undefined, { COVERAGE_CHIMP_EMAIL: 'env.owner@example.test' });
  server.close();
  assert.equal(both.code, 0, both.stderr);
  assert.equal(server.seen[1]!.headers['x-owner-email'], EMAIL);
});

test('--yes with no email stops with a clear message before anything is sent', async () => {
  const { home, runDir } = twoRuns();
  const server = await fakeServer([created('http://127.0.0.1:1')]);
  const result = await cli(['upload', runDir, '--yes'], home, server.url);
  server.close();
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /--email <address>.*COVERAGE_CHIMP_EMAIL/);
  assert.equal(server.seen.length, 0);
  assert.ok(!fs.existsSync(path.join(runDir, 'upload.json')));
});

test('without a terminal and without an email nothing is read from stdin and nothing is sent', async () => {
  const { home, runDir } = twoRuns();
  const server = await fakeServer([created('http://127.0.0.1:1')]);
  const result = await cli(['upload', runDir], home, server.url, 'yes\n');
  server.close();
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /--email/);
  assert.doesNotMatch(result.stdout, /Ready to upload/);
  assert.equal(server.seen.length, 0);
});

test('a bad address fails with --yes, says so without repeating it, and sends nothing', async () => {
  const { home, runDir } = twoRuns();
  const server = await fakeServer([created('http://127.0.0.1:1')]);
  const result = await cli(['upload', runDir, '--yes', '--email', 'not-an-address-xyz', '--json'], home, server.url);
  server.close();
  assert.equal(result.code, 2);
  assert.match(result.stderr, /not a valid email address/);
  assert.ok(!(result.stdout + result.stderr).includes('not-an-address-xyz'));
  assert.equal(JSON.parse(result.stdout).ok, false);
  assert.equal(server.seen.length, 0);
});

test('the summary says the report is private and where the link goes; nothing says anyone with the link', async () => {
  const { home, runDir } = twoRuns();
  const server = await fakeServer([{ status: 201 }]);
  const result = await cli(['upload', runDir, '--email', EMAIL], home, server.url, 'no\n');
  server.close();
  const text = result.stdout + result.stderr;
  assert.match(
    text,
    new RegExp(
      `Only you can open the report: we email a sign-in link to ${MASKED.replace(/\*/g, '\\*')}\\. ` +
        'You can share it with named people from the report page\\. ' +
        'It expires in 30 days, and your email is deleted with it\\.',
    ),
  );
  assert.doesNotMatch(text, /anyone with the link/i);
  assert.ok(!text.includes(EMAIL));
  assert.equal(server.seen.length, 0);
});

test('the final output says the link was emailed, and what to do if it was not', async () => {
  const { home, runDir } = twoRuns();
  const answers: Parameters<typeof fakeServer>[0] = [];
  const server = await fakeServer(answers);
  answers.push(created(server.url, true));
  const sent = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
  assert.equal(sent.code, 0, sent.stderr);
  assert.match(sent.stdout, new RegExp(`Report: +${server.url}/coverage-report/rep_1\n`));
  assert.doesNotMatch(sent.stdout, /#delete=|Delete: +http/);
  assert.ok(!(sent.stdout + sent.stderr).includes(TOKEN));
  assert.ok(
    sent.stdout.includes(
      `We emailed the sign-in link to ${MASKED}. Open the report link any time and enter your email to get a code.`,
    ),
    sent.stdout,
  );
  assert.doesNotMatch(sent.stdout, /#t=/);
  fs.rmSync(path.join(runDir, 'upload.json'));
  answers.length = 0;
  answers.push(created(server.url, false));
  const notSent = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
  server.close();
  assert.equal(notSent.code, 0, notSent.stderr);
  assert.ok(
    notSent.stdout.includes('We could not send the email. Open the report link and enter your email to get a code.'),
    notSent.stdout,
  );
  assert.doesNotMatch(notSent.stdout, /We emailed/);
});

test('--json prints ok, id, report, expiresAt and the email result, no delete link and no other address', async () => {
  const { home, runDir } = twoRuns();
  const answers: Parameters<typeof fakeServer>[0] = [];
  const server = await fakeServer(answers);
  answers.push(created(server.url));
  const result = await cli(['upload', runDir, '--yes', '--json', '--email', EMAIL], home, server.url);
  server.close();
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true,
    id: 'rep_1',
    report: `${server.url}/coverage-report/rep_1`,
    expiresAt: '2027-01-28T00:00:00Z',
    email: { sent: true, maskedTo: MASKED },
  });
  assert.ok(!result.stdout.includes(EMAIL));
});

test('a reply without an email block, or with a odd maskedTo, still gives a safe answer', async () => {
  const { home, runDir } = twoRuns();
  const answers: Parameters<typeof fakeServer>[0] = [];
  const server = await fakeServer(answers);
  answers.push({ status: 201, body: { ...created(server.url).body, email: { sent: 'yes', maskedTo: '\u001b[31mhi' } } });
  const result = await cli(['upload', runDir, '--yes', '--json', '--email', EMAIL], home, server.url);
  server.close();
  assert.equal(result.code, 0, result.stderr);
  const { email } = JSON.parse(result.stdout);
  assert.deepEqual(email, { sent: false, maskedTo: MASKED });
  assert.ok(!(result.stdout + result.stderr).includes('\u001b'));
});

const CODES: [number, string, string, number | undefined][] = [
  [503, 'uploads_disabled', 'Uploads are switched off for now; try again later.', 3600],
  [503, 'uploads_unavailable', 'Uploads are not available on this server; try again later.', 3600],
  [503, 'storage_full', 'The report store is full for now; try again later.', 3600],
  [400, 'email_required', 'An email address is needed to open the report.', undefined],
  [400, 'invalid_email', 'That is not a valid email address.', undefined],
  [429, 'day_limit', 'The daily upload limit for all users has been reached.', 7260],
  [429, 'ip_limit', 'This address has reached its daily upload limit.', 600],
  [429, 'too_many_requests', 'Too many requests for this address.', 1800],
  [429, 'too_many_mails', 'Too many emails have been sent for this report.', undefined],
  [429, 'rate_limited', 'Too many reads from this address; try again shortly.', 60],
  [422, 'schema', 'The report does not match the bundle format.', undefined],
];

for (const [status, code, message, retryAfter] of CODES) {
  test(`${code} prints the server's message once, tries once, and no stack`, async () => {
    const { home, runDir } = twoRuns();
    const server = await fakeServer([failed(status, code, message, retryAfter)]);
    const result = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
    server.close();
    assert.equal(result.code, 1, result.stderr);
    assert.equal(server.seen.length, 1, `${code} must not be retried`);
    assert.ok(result.stderr.includes(message), result.stderr);
    assert.doesNotMatch(result.stderr, /\n\s+at |Error:/);
    assert.ok(!(result.stdout + result.stderr).includes(EMAIL));
    assert.ok(!fs.existsSync(path.join(runDir, 'upload.json')));
    if (retryAfter !== undefined && retryAfter >= 60) {
      const minutes = Math.ceil(retryAfter / 60);
      assert.match(result.stderr, new RegExp(`Try again at \\d\\d:\\d\\d \\(in ${minutes} minutes?\\)\\.`));
    } else {
      assert.doesNotMatch(result.stderr, /Try again at/);
    }
  });
}

test('busy, too_many_uploads and rate_limited under 60 s wait and retry', async () => {
  const { home, runDir } = twoRuns();
  const answers: Parameters<typeof fakeServer>[0] = [];
  const server = await fakeServer(answers);
  answers.push(
    failed(503, 'busy', 'The server is scoring other reports right now; try again shortly.', 0),
    failed(429, 'too_many_uploads', 'Too many uploads from this address are being received at once.', 0),
    failed(429, 'rate_limited', 'Too many reads from this address; try again shortly.', 0),
    created(server.url),
  );
  const result = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
  server.close();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(server.seen.length, 4);
  assert.ok(server.seen.every((s) => s.headers['x-owner-email'] === EMAIL));
});

test('a 503 busy with Retry-After 60 or more is not retried; it says when to try again', async () => {
  const { home, runDir } = twoRuns();
  const server = await fakeServer([failed(503, 'busy', 'The server is scoring other reports right now; try again shortly.', 60)]);
  const result = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
  server.close();
  assert.equal(result.code, 1);
  assert.equal(server.seen.length, 1);
  assert.match(result.stderr, /Try again at \d\d:\d\d \(in 1 minute\)\./);
});

test('a Retry-After given as a date works the same', async () => {
  const { home, runDir } = twoRuns();
  const when = new Date(Date.now() + 2 * 3600_000).toUTCString();
  const server = await fakeServer([
    { status: 503, headers: { 'retry-after': when }, body: { error: { code: 'busy', message: 'Busy.' } } },
  ]);
  const result = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
  server.close();
  assert.equal(server.seen.length, 1);
  assert.match(result.stderr, /Try again at \d\d:\d\d \(in 1[12]\d minutes\)\./);
});

test('a 429 or 503 with no readable body says what the server answered, and a bad body is never printed raw', async () => {
  const { home, runDir } = twoRuns();
  const server = await fakeServer([{ status: 502 }]);
  const plain = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
  server.close();
  assert.match(plain.stderr, /the server answered 502/);
  const hostile = await fakeServer([failed(400, 'x', 'Bad \u001b[2J\u0007 news\n'.padEnd(2000, 'z'))]);
  const second = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, hostile.url);
  hostile.close();
  assert.ok(!second.stderr.includes('\u001b') && !second.stderr.includes('\u0007'));
  assert.ok(second.stderr.length < 600);
});

test('delete says why it was refused', async () => {
  const { home, runDir } = twoRuns();
  const answers: Parameters<typeof fakeServer>[0] = [];
  const server = await fakeServer(answers);
  answers.push(created(server.url));
  assert.equal((await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url)).code, 0);
  answers.length = 0;
  answers.push(failed(403, 'bad_token', 'The delete token does not match.'));
  const result = await cli(['delete', 'rep_1'], home, server.url);
  server.close();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /The delete token does not match\./);
  assert.ok(fs.existsSync(path.join(runDir, 'upload.json')));
});

test('in a terminal the email is asked for, then the summary and the yes, and the answer is not stored', async () => {
  const { home, runDir } = twoRuns();
  const answers: Parameters<typeof fakeServer>[0] = [];
  const server = await fakeServer(answers);
  answers.push(created(server.url));
  const saved = { home: process.env.HOME, url: process.env.COVERAGE_CHIMP_API_URL, email: process.env.COVERAGE_CHIMP_EMAIL };
  process.env.HOME = home;
  process.env.COVERAGE_CHIMP_API_URL = server.url;
  delete process.env.COVERAGE_CHIMP_EMAIL;
  const typed = ['wrong', ` ${EMAIL} `, 'yes'];
  const asked: string[] = [];
  const said: string[] = [];
  try {
    const uploaded = await upload(runDir, {
      yes: false,
      say: (t) => void said.push(t),
      tty: true,
      ask: async (q) => (asked.push(q), typed.shift() ?? ''),
    });
    assert.equal(uploaded.email.maskedTo, MASKED);
  } finally {
    server.close();
    for (const [key, value] of [['HOME', saved.home], ['COVERAGE_CHIMP_API_URL', saved.url], ['COVERAGE_CHIMP_EMAIL', saved.email]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.equal(server.seen[0]!.headers['x-owner-email'], EMAIL);
  assert.equal(asked.length, 3);
  assert.match(asked[0]!, /Which email/);
  assert.match(asked[1]!, /not a valid/);
  assert.equal(asked[2], 'Upload? [yes/no] ');
  assert.ok(said.join('').includes(MASKED));
  assert.ok(!said.join('').includes(EMAIL));
  assert.ok(!fs.readFileSync(path.join(runDir, 'upload.json'), 'utf8').includes('jane'));
});

test('the CLI cannot be pointed at a host that is not this machine', async () => {
  const { home, runDir } = twoRuns();
  const result = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, 'https://example.com');
  assert.equal(result.code, 2);
  assert.match(result.stderr, /this machine/);
});

for (const [status, code, retryAfter] of [
  [503, 'storage_full', 30],
  [503, 'uploads_disabled', 5],
  [429, 'too_many_requests', 10],
  [429, 'too_many_mails', 1],
] as const) {
  test(`${code} with Retry-After ${retryAfter} still stops at once, and says when to try again`, async () => {
    const { home, runDir } = twoRuns();
    const server = await fakeServer([failed(status, code, `Refused: ${code}.`, retryAfter)]);
    const result = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
    server.close();
    assert.equal(result.code, 1);
    assert.equal(server.seen.length, 1);
    assert.match(result.stderr, /Try again at \d\d:\d\d \(in 1 minute\)\./);
  });
}

test('a wait of a day or more names the date', async () => {
  const { home, runDir } = twoRuns();
  const server = await fakeServer([failed(429, 'day_limit', 'The daily upload limit for all users has been reached.', 80000)]);
  const result = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
  server.close();
  assert.match(result.stderr, /Try again at \d\d:\d\d on \d{4}-\d\d-\d\d \(in 1334 minutes\)\./);
});

test('the wait cap never makes a stopped answer retry', async () => {
  const { home, runDir } = twoRuns();
  const server = await fakeServer([failed(503, 'busy', 'Busy.', 60), created('http://127.0.0.1:1')]);
  const result = await cli(['upload', runDir, '--yes', '--email', EMAIL], home, server.url);
  server.close();
  assert.equal(result.code, 1);
  assert.equal(server.seen.length, 1);
});
