/**
 * Collectors whose data is only there once the server has exited. Python is the one we finish: we give coverage.py our
 * own settings, and run the TestChimp CLI's `coverage collect` after the servers stopped.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { CodeCoverageConfig } from '@testchimp/code-coverage';
import { redact } from '../check/redact.js';
import { isPython } from './collectors.js';
import { childEnv, offlineEnv, type ChildRun } from './env.js';
import { kill } from './processes.js';
import { judge, type PythonArguments, type PythonProcess } from './pythonProcesses.js';

export interface Project {
  /** The repo's root. */
  root: string;
  config: CodeCoverageConfig;
  jacocoVersion?: string;
}

const pythonComponents = (project: Project) => project.config.components.filter((c) => c.collectors.some(isPython));

/** The repo's coverage config. Undefined if there is none or it is not valid, which the reporter says. */
export async function readProject(testsDir: string): Promise<Project | undefined> {
  try {
    const lib = await import('@testchimp/code-coverage');
    const { root } = await lib.GitRepo.open(testsDir);
    const config = lib.loadCodeCoverageConfig(root);
    return config ? { root, config, jacocoVersion: lib.JACOCO_VERSION } : undefined;
  } catch {
    return undefined;
  }
}

export interface PythonSettings {
  dataDir: string;
  /** The same settings without our hook, for reading the data. */
  rcFile: string;
  /** Added to the PYTHONPATH of the processes `webServer` starts, so coverage.py can load our hook. */
  hookDir: string;
  /** `hookDir` when it is outside the run folder, to be deleted with the raw data. */
  tempDir?: string;
  /** Where the hook notes each process that started measuring, and each that wrote its data at its end. */
  markDir: string;
  /** The Python that reads the data. */
  python: string;
  /** For the processes `webServer` starts, and no others. */
  serverEnv: Record<string, string>;
  serverEnvRemoved: string[];
}

const HOOK = 'coverage_chimp_marker';

/** Safe unquoted in any shell command, and as one entry of PYTHONPATH. */
export const isPlainPath = (file: string) => /^[A-Za-z0-9_./@%+,=-]+$/.test(file);

/**
 * A coverage.py plugin, loaded in every process that measures. It notes `start.<pid>` then, and `done.<pid>` only once
 * the data was written as the process ended: by the normal exit, by SIGTERM, or by `os._exit`. A forked child starts
 * again. A start with no end means data is missing, whatever the process is called. `files.<pid>` lists the files it ran
 * lines of, and `main.<pid>` says what the process is: its script, and the module a server was told to serve.
 */
const HOOK_SOURCE = `import json
import os
import re
import sys

import coverage


def coverage_init(reg, options):
    folder = options["folder"]
    saved = [False]
    ran = set()
    try:
        started_in = os.getcwd()
    except OSError:
        started_in = ""

    def mark(kind):
        # Never in the way of the process: it may outlive the run and its folder. A missing note means not measured.
        try:
            with open(os.path.join(folder, "%s.%d" % (kind, os.getpid())), "w"):
                pass
        except OSError:
            pass

    def note_files(cov):
        try:
            data = cov._data
            ran.update(name for name in data.measured_files() if data.lines(name))
            with open(os.path.join(folder, "files.%d" % os.getpid()), "w", encoding="utf-8") as file:
                file.write("\\n".join(sorted(ran)))
        except Exception:
            # A missing note means not measured.
            pass

    def note_main():
        try:
            argv = [str(arg) for arg in getattr(sys, "argv", [])]
            about = {"cwd": started_in}
            if argv and argv[0].endswith(".py"):
                about["script"] = os.path.join(started_in, argv[0])
            for arg in argv[1:]:
                # \`package.module:app\`, as uvicorn and gunicorn take it. Only one that was really loaded.
                found = re.match(r"^([A-Za-z_][\\w.]*):([A-Za-z_]\\w*)(\\(\\))?$", arg)
                module = found and sys.modules.get(found.group(1))
                if module is not None and hasattr(module, found.group(2)) and getattr(module, "__file__", None):
                    about["target"] = arg
                    about["module"] = os.path.join(started_in, module.__file__)
                    break
            with open(os.path.join(folder, "main.%d" % os.getpid()), "w", encoding="utf-8") as file:
                json.dump(about, file)
        except Exception:
            # The note then names the process less well.
            pass

    save = coverage.Coverage.save
    finish = coverage.Coverage._atexit
    leave = os._exit

    def saving(self, *args, **kwargs):
        result = save(self, *args, **kwargs)
        saved[0] = True
        note_files(self)
        note_main()
        return result

    def finishing(self, *args, **kwargs):
        saved[0] = False
        finish(self, *args, **kwargs)
        if saved[0]:
            mark("done")

    def leaving(status):
        if saved[0]:
            mark("done")
        leave(status)

    def forked():
        saved[0] = False
        ran.clear()
        mark("start")

    mark("start")
    coverage.Coverage.save = saving
    coverage.Coverage._atexit = finishing
    os._exit = leaving
    os.register_at_fork(after_in_child=forked)
`;

