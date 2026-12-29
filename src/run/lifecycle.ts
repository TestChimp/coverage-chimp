/** One measured run: collector up, Playwright to the end, collector down, raw data deleted. */
import { edge } from '../check/redact.js';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError } from '../errors.js';
import { judgeApiCapture, type ApiCapture } from './apiCapture.js';
import { startCollector, type Collector } from './collector.js';
import { collectorResults, parseEndpoint, type CollectorResult, type Seen } from './collectors.js';
import { collectPython, judgePython, readProject, pythonNotes, writePythonSettings, type Project, type PythonSettings } from './deferred.js';
import { childEnv, SERVER_OPTIONS_VARIABLE, type ServerOptions } from './env.js';
import { listening } from './listening.js';
import { userServer, type UserServer } from './owner.js';
import { findPlaywright, startPlaywright } from './playwright.js';
import { forceStopGroup, groupAlive, startTime, stopPlaywright, stopServer } from './processes.js';
import { copyCachedTools, prepareRunDir, removeRawData } from './runDir.js';

export interface RunOptions {
  testsDir: string;
  runDir: string;
  playwrightArgs: string[];
  /** The Node server that listens on `appPort` opens its inspector on `inspectorPort`. */
  inspect: { appPort: number; inspectorPort: number }[];
  /** Why no app port is known for an inspector port, when one was looked for. */
  noPort?: Map<number, string>;
  /** Inspector ports whose app port was worked out, and so has to be confirmed by what runs there. */
  workedOut?: Set<number>;
  /**
   * Stop servers with SIGTERM, and SIGKILL ten seconds later, when a collector only gets its data as the server exits.
   */
  softStop: boolean;
  /** Turn on browser source maps in a `next build` that runs inside the run. */
  nextBrowserMaps?: boolean;
  /** The Python that has coverage.py, to read what a Python server wrote. */
  python?: string;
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
  /** One per collector in `.testchimp/coverage.json`. */
  collectors: CollectorResult[];
  /** Playwright started a `webServer` in a way we do not know, so we could neither clean it nor read it. */
  unrecognisedServer: boolean;
  /** Whether the API calls in the log can be reported. */
  apiCapture: ApiCapture;
  collectorLog: string;
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;

/** A second signal within this time is the same Ctrl+C, passed on twice. */
const SAME_SIGNAL_MS = 500;

/** How long a server gets to exit after SIGTERM, as in the preload. */
const STOP_MS = 10_000;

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
  /** When the first signal came, or 0. */
  let interrupted = 0;
  /** Aborted by the first signal, and by the second one. */
  const interrupt = new AbortController();
  const force = new AbortController();
  const stop = () => {
    if (!interrupted) {
      interrupted = Date.now();
      interrupt.abort();
      // As Ctrl+C, so Playwright can finish its reports.
      if (running) signalInterrupt(child!.pid!);
    } else if (Date.now() - interrupted > SAME_SIGNAL_MS && !force.signal.aborted) {
      force.abort();
      stopProcesses();
    }
  };
  /** Groups already seen to the end, whose number may since belong to someone else. */
  const settled = new Set<number>();
  /** The servers the preload asked to stop politely, and when. */
  const softStopped = () =>
    matches(preloadLog, /^\d+ soft-stop (\d+) (\d+)$/gm)
      .map(([, group, since]) => ({ group: Number(group), since: Number(since) }))
      .filter(({ group }) => servers.has(group) && !settled.has(group));
  // Synchronous, because they also run when the process is going down with an error.
  const stopProcesses = () => {
    const unclean = !!child && !clean;
    clean ||= unclean;
    everyStep([
      ...(unclean ? [() => stopPlaywright(child!.pid!)] : []),
      // Playwright meant to kill these, even though the process that led each may be gone.
      () => softStopped().forEach(({ group }) => forceStopGroup(group)),
      ...(unclean ? [...servers].map(([pid, started]) => () => stopServer(pid, started)) : []),
    ]);
  };
  const removeRaw = () => {
    removeRawData(runDir);
    if (python?.tempDir) fs.rmSync(python.tempDir, { recursive: true, force: true });
  };
  const abandon = () => everyStep([stopProcesses, ...(keepRaw ? [] : [removeRaw])]);
  let fail!: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => (fail = reject));
  failure.catch(() => {});

  for (const signal of SIGNALS) process.on(signal, stop);
  process.on('exit', abandon);
  let collector: Collector | undefined;
  let python: PythonSettings | undefined;
  try {
    collector = await startCollector(collectorLog, {
      onFailure: fail,
      onServer: (pid) => servers.set(pid, startTime(pid)),
    });
    copyCachedTools(runDir);
    const project = await readProject(testsDir);
    python = project && writePythonSettings(runDir, project, options.python);
    const busyPorts = new Set<number>();
    for (const { appPort } of options.inspect) if (await listening(appPort)) busyPorts.add(appPort);
    const endpoints = nodeEndpoints(project);
    const userServers = await findUserServers(options.inspect, busyPorts, endpoints);
    const run = { runDir, batchId, collectorUrl: collector.url };
    const env = childEnv({ ...run, preload: beside('preload.cjs'), reporter: beside('reporter.cjs') });
    const serverOptions: ServerOptions = {
      inspect: options.inspect,
      endpoints,
      pythonPath: python?.hookDir,
      softStop: options.softStop && !!python,
      serverEnv: python?.serverEnv ?? {},
      serverEnvRemoved: python?.serverEnvRemoved ?? [],
      pythonDataDir: python?.dataDir,
      nextBrowserMaps: !!options.nextBrowserMaps,
    };
    env[SERVER_OPTIONS_VARIABLE] = JSON.stringify(serverOptions);
    // Playwright empties its output folder when it starts, so give it one outside the repo.
    const args = [`--output=${path.join(runDir, 'test-results')}`, ...options.playwrightArgs];
    if (interrupted) throw new CliError('The run was interrupted before it started.', 130);
    child = startPlaywright(playwright, { testsDir, args, env, outputToStderr: !!options.outputToStderr });
    running = true;
    const end = await Promise.race([ended(child), failure]);
    running = false;
    const completed = collector.completed();
    clean ||= completed && !end.killedBy;

    // A server that was asked to stop may still be writing its data.
    let killed = logged(preloadLog, /^\d+ force-killed /m);
    for (const { group, since } of softStopped()) {
      while (groupAlive(group) && Date.now() < since + STOP_MS && !force.signal.aborted) await sleep(100);
      killed = forceStopGroup(group) || killed;
      settled.add(group);
    }
    const stillRunning = () => [...servers.keys()].some(groupAlive);
    const notes = python && pythonNotes(python);
    const unsaved = !!notes?.unsaved;
    const pythonCutShort = !unsaved ? undefined : killed ? 'killed' : stillRunning() ? 'running' : 'unsaved';

    const finished = completed && !end.killedBy && !interrupted;
    const problems =
      project && python && finished
        ? await collectPython({ run, project, settings: python, signal: interrupt.signal })
        : new Map<string, string>();

    const pythonSeen = matches(preloadLog, /^\d+ python (\{.*\})$/gm).map(([, json]) => JSON.parse(json!));
    const listedAll = !logged(preloadLog, /^\d+ python-unlisted$/m);
    const judged = project && python ? judgePython(project, python, pythonSeen, listedAll) : undefined;

    const result: RunResult = {
      ...end,
      interrupted: !!interrupted,
      batchId,
      wrapped: logged(preloadLog, /^\d+ wrapped in worker /m),
      completed,
      unrecognisedServer: logged(preloadLog, /^\d+ unrecognised-server$/m),
      collectors: collectorResults(project, {
        inspect: options.inspect,
        noPort: options.noPort,
        busyPorts,
        workedOut: options.workedOut,
        inspectors: collector.inspectors().map((r) => ({ ...r, script: realPath(r.script, r.cwd), cwd: realPath(r.cwd) })),
        userServers,
        seen: matches(preloadLog, /^\d+ seen (\{.*\})$/gm).map(([, json]) => JSON.parse(json!) as Seen),
        exited: new Set(matches(preloadLog, /^\d+ inspector-exit (\d+)$/gm).map(([, port]) => Number(port))),
        holdTimedOut: logged(preloadLog, /^\d+ hold-timeout /m),
        closed: collector.closed(),
        serverCodeRan: collector.serverCodeRan(),
        pythonCutShort,
        pythonHooked: !!notes?.processes.length,
        python: judged,
        problems,
        jacocoRefused: logged(preloadLog, /^\d+ refused download /m),
      }),
      apiCapture: judgeApiCapture(matches(preloadLog, /^\d+ api-capture (\{.*\})$/gm).map(([, json]) => JSON.parse(json!))),
      collectorLog,
    };
    await options.consume?.(result);
    result.interrupted = !!interrupted;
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

function nodeEndpoints(project: Project | undefined): string[] {
  const collectors = (project?.config.components ?? []).flatMap((c) => c.collectors);
  return [...new Set(collectors.flatMap((c) => (c.type === 'node-inspector' ? c.endpoints : [])))];
}

/** The inspector ids of servers that were running before the run and can be shown to be the app, by inspector port. */
async function findUserServers(
  inspect: RunOptions['inspect'],
  busyPorts: Set<number>,
  endpoints: string[],
): Promise<Map<number, UserServer>> {
  const found = new Map<number, UserServer>();
  for (const { appPort, inspectorPort } of inspect) {
    if (!busyPorts.has(appPort)) continue;
    for (const endpoint of endpoints) {
      if (parseEndpoint(endpoint)?.port !== inspectorPort) continue;
      const server = await userServer(appPort, endpoint);
      if (server) {
        const cwd = realPath(server.cwd);
        found.set(inspectorPort, { id: server.id, cwd, script: realPath(server.script, cwd) });
      }
    }
  }
  return found;
}

/** With links resolved, as far as the file is there. */
function realPath(file: string | undefined, from = '/'): string | undefined {
  if (file === undefined) return undefined;
  const absolute = path.resolve(from, file);
  try {
    return fs.realpathSync(absolute);
  } catch {
    return absolute;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Cleaning up goes on when one step of it fails. */
function everyStep(steps: (() => void)[]): void {
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      process.stderr.write(edge().text(`Could not clean up: ${(error as Error).message}\n`));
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
  return line.test(readText(preloadLog));
}

function matches(preloadLog: string, line: RegExp): RegExpExecArray[] {
  return [...readText(preloadLog).matchAll(line)];
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
