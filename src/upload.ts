/**
 * The only part of the CLI that leaves this machine: it sends a bundle that a run wrote, and deletes a report. Nothing
 * is sent without a yes.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { gzipSync } from 'node:zlib';
import { LIMITS } from './bundle/validate.ts';
import { maskEmail, resolveEmail } from './email.ts';
import { CliError } from './errors.ts';
import { defaultRunsDir, UPLOAD_FILE } from './run/runDir.ts';

const UPLOAD_URL = 'https://coverage.testchimp.io';
const STAGING_URL = 'https://coverage-staging.testchimp.io';
const ROUTE = '/api/public/coverage_reports';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const RETRIES = 5;
/** A server that asks for this long, or longer, is not waited for. */
const STOP_AT_S = 60;
/** Test hook: caps how long one wait lasts, so a test never sleeps. It cannot lengthen a wait or make a stopped answer retry. */
const MAX_WAIT_ENV = 'COVERAGE_CHIMP_MAX_WAIT_MS';
/**
 * The only answers worth asking again for, when they ask for under a minute. Everything else stops at once, so that
 * nothing here can repeat a request that sends mail or that a limit has already refused.
 */
const RETRYABLE = new Set(['busy', 'too_many_uploads', 'rate_limited', 'storage_error']);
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
  /** Whether the sign-in link was mailed, and to which address (masked, like j***@acme.com). */
  email: { sent: boolean; maskedTo: string };
}

export interface UploadOptions {
  yes: boolean;
  say: (text: string) => void;
  /** The address from --email. */
  email?: string;
  env?: NodeJS.ProcessEnv;
  /** Somebody is at a terminal. Tests set this; the default is whether stdin is one. */
  tty?: boolean;
  /** Asks one question and returns the answer. Tests set this; the default reads stdin. */
  ask?: (question: string) => Promise<string>;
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

export async function upload(runDir: string, options: UploadOptions): Promise<Uploaded> {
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

  const tty = options.tty ?? !!process.stdin.isTTY;
  const lines = options.ask ? undefined : lineReader();
  const ask = options.ask ?? lines!.ask;
  try {
    // Before the summary and before anything is sent. The address is kept in this variable only.
    const email = await resolveEmail({ flag: options.email, env: options.env ?? process.env, tty, yes: options.yes, ask: (q) => question(say, ask, q) });
    const masked = maskEmail(email);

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
        `Also sent: your email address (${masked}), to mail you the link and to keep the report private.`,
        `Only you can open the report: we email a sign-in link to ${masked}. ` +
          'You can share it with named people from the report page. ' +
          'It expires in 30 days, and your email is deleted with it.',
        '',
      ].join('\n'),
    );
    if (!options.yes && !(await confirmed(say, ask))) {
      throw new CliError('Nothing was uploaded. Answer yes, or pass --yes.', 2);
    }

    const response = await send(`${base}${ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-owner-email': email },
      body,
    }, say);
    if (!response.ok) throw await refusal(response, 'The upload failed');
    const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const { id, deleteToken, viewUrl, expiresAt } = answer;
    const view = typeof viewUrl === 'string' && URL.canParse(viewUrl) ? new URL(viewUrl) : undefined;
    const safe = view && (view.protocol === 'https:' || (view.protocol === 'http:' && LOOPBACK.has(view.hostname)));
    if (typeof id !== 'string' || !ID.test(id) || typeof deleteToken !== 'string' || !DELETE_TOKEN.test(deleteToken) || !safe) {
      throw new CliError('The server took the upload, but its answer could not be read.', 1);
    }
    const mail = (answer.email ?? {}) as Record<string, unknown>;
    const uploaded: Uploaded = {
      id,
      report: view.href,
      delete: `${view.href.split('#')[0]}#delete=${deleteToken}`,
      ...(typeof expiresAt === 'string' && /^[\d:.TZ+-]{10,40}$/.test(expiresAt) && { expiresAt }),
      email: {
        sent: mail.sent === true,
        // Shown as is only if it has the shape of a masked address; the server's text is not trusted.
        maskedTo: typeof mail.maskedTo === 'string' && MASKED.test(mail.maskedTo) ? mail.maskedTo : masked,
      },
    };
    // The address is not saved: only what delete needs.
    fs.writeFileSync(stored, JSON.stringify({ id, deleteToken, report: view.href }), { mode: 0o600 });
    return uploaded;
  } finally {
    lines?.close();
  }
}