/**
 * Our settings file replaces the project's. With the project's own, coverage.py can write only part of what ran and
 * still look complete. `sigterm` makes it write when the server is stopped, and `patch = _exit` when a forked worker
 * ends. Of the project's settings only the kind of concurrency is kept: without it gevent code is not traced.
 */
export function writePythonSettings(runDir: string, project: Project, asked?: string): PythonSettings | undefined {
  const components = pythonComponents(project);
  if (!components.length) return undefined;
  const dataDir = path.join(runDir, 'python');
  fs.rmSync(dataDir, { recursive: true, force: true });
  const markDir = path.join(dataDir, 'processes');
  for (const dir of [dataDir, markDir]) fs.mkdirSync(dir, { mode: 0o700 });
  // The hook's folder may be typed into the project's command, so it must be a path no shell reads anything into.
  const inRun = path.join(dataDir, 'hook');
  const tempDir = isPlainPath(inRun) || !isPlainPath(os.tmpdir()) ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-chimp-'));
  const hookDir = tempDir ?? inRun;
  fs.mkdirSync(hookDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(hookDir, `${HOOK}.py`), HOOK_SOURCE);
  const dataFile = path.join(dataDir, '.coverage');
  // coverage.py reads `$` as the start of a variable.
  const value = (text: string) => text.replaceAll('$', '$$$$');
  const sources = new Set(components.flatMap((c) => c.sourceRoots.map((r) => path.resolve(project.root, r))));
  const python = findPython(project, runDir, asked);
  const { version, concurrency } = askCoverage(project, python);
  const run = [
    '[run]',
    'sigterm = true',
    'parallel = true',
    `data_file = ${value(dataFile)}`,
    'source =',
    ...[...sources].map((source) => `    ${value(source)}`),
    // Older versions do not know it. A forked worker is then missed, which the hook shows.
    ...(version[0]! > 7 || (version[0] === 7 && version[1]! >= 10) ? ['patch = _exit'] : []),
    ...(concurrency.length ? [`concurrency = ${concurrency.join(',')}`] : []),
  ];
  const rcFile = path.join(dataDir, 'coveragerc');
  fs.writeFileSync(rcFile, [...run, ''].join('\n'));
  const serverRc = path.join(dataDir, 'server.coveragerc');
  fs.writeFileSync(serverRc, [...run, `plugins = ${HOOK}`, `[${HOOK}]`, `folder = ${value(markDir)}`, ''].join('\n'));
  return {
    dataDir,
    rcFile,
    hookDir,
    tempDir,
    markDir,
    python,
    // Our hook is named only where a Python that cannot load it carries on: `coverage run` stops when a plugin of its
    // settings file is missing, so COVERAGE_RCFILE, which is for it, has none. COVERAGE_FILE wins over the settings.
    serverEnv: { COVERAGE_PROCESS_START: serverRc, COVERAGE_RCFILE: rcFile, COVERAGE_FILE: dataFile },
    serverEnvRemoved: ['COVERAGE_PROCESS_CONFIG'],
  };
}

interface Noted {
  pid: number;
  files: string[];
  main: { cwd?: string; script?: string; target?: string; module?: string };
}

