/**
 * Loaded with `NODE_OPTIONS=--require` into every Node process of a measured run. It puts TestChimp's fixtures on
 * Playwright's `test` without any change to the project. What concerns servers is in `servers.cts`.
 */
import childProcess = require('node:child_process');
import fs = require('node:fs');
import Module = require('node:module');
import path = require('node:path');
import url = require('node:url');
import workerThreads = require('node:worker_threads');
import env = require('../run/env.js');
import hooks = require('./rewrite.cjs');
import servers = require('./servers.cjs');

const { note } = servers;

const runDir = process.env.COVERAGE_CHIMP_RUN_DIR;
const settings: Record<string, string> = JSON.parse(process.env[env.SETTINGS_VARIABLE] ?? '{}');

/** Where `@testchimp/code-coverage` fetches the JaCoCo tool from when it is not on the machine. */
const JACOCO_DOWNLOADS = 'https://repo1.maven.org/maven2/org/jacoco/';

const CODE_COVERAGE = /[\\/]@testchimp[\\/]code-coverage[\\/]dist[\\/]index\.cjs$/;
const PLAYWRIGHT_TEST = /[\\/]node_modules[\\/]playwright[\\/]test\.js$/;
const TESTCHIMP_RUNTIME = /[\\/]@testchimp[\\/]playwright[\\/]dist[\\/]runtime\.js$/;
const TESTCHIMP_REPORTER = /[\\/]@testchimp[\\/]playwright[\\/]dist[\\/]reporter\.js$/;
const API_CAPTURE = /([\\/]@testchimp[\\/]playwright)[\\/]dist[\\/]api-coverage[\\/](capture|request-capture)\.js$/;
const WORKER = /[\\/]playwright[\\/]lib[\\/]worker[\\/](workerMain|workerProcessEntry)\.js$/;

/**
 * Playwright's runner, workers and loaders. The other Node processes of a run are the project's own, its servers among
 * them, and keep their own `fetch` and module loading.
 */
const inPlaywright = /[\\/]node_modules[\\/](@playwright[\\/]test|playwright)[\\/]/.test(process.argv[1] ?? '');

/** Set while our loader thread is created, which gets a copy of the environment and has no script to tell by. */
const LOADER_THREAD = 'COVERAGE_CHIMP_LOADER_THREAD';

// Node runs this file again in its module loader thread.
if (runDir) {
  if (workerThreads.isMainThread) {
    pinSettings();
    if (inPlaywright) {
      hookEsm();
      refuseDownloads();
      keepGoOffline();
      servers.handlePlaywright();
      keepPreloadInWorkers();
    }
    hookLoad();
    if (inPlaywright) keepOrigins();
    servers.openInspectors();
  } else if (process.env[LOADER_THREAD]) {
    hookEsm();
  }
}

/**
 * Playwright starts a `webServer` with the project's own `env` on top of ours, and configs and `.env` files write to
 * `process.env`. Put our settings back, then ignore every later write to a TestChimp setting.
 */
function pinSettings(): void {
  env.applySettings(process.env, settings);
  process.env = new Proxy(process.env, {
    set: (target, name, value) => {
      if (typeof name !== 'string' || !env.isGuarded(name)) target[name as string] = value;
      return true;
    },
    defineProperty: (target, name, descriptor) =>
      (typeof name === 'string' && env.isGuarded(name)) || Reflect.defineProperty(target, name, descriptor),
    deleteProperty: (target, name) => {
      if (typeof name !== 'string' || !env.isGuarded(name)) delete target[name as string];
      return true;
    },
  });
}

function refuseDownloads(): void {
  const fetch = globalThis.fetch;
  if (!fetch) return;
  globalThis.fetch = (input, init) => {
    const target = String((input as Request).url ?? input);
    if (!target.startsWith(JACOCO_DOWNLOADS)) return fetch(input, init);
    note(`refused download ${target}`);
    return Promise.reject(new Error('Coverage Chimp does not download anything'));
  };
}

/** The coverage packages run `go tool covdata`, which must not fetch a toolchain or modules. */
function keepGoOffline(): void {
  const execFile = childProcess.execFile;
  childProcess.execFile = function (this: unknown, ...args: any[]) {
    if (/(^|[\\/])go$/.test(String(args[0])) && args[1]?.[0] === 'tool' && args[1]?.[1] === 'covdata') {
      const at = typeof args[2] === 'object' && args[2] ? 2 : -1;
      const options = at > 0 ? args[at] : {};
      const offline = { ...options, env: { ...(options.env ?? process.env), GOTOOLCHAIN: 'local', GOPROXY: 'off' } };
      args.splice(2, at > 0 ? 1 : 0, offline);
    }
    return execFile.apply(this, args as Parameters<typeof execFile>);
  } as typeof execFile;
  // Without it `promisify(execFile)` would no longer give `{ stdout, stderr }`.
  const custom = Symbol.for('nodejs.util.promisify.custom');
  (childProcess.execFile as any)[custom] = (execFile as any)[custom];
}

