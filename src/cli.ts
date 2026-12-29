#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { check } from './check/index.js';
import { describe } from './check/print.js';
import { edge } from './check/redact.js';
import { CliError } from './errors.js';
import { runSuite, type RunResult } from './run/lifecycle.js';
import { defaultRunsDir } from './run/runDir.js';

const USAGE = `Usage: coverage-chimp check --tests <folder with the Playwright config> [--json] [-- <playwright args>]
       coverage-chimp run --tests <folder with the Playwright config> [--json] [-- <playwright args>]
check looks over the project without starting servers or running tests. run measures one run of the suite.
  --allow-remote                         go ahead although the tests run against another machine
  --inspect <app port>:<inspector port>  only if check cannot work out a server's port (repeat for more servers)
  --python <path>                        the Python that has coverage.py
  --next-browser-maps                    browser source maps for a "next build" inside the run`;

interface Command {
  name: 'check' | 'run';
  allowRemote: boolean;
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
        'allow-remote': { type: 'boolean' },
      },
    });
  } catch (error) {
    throw new CliError(`${(error as Error).message}\n${USAGE}`, 2);
  }
  const { values, positionals } = parsed;
  const name = positionals.join(' ');
  if ((name !== 'run' && name !== 'check') || !values.tests) throw new CliError(USAGE, 2);
  return {
    name,
    allowRemote: !!values['allow-remote'],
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
  // Everything said after this passes through `out`; only the fixed usage text does not.
  const out = edge();
  const report = (value: object) => {
    if (json) process.stdout.write(`${JSON.stringify(out.value(value))}\n`);
  };
  const say = (text: string) => process.stderr.write(out.text(text));
  if (argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    if (process.platform === 'win32') throw new CliError('Windows is not supported yet.', 1);
    const command = parse(argv);
    const checked = await check(command.testsDir, { ...command, forRun: command.name === 'run' });
    if (command.name === 'check') {
      report(checked);
      if (!command.json) process.stdout.write(out.text(describe(out.value(checked))));
      return checked.ok ? 0 : 1;
    }
    out.value(checked);
    for (const warning of checked.urlWarnings) say(`${warning}\n`);
    const [problem] = checked.problems;
    if (problem) throw new CliError(checked.problems.map((p) => p.message).join('\n'), problem.exitCode);
    // What was typed wins over what was worked out, for the same app or inspector port.
    const inspect = [
      ...command.inspect,
      ...checked.inspect.filter(
        (found) => !command.inspect.some((i) => i.appPort === found.appPort || i.inspectorPort === found.inspectorPort),
      ),
    ];
    const component = (port: number) =>
      [...checked.inspect, ...checked.inspectUnresolved].find((i) => i.inspectorPort === port)?.component;
    const inspectors = inspect.map(({ appPort, inspectorPort }) => {
      const found = checked.inspect.find((i) => i.appPort === appPort && i.inspectorPort === inspectorPort);
      const given = command.inspect.some((i) => i.appPort === appPort && i.inspectorPort === inspectorPort);
      const from = given ? '--inspect' : found?.running ? 'running-app' : 'config';
      return { component: component(inspectorPort), appPort, inspectorPort, from };
    });
    const how = { '--inspect': 'given with --inspect', 'running-app': 'the app already running', config: 'worked out from the config' };
    for (const i of inspectors) {
      const whose = i.component ? `${i.component}, ` : '';
      say(`Inspector: ${whose}app port ${i.appPort}, inspector port ${i.inspectorPort} (${how[i.from as keyof typeof how]}).\n`);
    }
    const workedOut = new Set(inspectors.filter((i) => i.from !== '--inspect').map((i) => i.inspectorPort));
    const noPort = new Map(checked.inspectUnresolved.flatMap((u) => (u.inspectorPort ? [[u.inspectorPort, u.reason]] : [])));
    const result = await runSuite({ ...command, inspect, noPort, workedOut, softStop: true, outputToStderr: command.json });
    const error = failure(result);
    out.value({ runDir: path.resolve(command.runDir), batchId: result.batchId, collectorLog: result.collectorLog });
    report({
      ok: !error,
      ...(error && { error }),
      runDir: path.resolve(command.runDir),
      batchId: result.batchId,
      playwrightExitCode: result.exitCode,
      interrupted: result.interrupted,
      wrapped: result.wrapped,
      collectors: result.collectors,
      apiCapture: result.apiCapture,
      warnings: checked.urlWarnings,
      inspectors,
      // The log is gone by now unless it was asked for.
      ...(process.env.COVERAGE_CHIMP_KEEP_RAW === '1' && { collectorLog: result.collectorLog }),
    });
    for (const { component, type, reason, note } of result.collectors) {
      if (reason) say(`\n${component} (${type}) was not measured. ${reason}\n`);
      if (note) say(`\nNote on ${component} (${type}): ${note}\n`);
    }
    if (result.apiCapture.status !== 'measured') say(`\nAPI calls were not measured. ${result.apiCapture.reason}\n`);
    say(`\n${error ?? 'Run finished.'} Files are in ${path.resolve(command.runDir)}\n`);
    if (result.interrupted) return 130;
    return error ? 1 : 0;
  } catch (error) {
    const known = error instanceof CliError;
    const message = known ? error.message : `Could not run: ${(error as Error).message.slice(0, 2000)}`;
    report({ ok: false, error: message });
    say(`${message}\n`);
    return known ? error.exitCode : 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
