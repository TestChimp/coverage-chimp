#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildBundle, type Built, type RawTest } from './bundle/build.js';
import { counts, summary } from './bundle/summary.js';
import { lastPass, lastPassOver } from './bundle/scrub.js';
import { serialize } from './bundle/validate.js';
import { appOrigins } from './api/strip.js';
import { check } from './check/index.js';
import { listTests } from './check/list.js';
import { describe } from './check/print.js';
import { edge } from './check/redact.js';
import { CliError } from './errors.js';
import { readUnitTests, runUnitTests } from './run/unitTests.js';
import { runSuite, type RunResult } from './run/lifecycle.js';
import { findPlaywright } from './run/playwright.js';
import { selection } from './run/selection.js';
import { defaultRunsDir, prepareRunDir, removeOldRuns } from './run/runDir.js';
import { chooseRun, deleteReport, upload } from './upload.js';

const USAGE = `Usage: coverage-chimp check --tests <folder with the Playwright config> [--json] [-- <playwright args>]
       coverage-chimp run --tests <folder with the Playwright config> [--json] [-- <playwright args>]
       coverage-chimp upload [<run folder>] [--email <address>] [--yes] [--json]
       coverage-chimp delete <report id> [--json]
check looks over the project without starting servers or running tests. run measures one run of the suite.
upload sends the report of a run, the latest one if none is named, after you say yes. delete removes it again.
The report is private: the sign-in link is emailed to the address you give with --email, in COVERAGE_CHIMP_EMAIL, or
at the prompt in a terminal. --yes needs the run folder to be named and the address to be given.
  --no-unit-tests                        do not run the unit tests listed under unitTests in the config first
  --allow-remote                         go ahead although the tests run against another machine
  --inspect <app port>:<inspector port>  only if check cannot work out a server's port (repeat for more servers)
  --python <path>                        the Python that has coverage.py
  --api-origin <url>                     an address of your API, if not the app's own (repeat for more)
  --next-browser-maps                    browser source maps for a "next build" inside the run`;

/** `upload` and `delete`, which need no project. */
async function share(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  // Not through `edge`, which would cut the links short. Everything shown is ours or was checked.
  const say = (text: string) => void (json ? process.stderr : process.stdout).write(text);
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: argv, allowPositionals: true, options: { yes: { type: 'boolean' }, json: { type: 'boolean' }, email: { type: 'string' } } });
    } catch (error) {
      throw new CliError(`${(error as Error).message}\n${USAGE}`, 2);
    }
    const [name, target, ...rest] = parsed.positionals;
    if (rest.length || (name === 'delete' && !target)) throw new CliError(USAGE, 2);
    if (name === 'delete') {
      await deleteReport(target!, say);
      say('The report is deleted.\n');
      if (json) process.stdout.write(`${JSON.stringify({ ok: true, id: target })}\n`);
    } else {
      const uploaded = await upload(chooseRun(target, !!parsed.values.yes), {
        yes: !!parsed.values.yes,
        say,
        email: parsed.values.email,
      });
      const mailed = uploaded.email.sent
        ? `We emailed the sign-in link to ${uploaded.email.maskedTo}. Open the report link any time and enter your email to get a code.`
        : 'We could not send the email. Open the report link and enter your email to get a code.';
      // The delete link is a secret, so it is never printed. Delete is on the report page, or
      // `coverage-chimp delete <id>` uses the token kept in the run folder (mode 0600).
      const { delete: _deleteLink, ...publicFields } = uploaded;
      say(`\nReport:  ${uploaded.report}\n${mailed}\nTo delete it: use Delete on the report page.\n`);
      if (json) process.stdout.write(`${JSON.stringify({ ok: true, ...publicFields })}\n`);
    }
    return 0;
  } catch (error) {
    const known = error instanceof CliError;
    const message = known ? error.message : `It did not work: ${(error as Error).message.slice(0, 500)}`;
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.stderr.write(`${message}\n`);
    return known ? error.exitCode : 1;
  }
}

interface Command {
  name: 'check' | 'run';
  allowRemote: boolean;
  testsDir: string;
  runDir: string;
  playwrightArgs: string[];
  json: boolean;
  inspect: { appPort: number; inspectorPort: number }[];
  python?: string;
  apiOrigins: string[];
  nextBrowserMaps: boolean;
  unitTests: boolean;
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
        'api-origin': { type: 'string', multiple: true },
        'next-browser-maps': { type: 'boolean' },
        'no-unit-tests': { type: 'boolean' },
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
    apiOrigins: (values['api-origin'] ?? []).map(parseApiOrigin),
    nextBrowserMaps: !!values['next-browser-maps'],
    unitTests: !values['no-unit-tests'],
  };
}

function parseInspect(value: string): { appPort: number; inspectorPort: number } {
  const [, appPort, inspectorPort] = /^(\d{1,5}):(\d{1,5})$/.exec(value) ?? [];
  if (!appPort) throw new CliError(`--inspect needs <app port>:<inspector port>, not "${value}".\n${USAGE}`, 2);
  return { appPort: Number(appPort), inspectorPort: Number(inspectorPort) };
}

function parseApiOrigin(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || !url.hostname) {
    throw new CliError(`--api-origin needs an address such as http://localhost:8000, not "${value}".\n${USAGE}`, 2);
  }
  return url.origin;
}

