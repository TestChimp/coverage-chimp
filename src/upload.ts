/**
 * The only part of the CLI that leaves this machine: it sends a bundle that a run wrote, and deletes a report. Nothing
 * is sent without a yes.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { gzipSync } from 'node:zlib';
import { LIMITS } from './bundle/validate.ts';
import { CliError } from './errors.ts';
import { defaultRunsDir, UPLOAD_FILE } from './run/runDir.ts';

const UPLOAD_URL = 'https://coverage.testchimp.io';
const STAGING_URL = 'https://coverage-staging.testchimp.io';
const ROUTE = '/api/public/coverage_reports';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const RETRIES = 5;
const MAX_WAIT_S = 60;
const TIMEOUT_MS = 120_000;
const ID = /^[\w-]{1,100}$/;
const DELETE_TOKEN = /^[\w.~+/=-]{1,500}$/;

/** TestChimp's address, or its staging one. A variable can only move it to this machine, for tests. */
export function apiBase(env: NodeJS.ProcessEnv = process.env): string {
  const given = env.COVERAGE_CHIMP_API_URL;
  if (!given) {
    const name = env.COVERAGE_CHIMP_ENV;
    if (name && name !== 'staging') throw new CliError('COVERAGE_CHIMP_ENV can only be staging.', 2);
    return name ? STAGING_URL : UPLOAD_URL;
  }
  const url = URL.canParse(given) ? new URL(given) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || !LOOPBACK.has(url.hostname) || url.username || url.password) {
    throw new CliError('COVERAGE_CHIMP_API_URL can only be an address of this machine.', 2);
  }
  return url.origin;
}

export interface Uploaded {
  id: string;
  report: string;
  delete: string;
  expiresAt?: string;
}