function hookEsm(): void {
  const { registerHooks, register } = Module as typeof Module & { registerHooks?: typeof Module.registerHooks };
  const main = workerThreads.isMainThread;
  // `register` is deprecated from Node 25. Before that, `registerHooks` breaks Playwright 1.40 with ES modules on
  // some releases (seen on 22.15.0).
  if (registerHooks && Number.parseInt(process.versions.node, 10) >= 25) {
    if (main) registerHooks({ load: (moduleUrl, context, next) => hooks.rewrite(moduleUrl, next(moduleUrl, context)) });
  } else if (register) {
    // The loader thread too: Node 20 hangs on an ES module config when only the main thread registers.
    if (main) process.env[LOADER_THREAD] = '1';
    register(url.pathToFileURL(path.join(__dirname, 'esm-hooks.mjs')));
    if (main) delete process.env[LOADER_THREAD];
  }
}

function hookLoad(): void {
  const prototype = (Module as unknown as { prototype: { load(filename: string): void; exports: any } }).prototype;
  const load = prototype.load;
  /** Our copy of TestChimp's `installTestChimp`, taken before every copy is switched off below. */
  let install: ((test: unknown) => any) | undefined;

  prototype.load = function (this: { exports: any }, filename: string) {
    // A worker is what runs tests, and none may while they are only being listed. Older Playwright also forks to read
    // the test files, so a fork by itself does not tell.
    if (process.env[env.LIST_VARIABLE] && WORKER.test(filename)) throw new Error('Coverage Chimp is only listing the tests.');
    load.call(this as never, filename);
    this.exports = servers.nextBrowserMaps(filename, this.exports);
    if (CODE_COVERAGE.test(filename)) {
      // It runs `git fetch` for a commit that is not here. Without it the commit is reported as not found.
      const repo = this.exports.GitRepo.prototype;
      repo.ensureCommit = function (this: { hasCommit(sha: string): Promise<boolean> }, sha: string) {
        return this.hasCommit(sha);
      };
    } else if (TESTCHIMP_RUNTIME.test(filename)) {
      // A suite that installs TestChimp itself would add every fixture twice and lose most browser coverage.
      if (filename === require.resolve('@testchimp/playwright/runtime')) install = this.exports.installTestChimp;
      this.exports.installTestChimp = this.exports.installTrueCoverage = (test: unknown) => test;
    } else if (TESTCHIMP_REPORTER.test(filename)) {
      // A suite that lists TestChimp's reporter would report everything twice. Ours is loaded by reporter.cjs.
      if (filename === require.resolve('@testchimp/playwright/reporter')) {
        (globalThis as any)[Symbol.for('coverage-chimp.reporter')] = this.exports;
      }
      this.exports = class {
        printsToStdio() {
          return false;
        }
      };
    } else if (PLAYWRIGHT_TEST.test(filename)) {
      try {
        require('@testchimp/playwright/runtime');
        this.exports = wrap(this.exports, install!);
        note(`${process.env.TEST_WORKER_INDEX === undefined ? 'wrapped' : 'wrapped in worker'} ${filename}`);
      } catch (error) {
        note(`failed to wrap ${filename}: ${(error as Error).stack}`);
        process.stderr.write(`coverage-chimp: could not wrap ${filename}: ${(error as Error).message}\n`);
      }
    }
  };
}

/**
 * Has TestChimp's fixture say which host each captured API call went to. The text is changed as Node compiles it: no
 * file is written. What happened is noted, so that calls are not reported when it did not work.
 */
function keepOrigins(): void {
  const prototype = (Module as unknown as { prototype: { _compile(content: string, filename: string, ...rest: unknown[]): unknown } })
    .prototype;
  const compile = prototype._compile;
  prototype._compile = function (this: unknown, content, filename, ...rest) {
    const found = API_CAPTURE.exec(filename);
    if (!found) return compile.call(this, content, filename, ...rest);
    const changed = hooks.addOrigin(content);
    let version: string | null = null;
    try {
      version = JSON.parse(fs.readFileSync(filename.slice(0, found.index) + `${found[1]}/package.json`, 'utf8')).version;
    } catch {
      // Then it is not one we know.
    }
    // Only our own copy captures calls: a copy in the project has its install switched off above, so its version says
    // nothing about what was recorded.
    const own = filename.startsWith(path.dirname(require.resolve('@testchimp/playwright/runtime')) + path.sep);
    note(`api-capture ${JSON.stringify({ file: found[2], version, changed: !!changed, own })}`);
    return compile.call(this, changed ?? content, filename, ...rest);
  };
}

/** `playwright/test` exports the `test` function itself in newer versions and a plain object in older ones. */
function wrap(original: any, install: (test: unknown) => any): any {
  const test = install(original.test);
  if (typeof original !== 'function') return Object.assign(original, { test, default: test });
  for (const key of Object.keys(original)) if (!(key in test)) test[key] = (original as any)[key];
  return Object.assign(test, { test, default: test });
}

/** A config may replace NODE_OPTIONS before Playwright forks its workers. */
function keepPreloadInWorkers(): void {
  const fork = childProcess.fork;
  const own = env.requireOption(__filename);
  childProcess.fork = function (this: unknown, ...args: any[]) {
    const at = Array.isArray(args[1]) ? 2 : 1;
    const options = args[at];
    if (options?.env && /[\\/]playwright[\\/]lib[\\/]/.test(String(args[0])) && !options.env.NODE_OPTIONS?.includes(own)) {
      args[at] = { ...options, execArgv: [...(options.execArgv ?? process.execArgv), '--require', __filename] };
    }
    return fork.apply(this, args as Parameters<typeof fork>);
  } as typeof fork;
}
