/**
 * Loaded with `NODE_OPTIONS=--require` into every Node process of a measured run. It puts TestChimp's fixtures on
 * Playwright's `test` without any change to the project. Server handling will be required from here too.
 */
import childProcess = require('node:child_process');
import fs = require('node:fs');
import Module = require('node:module');
import path = require('node:path');
import url = require('node:url');
import workerThreads = require('node:worker_threads');
import env = require('../run/env.js');
import hooks = require('./rewrite.cjs');

const runDir = process.env.COVERAGE_CHIMP_RUN_DIR;

const PLAYWRIGHT_TEST = /[\\/]node_modules[\\/]playwright[\\/]test\.js$/;
const TESTCHIMP_RUNTIME = /[\\/]@testchimp[\\/]playwright[\\/]dist[\\/]runtime\.js$/;
const TESTCHIMP_REPORTER = /[\\/]@testchimp[\\/]playwright[\\/]dist[\\/]reporter\.js$/;

// Node runs this file again in its module loader thread, the one thread that has no script of its own.
if (runDir) {
  hookEsm();
  if (workerThreads.isMainThread) {
    pinSettings();
    hookLoad();
    keepPreloadInWorkers();
  }
}

/** A config or `.env` file that overrides our settings would send the run to another server. */
function pinSettings(): void {
  const pinned = new Set<string | symbol>(env.PINNED_SETTINGS.filter((name) => process.env[name] !== undefined));
  process.env = new Proxy(process.env, {
    set: (target, name, value) => {
      if (!pinned.has(name)) target[name as string] = value;
      return true;
    },
    deleteProperty: (target, name) => {
      if (!pinned.has(name)) delete target[name as string];
      return true;
    },
  });
}

function hookEsm(): void {
  const { registerHooks, register } = Module as typeof Module & { registerHooks?: typeof Module.registerHooks };
  const main = workerThreads.isMainThread;
  // `register` is deprecated from Node 25. Before that, `registerHooks` breaks Playwright 1.40 with ES modules on
  // some releases (seen on 22.15.0).
  if (registerHooks && Number.parseInt(process.versions.node, 10) >= 25) {
    if (main) registerHooks({ load: (moduleUrl, context, next) => hooks.rewrite(moduleUrl, next(moduleUrl, context)) });
  } else if (register && (main || process.argv[1] === undefined)) {
    // The loader thread too: Node 20 hangs on an ES module config when only the main thread registers.
    register(url.pathToFileURL(path.join(__dirname, 'esm-hooks.mjs')));
  }
}

function hookLoad(): void {
  const prototype = (Module as unknown as { prototype: { load(filename: string): void; exports: any } }).prototype;
  const load = prototype.load;
  /** Our copy of TestChimp's `installTestChimp`, taken before every copy is switched off below. */
  let install: ((test: unknown) => any) | undefined;

  prototype.load = function (this: { exports: any }, filename: string) {
    load.call(this as never, filename);
    if (TESTCHIMP_RUNTIME.test(filename)) {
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

function note(line: string): void {
  try {
    fs.appendFileSync(path.join(runDir!, 'preload.log'), `${process.pid} ${line}\n`);
  } catch {
    // The run folder is gone, for example in a server that outlived the run.
  }
}