function defaultRunDir(): string {
  const time = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(defaultRunsDir(), `${time}-${randomBytes(3).toString('hex')}`);
}

/** Ours, from the package.json next to the built CLI. */
function version(): string {
  return (JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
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
  if (argv[0] === 'upload' || argv[0] === 'delete') return share(argv);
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
    // Refused here, before anything is deleted or written, if it is in the repo or not ours.
    prepareRunDir(command.runDir, checked.testsDir);
    removeOldRuns();
    let built: Built | undefined;
    const bundleFile = path.join(path.resolve(command.runDir), 'bundle.json');
    // A bundle of an earlier run in this folder must not be taken for this one's.
    fs.rmSync(bundleFile, { force: true });
    let notMeasured: string | undefined;
    const { subset, configArgs } = selection(command.playwrightArgs);
    // `check` listed what the arguments select. For a part of the suite, list the whole of it too.
    const wholeSuite = subset
      ? ((await listTests(checked.testsDir, findPlaywright(checked.testsDir), configArgs)).tests ?? 0)
      : undefined;
    const consume = async (result: RunResult) => {
      if (failure(result)) return;
      const tests = JSON.parse(fs.readFileSync(path.join(path.resolve(command.runDir), 'tests.json'), 'utf8')) as RawTest[];
      const found = await buildBundle({
        repo: checked.repoRoot,
        collectorLog: result.collectorLog,
        tests,
        collectors: result.collectors,
        apiCapture: result.apiCapture,
        // A server that is measured is the app too, such as an API that the tests also call directly.
        origins: [
          ...appOrigins(checked),
          ...inspect.map(({ appPort }) => `http://127.0.0.1:${appPort}`),
          ...command.apiOrigins,
        ],
        blindSpots: checked.blindSpots,
        cliVersion: version(),
        createdAt: new Date().toISOString(),
        wholeSuite,
      });
      const { components, api } = found.bundle;
      if (!components.some((c) => c.status === 'measured') && !api.calls.length) {
        const reasons = [...components.map((c) => `${c.name}: ${c.reason}`), api.reason ?? 'No API call was captured.'];
        const elsewhere = found.otherOrigins ? ` API calls went to: ${found.otherOrigins.join(', ')}.` : '';
        notMeasured = `Nothing was measured, so there is no report. ${reasons.join(' ')}${elsewhere}`;
        return;
      }
      const text = serialize(found.bundle);
      fs.writeFileSync(bundleFile, text, { mode: 0o600 });
      // The summary is of what was written. The notes are not in the file and go through the same pass.
      built = { ...found, bundle: JSON.parse(text), notes: lastPassOver(found.notes) };
    };
    // The project's own unit tests first, so that their coverage reports are newer than the code. Never before the
    // checks above, and not at all when they are turned off.
    if (command.unitTests) {
      const plan = readUnitTests(checked.repoRoot);
      if (plan.steps.length) await runUnitTests(plan, checked.repoRoot, say);
    }
    const result = await runSuite({ ...command, inspect, noPort, workedOut, softStop: true, outputToStderr: command.json, consume });
    const found = failure(result) ?? notMeasured;
    const error = found && lastPass(found);
    // What a collector or the capture says can quote the project's paths and addresses.
    const collectors = lastPassOver(result.collectors);
    const apiCapture = lastPassOver(result.apiCapture);
    out.value({ runDir: path.resolve(command.runDir), batchId: result.batchId, collectorLog: result.collectorLog });
    report({
      ok: !error,
      ...(error && { error }),
      runDir: path.resolve(command.runDir),
      batchId: result.batchId,
      playwrightExitCode: result.exitCode,
      interrupted: result.interrupted,
      wrapped: result.wrapped,
      collectors,
      apiCapture,
      ...(built && !error && { bundle: bundleFile, summary: counts(built) }),
      warnings: lastPassOver(checked.urlWarnings),
      inspectors: lastPassOver(inspectors),
      // The log is gone by now unless it was asked for.
      ...(process.env.COVERAGE_CHIMP_KEEP_RAW === '1' && { collectorLog: result.collectorLog }),
    });
    for (const { component, type, reason, note } of collectors) {
      if (reason) say(`\n${component} (${type}) was not measured. ${reason}\n`);
      if (note) say(`\nNote on ${component} (${type}): ${note}\n`);
    }
    if (apiCapture.status !== 'measured') say(`\nAPI calls were not measured. ${apiCapture.reason}\n`);
    say(`\n${error ?? 'Run finished.'} Files are in ${path.resolve(command.runDir)}\n`);
    if (built && !error && !result.interrupted) {
      const argument = path.resolve(command.runDir);
      const text = out.text(summary(built, bundleFile, /\s/.test(argument) ? `"${argument}"` : argument));
      (command.json ? process.stderr : process.stdout).write(text);
    }
    if (result.interrupted) return 130;
    return error ? 1 : 0;
  } catch (error) {
    const known = error instanceof CliError;
    const message = known ? error.message : `Could not run: ${(error as Error).message.slice(0, 2000)}`;
    report({ ok: false, error: lastPass(message) });
    say(`${lastPass(message)}\n`);
    return known ? error.exitCode : 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