/** What our hook noted: whether a process it loaded in did not write its data, and what each of them ran. */
export function pythonNotes({ markDir }: PythonSettings): { unsaved: boolean; processes: Noted[] } {
  const marks = new Set(fs.readdirSync(markDir));
  const starts = [...marks].filter((mark) => mark.startsWith('start.')).map((mark) => mark.slice('start.'.length));
  const read = (name: string) => (marks.has(name) ? fs.readFileSync(path.join(markDir, name), 'utf8') : '');
  const parse = (text: string) => {
    try {
      return JSON.parse(text) as Noted['main'];
    } catch {
      return {}; // None, or cut off by the process's end.
    }
  };
  return {
    unsaved: starts.some((pid) => !marks.has(`done.${pid}`)),
    processes: starts.map((pid) => ({
      pid: Number(pid),
      files: read(`files.${pid}`).split('\n').filter(Boolean),
      main: parse(read(`main.${pid}`)),
    })),
  };
}

/** A Python process of a `webServer` group, as the preload noted it. */
export interface SeenPython extends PythonProcess, PythonArguments {
  program: string;
  /** Its PYTHONPATH no longer had our hook's folder. */
  lostPath: boolean;
}

/**
 * What the hooked processes vouch for. `seen` are the Python processes of the `webServer` groups. One with no start
 * note ran without the hook. `complete` is false when the processes could not be listed, so such a one may be missed.
 */
export function judgePython(
  project: Project,
  settings: PythonSettings,
  seen: SeenPython[],
  complete: boolean,
): { blocked?: string; ran: Set<string>; notes: Map<string, string> } {
  const { processes } = pythonNotes(settings);
  const real = (file: string) => {
    try {
      return fs.realpathSync(file);
    } catch {
      return file;
    }
  };
  const root = real(project.root);
  const shown = (file: string) => {
    const relative = path.relative(root, file);
    return redact(relative.startsWith('..') ? path.basename(file) : relative);
  };
  const components = pythonComponents(project).map(({ name, sourceRoots }) => ({
    name,
    roots: sourceRoots.map((source) => real(path.resolve(project.root, source))),
  }));
  const hooked = processes.map(({ pid, files, main }) => {
    const mains = [main.module, main.script].flatMap((file) => (file ? [real(file)] : []));
    const script = main.script && shown(real(main.script));
    const name = main.target ? redact(main.target) : (script ?? 'a Python process');
    return { pid, name, mains, cwd: main.cwd ? real(main.cwd) : undefined, files: files.map(real) };
  });
  const { unvouched, ran } = judge(components, hooked, seen);
  const without = unvouched.slice(0, 3).map(({ program, runs, script, flag, lostPath }) => {
    const what = [redact(program), script ? shown(real(script)) : runs && redact(runs)].filter(Boolean).join(' ');
    const why = flag ? `it was started with ${flag}` : lostPath ? 'its PYTHONPATH was replaced' : undefined;
    return why ? `${what} (${why})` : what;
  });
  const blocked = without.length
    ? `A Python process of a webServer ran without our hook: ${[...new Set(without)].join(', ')}. It may have run code ` +
      'of this component, so the data cannot be shown to be complete.'
    : complete
      ? undefined
      : 'The processes of the web servers could not be listed, so one without our hook could not be seen.';
  const notes = new Map<string, string>();
  for (const [component, { own, servers }] of ran) {
    if (own) continue;
    notes.set(component, `No Python server of its own was seen. What is counted is what ran inside ${servers.slice(0, 3).join(', ')}.`);
  }
  return { blocked, ran: new Set(ran.keys()), notes };
}

/** coverage.py's version, and the concurrency the project's own settings ask of it, if it is one we must pass on. */
function askCoverage(project: Project, python: string): { version: number[]; concurrency: string[] } {
  const script =
    'import coverage; print(coverage.__version__); ' +
    'print(",".join(coverage.Coverage().get_option("run:concurrency") or []))';
  let version = [0, 0];
  for (const dir of pythonFolders(project)) {
    const asked = spawnSync(python, ['-I', '-c', script], { cwd: dir, encoding: 'utf8' });
    if (asked.status !== 0) continue;
    const [number = '', kinds = ''] = asked.stdout.split('\n');
    version = number.split('.').map(Number);
    const concurrency = kinds.split(',').filter((kind) => ['thread', 'gevent', 'eventlet', 'greenlet'].includes(kind));
    if (concurrency.some((kind) => kind !== 'thread')) return { version, concurrency };
  }
  return { version, concurrency: [] };
}

