/**
 * The project's own unit tests, run before the Playwright suite so that their coverage report is fresh.
 *
 * They are listed in `.testchimp/coverage.json` under `unitTests`, next to the `testReports` entry that says where each
 * one writes its report. The CLI reads the report in `code/results.ts`; this file only runs the command. Nothing here
 * uses a shell, and no TestChimp setting of the caller's reaches the command.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface UnitTestStep {
  /** The component whose `testReports` entry gets the report. Only for the person reading the output. */
  component?: string;
  /** Relative to the repo root, and inside it. */
  cwd: string;
  /** The program and its arguments, run without a shell. */
  command: string[];
  timeoutSeconds: number;
}

export interface UnitTestPlan {
  steps: UnitTestStep[];
  /** What is wrong with the list, if anything. Steps that are wrong are left out. */
  errors: string[];
}

export interface UnitTestResult {
  step: UnitTestStep;
  /** Null when it did not start or was stopped. */
  exitCode: number | null;
  timedOut: boolean;
  seconds: number;
  /** Why it did not run to the end, in words. */
  problem?: string;
}

export const DEFAULT_TIMEOUT_SECONDS = 600;
export const MAX_TIMEOUT_SECONDS = 1800;
const MAX_STEPS = 6;
/** How many words of a command line are named to a person: the program and its script, never the rest. */
const SHOWN_WORDS = 3;

/** The `unitTests` list of the config file. A missing file or list is an empty plan. */
export function readUnitTests(repoRoot: string): UnitTestPlan {
  const plan: UnitTestPlan = { steps: [], errors: [] };
  let json: unknown;
  try {
    json = JSON.parse(fs.readFileSync(path.join(repoRoot, '.testchimp', 'coverage.json'), 'utf8'));
  } catch {
    return plan;
  }
  const list = (json as { unitTests?: unknown } | null)?.unitTests;
  if (list === undefined) return plan;
  if (!Array.isArray(list)) return { steps: [], errors: ['unitTests must be a list.'] };
  if (list.length > MAX_STEPS) plan.errors.push(`unitTests has ${list.length} entries. At most ${MAX_STEPS} are run.`);
  list.slice(0, MAX_STEPS).forEach((entry, at) => {
    const where = `unitTests[${at}]`;
    const e = (entry ?? {}) as Record<string, unknown>;
    const command = e.command;
    if (!Array.isArray(command) || !command.length || !command.every((w) => typeof w === 'string' && w.length > 0)) {
      plan.errors.push(`${where}.command must be a list of words, such as ["npm", "run", "test:coverage"]. It is not run through a shell.`);
      return;
    }
    const cwd = e.cwd === undefined ? '.' : e.cwd;
    const inside =
      typeof cwd === 'string' && !path.isAbsolute(cwd) && !path.relative(repoRoot, path.resolve(repoRoot, cwd)).startsWith('..');
    if (!inside) {
      plan.errors.push(`${where}.cwd must be a folder inside the repo, relative to its root.`);
      return;
    }
    const timeout = e.timeoutSeconds === undefined ? DEFAULT_TIMEOUT_SECONDS : e.timeoutSeconds;
    if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_SECONDS) {
      plan.errors.push(`${where}.timeoutSeconds must be a whole number from 1 to ${MAX_TIMEOUT_SECONDS}.`);
      return;
    }
    plan.steps.push({
      component: typeof e.component === 'string' ? e.component : undefined,
      cwd: cwd as string,
      command: command as string[],
      timeoutSeconds: timeout,
    });
  });
  return plan;
}

/** How a step is named to a person. */
export function describeStep(step: UnitTestStep): string {
  const words = step.command.slice(0, SHOWN_WORDS).join(' ');
  const more = step.command.length > SHOWN_WORDS ? ' ...' : '';
  const where = step.cwd === '.' ? '' : ` in ${step.cwd}`;
  return `${step.component ? `${step.component}: ` : ''}${words}${more}${where}`;
}

/** The environment of a unit test command: the caller's own, less every TestChimp and Coverage Chimp setting. */
export function unitTestEnv(inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (!name.startsWith('TESTCHIMP_') && !name.startsWith('COVERAGE_CHIMP_')) env[name] = value;
  }
  // A test runner that watches for changes would never end.
  env.CI = env.CI ?? '1';
  return env;
}

/** Lines git shows as changed or new. Null outside a repo. */
function changedPaths(repoRoot: string): Set<string> | null {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return new Set(out.split('\n').filter(Boolean));
  } catch {
    return null;
  }
}

/**
 * Runs the steps one after the other. A step that fails, cannot start or runs out of time is reported and the rest go
 * on: a failing unit test does not make its coverage report wrong, and the run is still useful without it.
 */
export async function runUnitTests(
  plan: UnitTestPlan,
  repoRoot: string,
  say: (text: string) => void,
  abort?: AbortSignal,
): Promise<UnitTestResult[]> {
  const results: UnitTestResult[] = [];
  const before = changedPaths(repoRoot);
  for (const step of plan.steps) {
    if (abort?.aborted) break;
    say(`\nRunning unit tests (${describeStep(step)}), at most ${step.timeoutSeconds} seconds.\n`);
    const result = await runStep(step, repoRoot, abort);
    results.push(result);
    say(
      result.problem
        ? `Unit tests (${describeStep(step)}) ${result.problem}\n`
        : `Unit tests (${describeStep(step)}) ended with exit code ${result.exitCode} after ${result.seconds} seconds.\n`,
    );
  }
  const after = before && changedPaths(repoRoot);
  if (before && after) {
    const added = [...after].filter((line) => !before.has(line));
    if (added.length) {
      const shown = added.slice(0, 10).map((line) => `  ${line}`).join('\n');
      say(
        `\nThe unit tests left ${added.length} new or changed ${added.length === 1 ? 'file' : 'files'} in the repo, ` +
          `which Coverage Chimp did not ask for. Look at them and keep or remove them yourself:\n${shown}\n`,
      );
    }
  }
  return results;
}

function runStep(step: UnitTestStep, repoRoot: string, abort?: AbortSignal): Promise<UnitTestResult> {
  const started = Date.now();
  const done = (patch: Partial<UnitTestResult>): UnitTestResult => ({
    step,
    exitCode: null,
    timedOut: false,
    seconds: Math.round((Date.now() - started) / 1000),
    ...patch,
  });
  return new Promise((resolve) => {
    const [program, ...args] = step.command as [string, ...string[]];
    const child = spawn(program, args, {
      cwd: path.resolve(repoRoot, step.cwd),
      env: unitTestEnv(),
      // The output is for the person: stdout goes to stderr, where the run's own messages go.
      stdio: ['ignore', process.stderr, process.stderr],
      detached: true,
    });
    let timedOut = false;
    const stop = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop('SIGTERM');
      setTimeout(() => stop('SIGKILL'), 10_000).unref();
    }, step.timeoutSeconds * 1000);
    const onAbort = () => stop('SIGTERM');
    abort?.addEventListener('abort', onAbort, { once: true });
    const finish = (result: UnitTestResult) => {
      clearTimeout(timer);
      abort?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    child.on('error', (error) =>
      finish(done({ problem: `could not start (${(error as NodeJS.ErrnoException).code ?? 'error'}).` })),
    );
    child.on('close', (code, signal) => {
      if (timedOut) return finish(done({ timedOut: true, problem: `was stopped after ${step.timeoutSeconds} seconds.` }));
      if (signal) return finish(done({ problem: `was stopped by ${signal}.` }));
      finish(done({ exitCode: code }));
    });
  });
}
