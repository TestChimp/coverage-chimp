#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CliError } from './errors.js';
import { runSuite, type RunResult } from './run/lifecycle.js';
import { defaultRunsDir } from './run/runDir.js';

const USAGE = `Usage: coverage-chimp run --tests <folder with the Playwright config> [--json] [-- <playwright args>]
  --inspect <app port>:<inspector port>  measure the Node server on that port (repeat for more servers)
  --python <path>                        the Python that has coverage.py
  --next-browser-maps                    browser source maps for a "next build" inside the run`;

interface Command {
  testsDir: string;
  runDir: string;
  playwrightArgs: string[];
  json: boolean;
  inspect: { appPort: number; inspectorPort: number }[];
  python?: string;
  nextBrowserMaps: boolean;
}

function parse(argv: string[]): Command {
  const split = argv.indexOf('--');
  const own = split < 0 ? argv : argv.slice(0, split);
  let parsed;
  try {
    parsed = parseArgs({
      args: own,
      allowPositionals: true,
      options: {
        tests: { type: 'string' },
        'run-dir': { type: 'string' },
        json: { type: 'boolean' },
        inspect: { type: 'string', multiple: true },
        python: { type: 'string' },
        'next-browser-maps': { type: 'boolean' },
      },
    });
  } catch (error) {
    throw new CliError(`${(error as Error).message}\n${USAGE}`, 2);
  }
  const { values, positionals } = parsed;
  if (positionals.join(' ') !== 'run' || !values.tests) throw new CliError(USAGE, 2);
  return {
    testsDir: values.tests,
    runDir: values['run-dir'] ?? defaultRunDir(),
    playwrightArgs: split < 0 ? [] : argv.slice(split + 1),
    json: !!values.json,
    inspect: (values.inspect ?? []).map(parseInspect),
    python: values.python,
    nextBrowserMaps: !!values['next-browser-maps'],
  };
}

function parseInspect(value: string): { appPort: number; inspectorPort: number } {
  const [, appPort, inspectorPort] = /^(\d{1,5}):(\d{1,5})$/.exec(value) ?? [];
  if (!appPort) throw new CliError(`--inspect needs <app port>:<inspector port>, not "${value}".\n${USAGE}`, 2);
  return { appPort: Number(appPort), inspectorPort: Number(inspectorPort) };
}

function defaultRunDir(): string {
  const time = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(defaultRunsDir(), `${time}-${randomBytes(3).toString('hex')}`);
}

/** Why a run has nothing to report, if so. */
function failure(result: RunResult): string | undefined {
  if (result.interrupted) return 'The run was interrupted.';
  if (result.killedBy) {
    return `Playwright was killed by ${result.killedBy} before it finished. The machine may have run out of memory.`;
  }
  if (!result.wrapped) {
    return 'Nothing was measured: our hooks did not load into any test. Check the Playwright output above.';
  }
  if (result.unrecognisedServer) {
    return (
      'Playwright started your web server in a way Coverage Chimp does not recognise, so it was not measured and may ' +
      "have had your project's own TestChimp settings. This Playwright version is not supported yet."
    );
  }
  if (!result.completed) {
    return 'Playwright stopped before it finished its run, so there is no report. Check the Playwright output above.';
  }
  return undefined;
}

async function main(argv: string[]): Promise<number> {
  const split = argv.indexOf('--');
  const json = (split < 0 ? argv : argv.slice(0, split)).includes('--json');
  const report = (value: object) => {
    if (json) process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  if (argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    if (process.platform === 'win32') throw new CliError('Windows is not supported yet.', 1);
    const command = parse(argv);
    const result = await runSuite({ ...command, softStop: true, outputToStderr: command.json });
    const error = failure(result);
    report({
      ok: !error,
      ...(error && { error }),
      runDir: path.resolve(command.runDir),
      batchId: result.batchId,
      playwrightExitCode: result.exitCode,
      interrupted: result.interrupted,
      wrapped: result.wrapped,
      collectors: result.collectors,
      // The log is gone by now unless it was asked for.
      ...(process.env.COVERAGE_CHIMP_KEEP_RAW === '1' && { collectorLog: result.collectorLog }),
    });
    for (const { component, type, reason } of result.collectors) {
      if (reason) process.stderr.write(`\n${component} (${type}) was not measured. ${reason}\n`);
    }
    process.stderr.write(`\n${error ?? 'Run finished.'} Files are in ${path.resolve(command.runDir)}\n`);
    if (result.interrupted) return 130;
    return error ? 1 : 0;
  } catch (error) {
    const known = error instanceof CliError;
    const message = known ? error.message : `Could not run: ${(error as Error).message}`;
    report({ ok: false, error: message });
    process.stderr.write(`${message}\n`);
    return known ? error.exitCode : 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
