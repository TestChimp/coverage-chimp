/** One measured run: collector up, Playwright to the end, collector down, raw data deleted. */
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError } from '../errors.js';
import { startCollector, type Collector } from './collector.js';
import { childEnv } from './env.js';
import { findPlaywright, startPlaywright } from './playwright.js';
import { startTime, stopPlaywright, stopServer } from './processes.js';
import { copyCachedTools, prepareRunDir, removeRawData } from './runDir.js';

export interface RunOptions {
  testsDir: string;
  runDir: string;
  playwrightArgs: string[];
  /** Servers to measure. Not used yet. */
  inspect: { appPort: number; inspectorPort: number }[];
  /** Keep stdout free for the caller. */
  outputToStderr?: boolean;
  /**
   * Reads the raw data of the run. This is the only chance: `collectorLog` and the rest of the raw data are deleted
   * when `runSuite` returns, unless COVERAGE_CHIMP_KEEP_RAW=1.
   */
  consume?: (result: RunResult) => Promise<void>;
}

export interface RunResult {
  /** Playwright's exit code. Failing tests make it non-zero and are not an error of ours. */
  exitCode: number;
  /** The signal that ended Playwright, if one did. */
  killedBy: NodeJS.Signals | null;
  interrupted: boolean;
  batchId: string;
  /** Whether our fixtures were put into the tests. False means nothing was measured. */
  wrapped: boolean;
  /** Whether Playwright got to the end of its run. */
  completed: boolean;
  /** Components that could not be measured, for reasons we know. */
  notMeasured: { component: string; reason: string }[];
  collectorLog: string;
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;

const NO_JACOCO =
  'The JaCoCo tool is not on this machine and Coverage Chimp does not download anything. ' +
  'Put jacococli in ~/.testchimp/tools to measure Java.';

export async function runSuite(options: RunOptions): Promise<RunResult> {
  const testsDir = path.resolve(options.testsDir);
  if (!fs.statSync(testsDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new CliError(`The tests folder does not exist: ${testsDir}`, 2);
  }
  const playwright = findPlaywright(testsDir);
  const runDir = prepareRunDir(options.runDir, testsDir);
  const keepRaw = process.env.COVERAGE_CHIMP_KEEP_RAW === '1';
  const preloadLog = path.join(runDir, 'preload.log');
  fs.rmSync(preloadLog, { force: true });
  const collectorLog = path.join(runDir, 'collector.jsonl');
  const batchId = randomUUID();

  let child: ChildProcess | undefined;
  let running = false;
  /** Whether Playwright finished its run by itself, and so stopped its own processes and servers. */
  let clean = false;
  /** The `webServer` processes, kept here because the run folder may be what failed. */
  const servers = new Map<number, string | undefined>();
  let interrupted = false;
  const stop = () => {
    interrupted = true;
    // As Ctrl+C, so Playwright can finish its reports.
    if (running) signalInterrupt(child!.pid!);
  };
  // Synchronous, because it also runs when the process is going down with an error.
  const abandon = () => {
    const steps: (() => void)[] = [];
    if (child && !clean) {
      clean = true;
      const group = child.pid!;
      steps.push(() => stopPlaywright(group));
      for (const [pid, started] of servers) steps.push(() => stopServer(pid, started));
    }
    if (!keepRaw) steps.push(() => removeRawData(runDir));
    everyStep(steps);
  };
  let fail!: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => (fail = reject));
  failure.catch(() => {});

  for (const signal of SIGNALS) process.on(signal, stop);
  process.on('exit', abandon);
  let collector: Collector | undefined;
  try {
    collector = await startCollector(collectorLog, {
      onFailure: fail,
      onServer: (pid) => servers.set(pid, startTime(pid)),
    });
    copyCachedTools(runDir);
    const env = childEnv({
      runDir,
      batchId,
      collectorUrl: collector.url,
      preload: beside('preload.cjs'),
      reporter: beside('reporter.cjs'),
    });
    // Playwright empties its output folder when it starts, so give it one outside the repo.
    const args = [`--output=${path.join(runDir, 'test-results')}`, ...options.playwrightArgs];
    if (interrupted) throw new CliError('The run was interrupted before it started.', 130);
    child = startPlaywright(playwright, { testsDir, args, env, outputToStderr: !!options.outputToStderr });
    running = true;
    const end = await Promise.race([ended(child), failure]);
    running = false;
    const completed = collector.completed();
    clean = completed && !end.killedBy;
    const result: RunResult = {
      ...end,
      interrupted,
      batchId,
      wrapped: logged(preloadLog, /^\d+ wrapped in worker /m),
      completed,
      notMeasured: logged(preloadLog, /^\d+ refused download /m)
        ? collector
            .closed()
            .filter((c) => c.collectorType === 'jacoco-tcp' && c.status !== 'CODE_COLLECTOR_OK')
            .map((c) => ({ component: c.componentName, reason: NO_JACOCO }))
        : [],
      collectorLog,
    };
    await options.consume?.(result);
    return result;
  } finally {
    try {
      abandon();
    } finally {
      // An open collector would keep the CLI alive for ever.
      await collector?.close();
      process.off('exit', abandon);
      for (const signal of SIGNALS) process.off(signal, stop);
    }
  }
}

/** Cleaning up goes on when one step of it fails. */
function everyStep(steps: (() => void)[]): void {
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      process.stderr.write(`Could not clean up: ${(error as Error).message}\n`);
    }
  }
}

/** A file built next to the CLI. */
function beside(file: string): string {
  return fileURLToPath(new URL(file, import.meta.url));
}

function ended(child: ChildProcess): Promise<{ exitCode: number; killedBy: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, killedBy) => resolve({ exitCode: code ?? 1, killedBy }));
  });
}

function signalInterrupt(group: number): void {
  try {
    process.kill(-group, 'SIGINT');
  } catch {
    // Already gone.
  }
}

/** What the preload noted during the run. Only a wrap in a worker counts, because that is where tests run. */
function logged(preloadLog: string, line: RegExp): boolean {
  return fs.existsSync(preloadLog) && line.test(fs.readFileSync(preloadLog, 'utf8'));
}
