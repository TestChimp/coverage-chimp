/**
 * The servers of a run. In every Node process: open the inspector in the server that listens on the app's port. In
 * Playwright's process: keep our settings in what `webServer` starts, read live coverage before a server is killed, and
 * let a server that writes its coverage on exit finish doing so.
 *
 * Only what Playwright itself starts as a `webServer` is ever signalled or changed.
 */
import childProcess = require('node:child_process');
import fs = require('node:fs');
import http = require('node:http');
import net = require('node:net');
import path = require('node:path');
import collectors = require('../run/collectors.js');
import env = require('../run/env.js');
import inspectorClient = require('../run/inspector.js');
import processes = require('../run/processes.js');
import pythonProcesses = require('../run/pythonProcesses.js');

const runDir = process.env.COVERAGE_CHIMP_RUN_DIR;
const settings: Record<string, string> = JSON.parse(process.env[env.SETTINGS_VARIABLE] ?? '{}');
const optionsText = process.env[env.SERVER_OPTIONS_VARIABLE];
const options: env.ServerOptions = optionsText
  ? JSON.parse(optionsText)
  : { inspect: [], endpoints: [], softStop: false, serverEnv: {}, serverEnvRemoved: [], nextBrowserMaps: false };

/** How long a server gets to exit after SIGTERM. */
const STOP_MS = 10_000;

const NEXT_CONFIG = /[\\/]node_modules[\\/]next[\\/]dist[\\/]server[\\/]config-shared\.js$/;

function note(line: string): void {
  try {
    fs.appendFileSync(path.join(runDir!, 'preload.log'), `${process.pid} ${line}\n`);
  } catch {
    // The run folder is gone, for example in a server that outlived the run.
  }
}

/** Tells the CLI something it needs even when the run folder is what failed. */
function tell(route: string, body: object): void {
  const request = http.request(`${settings.TESTCHIMP_INGRESS_URL}${route}`, { method: 'POST' });
  request.on('error', () => {});
  request.on('response', (response) => response.resume());
  request.end(JSON.stringify(body));
}

/**
 * Only a web server counts: a start script may first listen with a plain `net` server to see whether the port is free.
 */
function openInspectors(): void {
  const ports = new Map(options.inspect.map((i) => [i.appPort, i.inspectorPort]));
  if (!ports.size) return;
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (this: net.Server, ...args: any[]) {
    // Loaded only when a server starts to listen, not into every process.
    const https: typeof import('node:https') = require('node:https');
    if (this instanceof http.Server || this instanceof https.Server) this.once('listening', () => openFor(this, ports));
    return listen.apply(this, args as Parameters<typeof listen>);
  } as typeof listen;
}

function openFor(server: net.Server, ports: Map<number, number>): void {
  const address = server.address();
  if (!address || typeof address === 'string') return;
  const inspectorPort = ports.get(address.port);
  if (inspectorPort === undefined) return;
  let opened = false;
  let id: string | undefined;
  try {
    const inspector: typeof import('node:inspector') = require('node:inspector');
    // One may be open already, on the user's own port.
    if (!inspector.url()) inspector.open(inspectorPort, '127.0.0.1');
    const url = inspector.url();
    opened = !!url?.includes(`:${inspectorPort}/`);
    if (opened) {
      id = url!.slice(url!.lastIndexOf('/') + 1);
      letGoOnExit(inspector, inspectorPort);
    }
  } catch {
    // Node was built without an inspector.
  }
  tell(env.INSPECTOR_ROUTE, { appPort: address.port, inspectorPort, opened, id, script: process.argv[1], cwd: process.cwd() });
}

let exitWatched = false;

/**
 * A Node process with a client on its inspector does not exit until the client leaves. A server that exits by itself
 * must do so as it would without us, so the client is dropped, and its coverage is lost.
 */
function letGoOnExit(inspector: typeof import('node:inspector'), port: number): void {
  if (exitWatched) return;
  exitWatched = true;
  process.on('exit', () => {
    note(`inspector-exit ${port}`);
    inspector.close();
  });
}