const MASKED = /^[\x21-\x7e]\*\*\*@[\x21-\x7e]{3,253}$/;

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
    throw await refusal(response, 'The report was not deleted');
  }
  fs.rmSync(found.file);
}

/** What a refused request said: a code and a sentence. Anything else the server sends is dropped. */
async function readError(response: Response): Promise<{ code?: string; message?: string }> {
  const error = ((await response.json().catch(() => undefined)) as { error?: Record<string, unknown> } | undefined)?.error;
  const code = typeof error?.code === 'string' && /^[a-z_]{1,40}$/.test(error.code) ? error.code : undefined;
  // Text from the server goes to a terminal: no control characters, one line, not long.
  const message = typeof error?.message === 'string' ? error.message.replace(/\p{C}|\s+/gu, ' ').trim().slice(0, 300) : '';
  return { code, message: message || undefined };
}

/** Seconds that the server asked for, from a number or a date. */
function askedSeconds(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (header === null) return undefined;
  const asked = /^\d+$/.test(header.trim()) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(asked) ? Math.max(asked, 0) : undefined;
}

/** "Try again at 14:05 (in 61 minutes)." */
export function tryAgain(seconds: number, now = Date.now()): string {
  const at = new Date(now + seconds * 1000);
  const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  // Over 12 hours the clock time alone is ambiguous.
  const day = seconds > 12 * 3600 ? ` on ${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}` : '';
  return `Try again at ${clock}${day} (in ${minutes} minute${minutes === 1 ? '' : 's'}).`;
}

/** The server's own sentence, and when to come back if it said. */
async function refusal(response: Response, what: string): Promise<CliError> {
  const { message } = await readError(response);
  const asked = response.status === 429 || response.status === 503 ? askedSeconds(response) : undefined;
  const when = asked !== undefined && asked > 0 ? ` ${tryAgain(asked)}` : '';
  return new CliError(message ? `${message}${when}` : `${what}: the server answered ${response.status}.${when}`, 1);
}

/**
 * Waits as long as a busy server says, if that is under a minute and the answer is one that passes. Any other
 * refusal is returned at once, never asked again. No redirect is followed: it could lead anywhere.
 */
async function send(url: string, init: RequestInit, say: (text: string) => void): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new CliError(`Could not reach ${new URL(url).origin}.`, 1);
    }
    if ((response.status !== 503 && response.status !== 429) || attempt === RETRIES) return response;
    const asked = askedSeconds(response);
    const { code } = await readError(response.clone());
    const passes = code === undefined || RETRYABLE.has(code);
    if (!passes || (asked ?? 5) >= STOP_AT_S) return response;
    const wait = asked ?? 5;
    say(`The server is busy (${response.status}). Trying again in ${Math.round(wait)} seconds.\n`);
    await response.arrayBuffer();
    const cap = Number(process.env[MAX_WAIT_ENV]);
    await new Promise((resolve) => setTimeout(resolve, Number.isFinite(cap) && cap >= 0 && process.env[MAX_WAIT_ENV] ? Math.min(wait * 1000, cap) : wait * 1000));
  }
}

/** One question, shown first. */
async function question(say: (text: string) => void, ask: (q: string) => Promise<string>, text: string): Promise<string> {
  say(text);
  return ask(text);
}

async function confirmed(say: (text: string) => void, ask: (q: string) => Promise<string>): Promise<boolean> {
  return /^y(es)?$/i.test((await question(say, ask, 'Upload? [yes/no] ')).trim());
}

/** Reads lines from stdin, one question at a time. The answer to a question is not echoed anywhere by us. */
function lineReader(): { ask(q: string): Promise<string>; close(): void } {
  const lines = readline.createInterface({ input: process.stdin });
  const waiting: ((line: string) => void)[] = [];
  const queued: string[] = [];
  let closed = false;
  lines.on('line', (line) => (waiting.shift() ?? ((l: string) => queued.push(l)))(line));
  lines.on('close', () => {
    closed = true;
    for (const resolve of waiting.splice(0)) resolve('');
  });
  return {
    ask: (): Promise<string> =>
      new Promise((resolve) => {
        const next = queued.shift();
        if (next !== undefined) resolve(next);
        else if (closed) resolve('');
        else waiting.push(resolve);
      }),
    close: () => {
      lines.close();
      process.stdin.destroy();
    },
  };
}