/** The repo's root, and the folders from each Python source root up to it. */
function pythonFolders(project: Project): string[] {
  const folders = new Set<string>([project.root]);
  for (const component of pythonComponents(project)) {
    for (const source of component.sourceRoots) {
      for (let dir = path.resolve(project.root, source); dir.startsWith(project.root); dir = path.dirname(dir)) {
        if (fs.existsSync(dir)) folders.add(dir);
        if (dir === path.dirname(dir)) break;
      }
    }
  }
  return [...folders];
}

/** The first Python that has coverage.py: the one asked for, the project's virtual environment, then `python3`. */
function findPython(project: Project, runDir: string, asked: string | undefined): string {
  if (asked) return asked;
  const candidates = pythonFolders(project).flatMap((dir) => ['.venv', 'venv'].map((name) => path.join(dir, name, 'bin', 'python')));
  if (process.env.VIRTUAL_ENV) candidates.push(path.join(process.env.VIRTUAL_ENV, 'bin', 'python'));
  const usable = candidates.find(
    (python) => fs.existsSync(python) && spawnSync(python, ['-I', '-c', 'import coverage'], { cwd: runDir }).status === 0,
  );
  return usable ?? 'python3';
}

export interface Collect {
  run: ChildRun;
  project: Project;
  settings: PythonSettings;
  /** Stops the collection. */
  signal: AbortSignal;
}

/**
 * Runs `testchimp coverage collect` for the Python collectors, with all three URLs on our collector. It reports each
 * component's status to the collector itself. Returns what it said about the ones it could not collect.
 */
export async function collectPython({ run, project, settings, signal }: Collect): Promise<Map<string, string>> {
  const problems = new Map<string, string>();
  if (signal.aborted) return problems;
  const config = {
    ...project.config,
    components: project.config.components.map((component) => ({
      ...component,
      collectors: component.collectors.filter(isPython).map((c) => ({ ...c, dataDir: settings.dataDir })),
    })),
  };
  const configFile = path.join(run.runDir, 'coverage-collect.json');
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const temp = path.join(run.runDir, 'tmp');
  fs.mkdirSync(temp, { recursive: true, mode: 0o700 });

  const env = childEnv(run);
  delete env.COVERAGE_FILE;
  delete env.COVERAGE_PROCESS_START;
  delete env.COVERAGE_PROCESS_CONFIG;
  Object.assign(env, offlineEnv, { COVERAGE_RCFILE: settings.rcFile, TMPDIR: temp, PYTHONDONTWRITEBYTECODE: '1' });
  const cli = createRequire(import.meta.url).resolve('@testchimp/cli');
  const args = [
    cli,
    'coverage',
    'collect',
    '--batch',
    run.batchId,
    // Read as relative to the repo.
    '--config',
    path.relative(fs.realpathSync(project.root), fs.realpathSync(configFile)),
    '--python',
    settings.python,
  ];
  const child = spawn(process.execPath, args, {
    cwd: project.root,
    env,
    stdio: ['ignore', 2, 'pipe'],
    detached: true,
  });
  let said = '';
  child.stderr!.on('data', (data) => {
    said += data;
    process.stderr.write(data);
  });
  const stop = () => kill(-child.pid!);
  signal.addEventListener('abort', stop);
  await new Promise<void>((resolve) => {
    child.on('error', (error) => {
      said += error.message;
      resolve();
    });
    child.on('close', () => resolve());
  });
  signal.removeEventListener('abort', stop);
  for (const { name } of pythonComponents(project)) {
    const line = said.split('\n').find((l) => l.startsWith(`${name}: could not collect (`));
    if (line) problems.set(name, line.slice(line.indexOf('(') + 1).replace(/\)\.$/, ''));
  }
  return problems;
}