/** In Playwright's process only. */
function handlePlaywright(): void {
  /** The `webServer` processes, with the command each was started with. */
  const webServers = new Map<number, string>();
  /** The `gracefulShutdown` timeout of each command. */
  const timeouts = new Map<string, number>();
  const seen = { started: 0, unrecognised: false };
  guardServers(webServers, seen);
  redirectConfig();
  const slots = globalThis as any;
  slots[Symbol.for('coverage-chimp.check-servers')] = (config: unknown) => {
    checkStarts(config, seen, timeouts);
    webServers.forEach((_, group) => notePython(group));
  };
  // For a server that is still running when the reporter ends, and so is read then.
  slots[Symbol.for('coverage-chimp.check-inspectors')] = async () => {
    if (coverageIsOn()) await checkedRead(async () => {});
  };
  holdKills(webServers, timeouts);
}

/**
 * Playwright puts the project's `webServer.env` on top of ours, which matters most for a server that is not Node and so
 * never loads this file. Only that start is changed: a process started by the project keeps exactly what it was given.
 */
function guardServers(webServers: Map<number, string>, seen: { started: number; unrecognised: boolean }): void {
  const spawn = childProcess.spawn;
  const own = env.requireOption(__filename);
  childProcess.spawn = function (this: unknown, ...args: any[]) {
    const at = Array.isArray(args[1]) ? 2 : 1;
    const spawnOptions = args[at];
    const start = spawnOptions?.env && spawnOptions.shell ? startedBy() : undefined;
    // Playwright started something through a shell, but not from the function we know for `webServer`.
    if (start === 'unrecognised') seen.unrecognised = true;
    if (start && process.env[env.LIST_VARIABLE]) throw new Error('Coverage Chimp is only listing the tests.');
    if (start !== 'webServer') return spawn.apply(this, args as Parameters<typeof spawn>);
    // Not a spread: inherited properties are part of an environment too.
    const childEnv: NodeJS.ProcessEnv = {};
    for (const name in spawnOptions.env) childEnv[name] = spawnOptions.env[name];
    env.applySettings(childEnv, settings);
    for (const name of options.serverEnvRemoved) delete childEnv[name];
    Object.assign(childEnv, options.serverEnv);
    if (optionsText) childEnv[env.SERVER_OPTIONS_VARIABLE] = optionsText;
    if (!childEnv.NODE_OPTIONS?.includes(own)) {
      childEnv.NODE_OPTIONS = [childEnv.NODE_OPTIONS, own].filter(Boolean).join(' ');
    }
    const command = String(args[0]);
    if (options.pythonPath) {
      const ours = options.pythonPath;
      childEnv.PYTHONPATH = [ours, childEnv.PYTHONPATH].filter(Boolean).join(':');
      // A command that sets PYTHONPATH itself would drop ours. Ours goes in unquoted, so that it cannot end a quote of
      // the command's, and only when it needs no quoting. Otherwise the command is left alone.
      if (/^[A-Za-z0-9_./@%+,=-]+$/.test(ours)) {
        args[0] = command.replace(/(^|[\s;&("'])PYTHONPATH=(?=(\s|$)?)/g, (_, before, empty) =>
          `${before}PYTHONPATH=${ours}${empty === undefined ? ':' : ''}`,
        );
      }
    }
    args[at] = { ...spawnOptions, env: childEnv };
    seen.started++;
    const child = spawn.apply(this, args as Parameters<typeof spawn>);
    if (child.pid) {
      webServers.set(child.pid, command);
      tell(env.SERVER_ROUTE, { pid: child.pid });
    }
    return child;
  } as typeof spawn;
}

function startedBy(): 'webServer' | 'unrecognised' | undefined {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 10;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  if (/\bWebServerPlugin\._startProcess \(.*[\\/]node_modules[\\/]playwright[\\/]lib[\\/]/.test(stack)) return 'webServer';
  const launched = /\blaunchProcess \(.*[\\/]node_modules[\\/]playwright(-core)?[\\/]lib[\\/]/.test(stack);
  return launched ? 'unrecognised' : undefined;
}

/**
 * Called when the tests are about to begin, after every `webServer` was started or reused. A start we did not see means
 * the server got the project's settings unchanged and will be killed before anything is read from it.
 */
function checkStarts(
  config: any,
  seen: { started: number; unrecognised: boolean },
  timeouts: Map<string, number>,
): void {
  // The list of servers is on Playwright's own config object, which the public one carries under a symbol.
  const internal = Object.getOwnPropertySymbols(config ?? {})
    .map((symbol) => config[symbol])
    .find((value) => Array.isArray(value?.webServers));
  const servers: any[] = internal?.webServers ?? (config?.webServer ? [config.webServer] : []);
  for (const { command, gracefulShutdown } of servers) {
    const timeout = gracefulShutdown?.timeout;
    if (timeout > 0) timeouts.set(command, Math.min(timeout, timeouts.get(command) ?? Infinity));
  }
  const missing = servers.length - seen.started;
  const reusable = servers.filter((server) => server.reuseExistingServer).length;
  if (seen.unrecognised || missing > reusable) note('unrecognised-server');
  else if (missing > 0) note('reused-server');
}

const notedPython = new Set<number>();

/**
 * Which Python processes a `webServer` runs, so that one without our hook is known about. Looked at when the tests
 * begin and before the server is stopped.
 */
function notePython(group: number): void {
  if (!options.pythonPath) return;
  const found = processes.pythonMembers(group);
  if (!found) return note('python-unlisted');
  for (const { pid, ancestors, command, cwd, pythonPath } of found) {
    if (notedPython.has(pid)) continue;
    notedPython.add(pid);
    const about = pythonProcesses.describePython(command);
    if (about === 'tool') continue;
    const script = about.script && cwd ? path.resolve(cwd, about.script) : about.script;
    const lostPath = pythonPath !== undefined && !pythonPath.split(':').includes(options.pythonPath!);
    const program = path.basename(command[0]!);
    note(`python ${JSON.stringify({ pid, ancestors, program, runs: about.runs, script, flag: about.flag, lostPath })}`);
  }
}

/** A server's signals, while its coverage is read. */
interface Hold {
  /** The signal Playwright asked for first, and when. */
  first: NodeJS.Signals | number | undefined;
  asked: number;
  /** When it was passed on. */
  released?: number;
  /** A later signal, waiting out the time Playwright left between the two. */
  later?: { signal: NodeJS.Signals | number | undefined };
}

/**
 * Playwright stops `webServer` before the reporter ends, so live coverage is read first. A server that writes its
 * coverage when it exits gets SIGTERM, and SIGKILL only if it is still there after ten seconds.
 *
 * The read never comes out of the server's time to clean up: it may take half of the `gracefulShutdown` timeout, and a
 * SIGKILL that follows comes as long after the signal the server got as Playwright meant it to.
 */
function holdKills(webServers: Map<number, string>, timeouts: Map<string, number>): void {
  const kill = process.kill;
  const holds = new Map<number, Hold>();
  const send = (group: number, signal: NodeJS.Signals | number | undefined) => {
    try {
      if (!options.softStop || signal !== 'SIGKILL') {
        kill.call(process, -group, signal);
        return;
      }
      kill.call(process, -group, 'SIGTERM');
    } catch {
      return; // Already gone.
    }
    note(`soft-stop ${group} ${Date.now()}`);
    const deadline = Date.now() + STOP_MS;
    // Playwright waits for the server to exit, which keeps this process up. If it ends first, the CLI takes over.
    const timer = setInterval(() => {
      if (processes.groupAlive(group)) {
        if (Date.now() < deadline) return;
        if (processes.forceStopGroup(group)) note(`force-killed ${group}`);
      }
      clearInterval(timer);
    }, 100);
  };
  const release = (group: number, hold: Hold) => {
    if (hold.released !== undefined) return;
    hold.released = Date.now();
    send(group, hold.first);
  };

  process.kill = function (pid: number, signal?: NodeJS.Signals | number) {
    const group = -pid;
    const command = webServers.get(group);
    if (command === undefined || signal === 0) return kill.call(process, pid, signal);
    const exiting = !!(process as { _exiting?: boolean })._exiting;
    const hold = holds.get(group);
    if (exiting) {
      // Nothing can be waited for any more.
      holds.delete(group);
      if (hold) release(group, hold);
      send(group, signal);
    } else if (!hold) {
      notePython(group);
      if (!coverageIsOn()) {
        send(group, signal);
        return true;
      }
      const started: Hold = { first: signal, asked: Date.now() };
      holds.set(group, started);
      const timeout = timeouts.get(command);
      const giveUp = setTimeout(() => {
        note(`hold-timeout ${group}`);
        release(group, started);
      }, timeout ? timeout / 2 : STOP_MS);
      checkedRead(readServerCoverage)
        .catch(() => {})
        .finally(() => {
          clearTimeout(giveUp);
          release(group, started);
        });
    } else if (signal !== hold.first) {
      release(group, hold);
      // As long after the signal the server got as this one came after the signal Playwright sent.
      const wait = hold.released! - hold.asked;
      hold.later = { signal };
      setTimeout(() => {
        if (!hold.later) return;
        hold.later = undefined;
        send(group, signal);
      }, wait);
    } else if (hold.released !== undefined) {
      send(group, signal);
    }
    return true;
  };
  process.on('exit', () =>
    holds.forEach((hold, group) => {
      release(group, hold);
      if (hold.later) send(group, hold.later.signal);
    }),
  );
}

/** Reads coverage, and notes who answered on each inspector endpoint just before and just after. */
async function checkedRead(read: () => Promise<void>): Promise<void> {
  const look = () => Promise.all(options.endpoints.map(inspectorClient.inspectorIds));
  const before = await look();
  await read();
  const after = await look();
  options.endpoints.forEach((endpoint, i) => note(`seen ${JSON.stringify({ endpoint, before: before[i], after: after[i] })}`));
}

function coverageIsOn(): boolean {
  const slots = globalThis as any;
  return !!(slots[Symbol.for('testchimp.codeCoverage.activeSession')] ?? slots[Symbol.for('testchimp.codeCoverage.starting')]);
}

async function readServerCoverage(): Promise<void> {
  const runtime = path.dirname(require.resolve('@testchimp/playwright/runtime'));
  await require(path.join(runtime, 'code-coverage', 'active.js')).collectServerCoverageNow();
}

/**
 * Changes to `.testchimp/coverage.json` as the reporter reads it. The file is never written.
 * - coverage.py data goes to the run folder.
 * - Collectors we do not support are left out, so that nothing touches their folders.
 */
function redirectConfig(): void {
  const read = fs.readFileSync;
  fs.readFileSync = function (this: unknown, file: any, ...rest: any[]) {
    const content = (read as any).call(this, file, ...rest);
    if (!/[\\/]\.testchimp[\\/]coverage\.json$/.test(String(file))) return content;
    try {
      const config = JSON.parse(String(content));
      for (const component of config.components) {
        // The reporter deletes old data files of collectors it expects to fill. We cannot fill these.
        component.collectors = (component.collectors ?? []).filter((c: any) => !collectors.isUnsupported(c));
        for (const collector of component.collectors) {
          if (collector.type === 'coverage-py' && !collector.container && options.pythonDataDir) {
            collector.dataDir = options.pythonDataDir;
          }
        }
      }
      const text = JSON.stringify(config);
      return typeof content === 'string' ? text : Buffer.from(text);
    } catch {
      return content; // Not a config we understand. The reporter says so.
    }
  } as typeof fs.readFileSync;
}

/**
 * For a `next build` that runs inside the measured run: browser source maps, by changing Next's default config in
 * memory. A `next.config` that sets the option itself wins.
 */
function nextBrowserMaps(filename: string, exports: any): any {
  if (!options.nextBrowserMaps || !NEXT_CONFIG.test(filename)) return exports;
  const defaults = exports?.defaultConfig;
  if (typeof defaults?.productionBrowserSourceMaps !== 'boolean') {
    process.stderr.write(
      'coverage-chimp: this Next.js version has an unexpected shape, so browser source maps were not turned on.\n',
    );
    return exports;
  }
  const patched = { ...defaults, productionBrowserSourceMaps: true };
  // A copy, because the exports cannot be redefined.
  const copy = {};
  for (const name of Object.getOwnPropertyNames(exports)) {
    Object.defineProperty(copy, name, {
      enumerable: true,
      get: () => (name === 'defaultConfig' ? patched : exports[name]),
    });
  }
  return copy;
}

export = { openInspectors, handlePlaywright, nextBrowserMaps, note };
