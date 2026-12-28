/** One measured run: collector up, Playwright to the end, collector down. */
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError } from '../errors.js';
import { startCollector } from './collector.js';
import { childEnv } from './env.js';
import { findPlaywright, startPlaywright } from './playwright.js';

export interface RunOptions {
  testsDir: string;
  runDir: string;
  playwrightArgs: string[];
  /** Servers to measure. Not used yet. */
  inspect: { appPort: number; inspectorPort: number }[];
  /** Keep stdout free for the caller. */
  outputToStderr?: boolean;
}

export interface RunResult {
  /** Playwright's exit code. Failing tests make it non-zero and are not an error of ours. */
  exitCode: number;
  interrupted: boolean;
  batchId: string;
  /** Whether our fixtures were put into the tests. False means nothing was measured. */
  wrapped: boolean;
  collectorLog: string;
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

export async function runSuite(options: RunOptions): Promise<RunResult> {
  const testsDir = path.resolve(options.testsDir);
  if (!fs.statSync(testsDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new CliError(`The tests folder does not exist: ${testsDir}`, 2);
  }
  const playwright = findPlaywright(testsDir);

  const runDir = path.resolve(options.runDir);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runDir, 0o700);
  const preloadLog = path.join(runDir, 'preload.log');
  fs.rmSync(preloadLog, { force: true });
  const collectorLog = path.join(runDir, 'collector.jsonl');
  const batchId = randomUUID();

  const collector = await startCollector(collectorLog);
  try {
    const env = childEnv({
      runDir,
      batchId,
      collectorUrl: collector.url,
      preload: beside('preload.cjs'),
      reporter: beside('reporter.cjs'),
    });
    // Playwright empties its output folder when it starts, so give it one outside the repo.
    const args = [`--output=${path.join(runDir, 'test-results')}`, ...options.playwrightArgs];
    const child = startPlaywright(playwright, { testsDir, args, env, outputToStderr: !!options.outputToStderr });
    const { exitCode, interrupted } = await finish(child);
    return { exitCode, interrupted, batchId, wrapped: wasWrapped(preloadLog), collectorLog };
  } finally {
    await collector.close();
  }
}

/** A file built next to the CLI. */
function beside(file: string): string {
  return fileURLToPath(new URL(file, import.meta.url));
}

/** Waits for Playwright, passing our stop signals on to it as Ctrl+C so it can finish its reports. */
async function finish(child: ChildProcess): Promise<{ exitCode: number; interrupted: boolean }> {
  let interrupted = false;
  const stop = () => {
    interrupted = true;
    try {
      process.kill(-child.pid!, 'SIGINT');
    } catch {
      // Already gone.
    }
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => resolve(code ?? 1));
    });
    return { exitCode, interrupted };
  } finally {
    for (const signal of SIGNALS) process.off(signal, stop);
  }
}

/** A worker is where tests run, so only a wrap there counts. */
function wasWrapped(preloadLog: string): boolean {
  return fs.existsSync(preloadLog) && /^\d+ wrapped in worker /m.test(fs.readFileSync(preloadLog, 'utf8'));
}
