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
import env = require('../run/env.js');
import processes = require('../run/processes.js');

const runDir = process.env.COVERAGE_CHIMP_RUN_DIR;
const settings: Record<string, string> = JSON.parse(process.env[env.SETTINGS_VARIABLE] ?? '{}');
const optionsText = process.env[env.SERVER_OPTIONS_VARIABLE];
const options: env.ServerOptions = optionsText
  ? JSON.parse(optionsText)
  : { inspect: [], softStop: false, serverEnv: {}, serverEnvRemoved: [], nextBrowserMaps: false };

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
  try {
    const inspector: typeof import('node:inspector') = require('node:inspector');
    // One may be open already, on the user's own port.
    if (!inspector.url()) inspector.open(inspectorPort, '127.0.0.1');
    opened = !!inspector.url()?.includes(`:${inspectorPort}/`);
  } catch {
    // Node was built without an inspector.
  }
  tell(env.INSPECTOR_ROUTE, { appPort: address.port, inspectorPort, opened });
}

/** In Playwright's process only. */
function handlePlaywright(): void {
  const webServers = new Set<number>();
  const seen = { started: 0, unrecognised: false };
  guardServers(webServers, seen);
  holdKills(webServers);
  redirectConfig();
  (globalThis as any)[Symbol.for('coverage-chimp.check-servers')] = (config: unknown) => checkStarts(config, seen);
}

/**
 * Playwright puts the project's `webServer.env` on top of ours, which matters most for a server that is not Node and so
 * never loads this file. Only that start is changed: a process started by the project keeps exactly what it was given.
 */
function guardServers(webServers: Set<number>, seen: { started: number; unrecognised: boolean }): void {
  const spawn = childProcess.spawn;
  const own = env.requireOption(__filename);
  childProcess.spawn = function (this: unknown, ...args: any[]) {
    const at = Array.isArray(args[1]) ? 2 : 1;
    const spawnOptions = args[at];
    const start = spawnOptions?.env && spawnOptions.shell ? startedBy() : undefined;
    // Playwright started something through a shell, but not from the function we know for `webServer`.
    if (start === 'unrecognised') seen.unrecognised = true;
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
    args[at] = { ...spawnOptions, env: childEnv };
    seen.started++;
    const child = spawn.apply(this, args as Parameters<typeof spawn>);
    if (child.pid) {
      webServers.add(child.pid);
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
function checkStarts(config: any, seen: { started: number; unrecognised: boolean }): void {
  // The list of servers is on Playwright's own config object, which the public one carries under a symbol.
  const internal = Object.getOwnPropertySymbols(config ?? {})
    .map((symbol) => config[symbol])
    .find((value) => Array.isArray(value?.webServers));
  const servers: any[] = internal?.webServers ?? (config?.webServer ? [config.webServer] : []);
  const missing = servers.length - seen.started;
  const reusable = servers.filter((server) => server.reuseExistingServer).length;
  if (seen.unrecognised || missing > reusable) note('unrecognised-server');
  else if (missing > 0) note('reused-server');
}

/**
 * Playwright stops `webServer` before the reporter ends, so live coverage is read first. A server that writes its
 * coverage when it exits gets SIGTERM, and SIGKILL only if it is still there after ten seconds.
 */
function holdKills(webServers: Set<number>): void {
  const kill = process.kill;
  /** Groups whose signal waits for the live coverage to be read. */
  const held = new Map<number, NodeJS.Signals | number | undefined>();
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
        const killed = processes.forceStopGroup(group);
        if (killed) note(`force-killed ${group}${killed.python ? ' python' : ''}`);
      }
      clearInterval(timer);
    }, 100);
  };

  process.kill = function (pid: number, signal?: NodeJS.Signals | number) {
    const group = -pid;
    if (!webServers.has(group) || signal === 0) return kill.call(process, pid, signal);
    const exiting = !!(process as { _exiting?: boolean })._exiting;
    // Playwright repeats itself when its own `gracefulShutdown` timeout is short: the read still comes first.
    if (held.has(group) && !exiting) {
      held.set(group, signal);
    } else if (!held.delete(group) && !exiting && coverageIsOn()) {
      held.set(group, signal);
      readServerCoverage().finally(() => {
        const last = held.get(group);
        if (held.delete(group)) send(group, last);
      });
    } else {
      send(group, signal);
    }
    return true;
  };
  process.on('exit', () => held.forEach((signal, group) => send(group, signal)));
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
 * - Next.js `output: 'standalone'` runs from a copy of the build, so map it back to the repo.
 * - coverage.py data goes to the run folder.
 */
function redirectConfig(): void {
  const read = fs.readFileSync;
  fs.readFileSync = function (this: unknown, file: any, ...rest: any[]) {
    const content = (read as any).call(this, file, ...rest);
    if (!/[\\/]\.testchimp[\\/]coverage\.json$/.test(String(file))) return content;
    try {
      const root = path.dirname(path.dirname(String(file)));
      const standalone = path.join(root, '.next', 'standalone');
      const config = JSON.parse(String(content));
      for (const component of config.components) {
        for (const collector of component.collectors ?? []) {
          if (collector.type === 'node-inspector' && fs.existsSync(standalone)) {
            collector.pathMap = { [standalone]: '.', ...collector.pathMap };
          } else if (collector.type === 'coverage-py' && !collector.container && options.pythonDataDir) {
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
