/** `playwright test --list`, which loads the config and the test files, starts no server and runs no test. */
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError } from '../errors.js';
import { startCollector } from '../run/collector.js';
import { childEnv, LIST_VARIABLE } from '../run/env.js';
import type { Playwright } from '../run/playwright.js';
import { kill } from '../run/processes.js';
import { defaultRunsDir, prepareRunDir } from '../run/runDir.js';

export interface Listed {
  /** Undefined when the config could not be loaded. */
  configFile?: string;
  workers?: number;
  projects?: { name: string; retries: number; testDir: string; baseURL?: string }[];
  webServers?: { command: string; url?: string; port?: number; cwd?: string; reuseExistingServer: boolean }[];
  globalSetup?: string[];
  tests?: number;
  files?: string[];
  errors: string[];
}

const TIMEOUT_MS = 180_000;

export async function listTests(testsDir: string, playwright: Playwright, playwrightArgs: string[]): Promise<Listed> {
  const scratch = prepareRunDir(path.join(defaultRunsDir(), `check-${randomBytes(6).toString('hex')}`), testsDir);
  const remove = () => fs.rmSync(scratch, { recursive: true, force: true });
  let group: number | undefined;
  let interrupted = false;
  const stop = () => {
    interrupted = true;
    if (group) kill(-group);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;
  for (const signal of signals) process.on(signal, stop);
  process.on('exit', remove);
  // Whatever the config or a test file sends while loading ends up here, and goes no further.
  const collector = await startCollector(path.join(scratch, 'collector.jsonl'), { onFailure: () => {}, onServer: () => {} });
  try {
    const beside = (file: string) => fileURLToPath(new URL(file, import.meta.url));
    const env = childEnv({
      runDir: scratch,
      batchId: randomUUID(),
      collectorUrl: collector.url,
      preload: beside('preload.cjs'),
    });
    const listFile = path.join(scratch, 'list.json');
    env[LIST_VARIABLE] = listFile;
    env.PW_TEST_REPORTER = beside('listReporter.cjs');
    // Ours come first: after a `--`, or behind an option that wants a value, `--list` would not be read and the suite
    // would run. The project's reporters are replaced, so that none of them reports a list.
    const args = ['--list', '--reporter=null', `--output=${path.join(scratch, 'test-results')}`, ...kept(playwrightArgs)];
    const child = spawn(process.execPath, [playwright.cli, 'test', ...args], {
      cwd: testsDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    group = child.pid;
    let said = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (said = (said + d).slice(-20_000)));
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      kill(-child.pid!);
    }, TIMEOUT_MS);
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', () => resolve());
    });
    clearTimeout(timer);
    if (interrupted) throw new CliError('The check was interrupted.', 130);
    if (fs.existsSync(listFile)) {
      const listed = JSON.parse(fs.readFileSync(listFile, 'utf8')) as Listed;
      if (listed.configFile !== undefined || listed.errors.length) return listed;
    }
    const why = late ? 'Listing the tests took more than 3 minutes.' : (/^.*\bError\b.*$/m.exec(said)?.[0] ?? said.trim());
    return { errors: [why] };
  } finally {
    await collector.close();
    remove();
    process.off('exit', remove);
    for (const signal of signals) process.off(signal, stop);
  }
}

/** The user's arguments without those that would undo ours, or open a window or a debugger. */
function kept(args: string[]): string[] {
  const end = args.indexOf('--');
  const options = end < 0 ? args : args.slice(0, end);
  const ours = /^--(reporter|output)$/;
  const left = options.filter((arg, i) => {
    if (/^--(ui|debug|list|reporter=|output=)/.test(arg) || ours.test(arg)) return false;
    return !(ours.test(options[i - 1] ?? '') && !arg.startsWith('-'));
  });
  return end < 0 ? left : [...left, ...args.slice(end)];
}
