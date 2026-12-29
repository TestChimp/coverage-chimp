import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { apiBase } from '../src/upload.ts';
import { CLI, start, tempDir } from './helpers.ts';

const TOKEN = 'delete-token-Zx81kQ0pLm22';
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

function cli(args: string[], home: string, url: string, stdin?: string) {
  const env = { ...process.env, HOME: home, COVERAGE_CHIMP_API_URL: url };
  const started = start([CLI, ...args], { env });
  return stdin === undefined ? started.done : (started.child.stdin?.end(stdin), started.done);
}

const created = (url: string) => ({
  status: 201,
  body: { id: 'rep_1', viewUrl: `${url}/coverage-report/rep_1`, deleteToken: TOKEN, expiresAt: '2027-01-28T00:00:00Z' },
});

test('upload needs a yes', async () => {
  const { home } = setUp();
  const server = await fakeServer([{ status: 201 }]);
  const result = await cli(['upload'], home, server.url);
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

  const result = await cli(['upload', runDir, '--yes'], home, server.url);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(server.seen.length, 3);
  const [{ method, url, headers, body }] = server.seen.slice(-1) as [Seen];
  assert.deepEqual([method, url, headers['content-encoding']], ['POST', '/api/public/coverage_reports', 'gzip']);
  assert.equal(gunzipSync(body).toString(), BUNDLE);
  assert.match(result.stdout, new RegExp(`Report: +${server.url}/coverage-report/rep_1\n`));
  assert.match(result.stdout, new RegExp(`Delete: +${server.url}/coverage-report/rep_1#delete=${TOKEN}\n`));
  const stored = path.join(runDir, 'upload.json');
  assert.equal(fs.statSync(stored).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(stored, 'utf8')).deleteToken, TOKEN);
  assert.equal((await cli(['upload', runDir, '--yes'], home, server.url)).code, 2);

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
  const env = { ...process.env, HOME: home, COVERAGE_CHIMP_API_URL: server.url };
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [CLI, 'upload', '--json'], { env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stdin.end('yes\n');
  const code = await new Promise((resolve) => child.on('close', resolve));
  server.close();
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).id, 'rep_1');
});

test('upload without a folder says which project and run it picked, and asks', async () => {
  const { home } = setUp();
  const server = await fakeServer([{ status: 201 }]);
  const result = await cli(['upload'], home, server.url, 'no\n');
  server.close();
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stdout, /shop-front.*2026-12-29T08:15:00\.000Z[\s\S]*Upload\? \[yes\/no\]/);
  assert.equal(server.seen.length, 0);
});

test('--yes without a folder is refused and sends nothing', async () => {
  const { home, runDir } = setUp();
  const server = await fakeServer([{ status: 201 }]);
  const result = await cli(['upload', '--yes'], home, server.url);
  server.close();
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /name the run folder.*upload <run folder> --yes/);
  assert.ok(result.stderr.includes('shop-front') && result.stderr.includes(runDir), result.stderr);
  assert.equal(server.seen.length, 0);
});

test('it gives up after 5 retries', async () => {
  const { home } = setUp();
  const server = await fakeServer([{ status: 503, headers: { 'retry-after': '0' } }]);
  const result = await cli(['upload', path.join(home, '.coverage-chimp', 'runs', 'one'), '--yes'], home, server.url);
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