/** A run's folder, by path or by name. Without either, the latest run that has a bundle. */
export function findRun(named: string | undefined): string {
  const runs = defaultRunsDir();
  if (named) {
    const found = [path.resolve(named), path.join(runs, named)].find((dir) => fs.existsSync(path.join(dir, 'bundle.json')));
    if (!found) throw new CliError(`There is no bundle.json in ${named}. Do a run first.`, 2);
    return found;
  }
  const made = (dir: string) => fs.statSync(path.join(dir, 'bundle.json'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const [latest] = (fs.existsSync(runs) ? fs.readdirSync(runs) : [])
    .map((name) => path.join(runs, name))
    .filter((dir) => made(dir))
    .sort((a, b) => made(b) - made(a));
  if (!latest) throw new CliError('There is no report to upload. Do a run first.', 2);
  return latest;
}

/** Which project and run a folder's report is of. */
function about(runDir: string): string {
  const { projectName, createdAt } = JSON.parse(fs.readFileSync(path.join(runDir, 'bundle.json'), 'utf8')) as Record<string, unknown>;
  return `project ${projectName}, run of ${createdAt}`;
}

/** The latest run may be of another project than the one meant, so without a folder somebody has to look. */
export function chooseRun(named: string | undefined, yes: boolean): string {
  const runDir = findRun(named);
  if (!named && yes) {
    throw new CliError(
      `With --yes, name the run folder: coverage-chimp upload <run folder> --yes\n` +
        `The latest is ${about(runDir)}: ${runDir}`,
      2,
    );
  }
  return runDir;
}

export async function upload(runDir: string, options: { yes: boolean; say: (text: string) => void }): Promise<Uploaded> {
  const { say } = options;
  const base = apiBase();
  const file = path.join(runDir, 'bundle.json');
  const stored = path.join(runDir, UPLOAD_FILE);
  if (fs.existsSync(stored)) {
    const { id } = JSON.parse(fs.readFileSync(stored, 'utf8')) as { id: string };
    throw new CliError(`This run is already uploaded as ${id}. To upload it again, first run: coverage-chimp delete ${id}`, 2);
  }
  const size = fs.statSync(file).size;
  if (size > LIMITS.plainBytes) throw new CliError('The report is over the limit of 100 MB.', 1);
  const text = fs.readFileSync(file);
  const body = gzipSync(text);
  if (body.length > LIMITS.gzippedBytes) throw new CliError('The report is over the limit of 10 MB gzipped.', 1);

  const bundle = JSON.parse(text.toString());
  const operations = new Set(bundle.api.calls.map((c: any) => `${c.method} ${c.path}`)).size;
  const some = (n: number, what: string) => `  ${n} ${what}${n === 1 ? '' : 's'}`;
  say(
    [
      `Ready to upload to ${base}:`,
      `  ${about(runDir)}`,
      `${some(bundle.code.functions.length, 'function name')}, with file paths and line numbers`,
      `${some(operations, 'API operation')}: paths, field names, status codes`,
      `${some(bundle.tests.length, 'test name')} with pass or fail`,
      'Not included: source code, request or response values, secrets.',
      `Full contents: ${file}`,
      'Anyone with the link can view the report. It expires in 30 days.',
      '',
    ].join('\n'),
  );
  if (!options.yes && !(await confirmed(say))) {
    throw new CliError('Nothing was uploaded. Answer yes, or pass --yes.', 2);
  }

  const response = await send(`${base}${ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    body,
  }, say);
  if (!response.ok) throw new CliError(`The upload failed: the server answered ${response.status}.`, 1);
  const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const { id, deleteToken, viewUrl, expiresAt } = answer;
  const view = typeof viewUrl === 'string' && URL.canParse(viewUrl) ? new URL(viewUrl) : undefined;
  const safe = view && (view.protocol === 'https:' || (view.protocol === 'http:' && LOOPBACK.has(view.hostname)));
  if (typeof id !== 'string' || !ID.test(id) || typeof deleteToken !== 'string' || !DELETE_TOKEN.test(deleteToken) || !safe) {
    throw new CliError('The server took the upload, but its answer could not be read.', 1);
  }
  const uploaded = {
    id,
    report: view.href,
    delete: `${view.href.split('#')[0]}#delete=${deleteToken}`,
    ...(typeof expiresAt === 'string' && /^[\d:.TZ+-]{10,40}$/.test(expiresAt) && { expiresAt }),
  };
  fs.writeFileSync(stored, JSON.stringify({ id, deleteToken, report: view.href }), { mode: 0o600 });
  return uploaded;
}

export async function deleteReport(id: string, say: (text: string) => void): Promise<void> {
  const base = apiBase();
  const runs = defaultRunsDir();
  const found = (fs.existsSync(runs) ? fs.readdirSync(runs) : [])
    .map((name) => path.join(runs, name, UPLOAD_FILE))
    .flatMap((file) => {
      try {
        const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { id: string; deleteToken: string };
        return stored.id === id ? [{ file, token: stored.deleteToken }] : [];
      } catch {
        return [];
      }
    })[0];
  if (!ID.test(id) || !found) {
    throw new CliError(`No delete token for ${id} is on this machine. Use the delete link from the upload.`, 2);
  }
  const response = await send(`${base}${ROUTE}/${id}`, { method: 'DELETE', headers: { 'x-delete-token': found.token } }, say);
  // Already gone or expired is as good.
  if (!response.ok && response.status !== 404 && response.status !== 410) {
    throw new CliError(`The report was not deleted: the server answered ${response.status}.`, 1);
  }
  fs.rmSync(found.file);
}

/** Waits as long as a busy server says. No redirect is followed: it could lead anywhere. */
async function send(url: string, init: RequestInit, say: (text: string) => void): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new CliError(`Could not reach ${new URL(url).origin}.`, 1);
    }
    if ((response.status !== 503 && response.status !== 429) || attempt === RETRIES) return response;
    const header = response.headers.get('retry-after') ?? '';
    const asked = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
    const wait = Number.isFinite(asked) ? Math.min(Math.max(asked, 0), MAX_WAIT_S) : 5;
    say(`The server is busy (${response.status}). Trying again in ${Math.round(wait)} seconds.\n`);
    await response.arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
}

async function confirmed(say: (text: string) => void): Promise<boolean> {
  say('Upload? [yes/no] ');
  const lines = readline.createInterface({ input: process.stdin });
  const answer = await new Promise<string>((resolve) => {
    lines.once('line', resolve);
    lines.once('close', () => resolve(''));
  });
  lines.close();
  process.stdin.destroy();
  return /^y(es)?$/i.test(answer.trim());
}
