/**
 * Collectors whose data is only there once the server has exited. Python is the one we finish: we give coverage.py our
 * own settings, and run the TestChimp CLI's `coverage collect` after the servers stopped.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { CodeCoverageConfig } from '@testchimp/code-coverage';
import { isPython } from './collectors.js';
import { childEnv, type ChildRun } from './env.js';
import { kill } from './processes.js';

export interface Project {
  /** The repo's root. */
  root: string;
  config: CodeCoverageConfig;
}

const pythonComponents = (project: Project) => project.config.components.filter((c) => c.collectors.some(isPython));

/** The repo's coverage config. Undefined if there is none or it is not valid, which the reporter says. */
export async function readProject(testsDir: string): Promise<Project | undefined> {
  try {
    const lib = await import('@testchimp/code-coverage');
    const { root } = await lib.GitRepo.open(testsDir);
    const config = lib.loadCodeCoverageConfig(root);
    return config ? { root, config } : undefined;
  } catch {
    return undefined;
  }
}

export interface PythonSettings {
  dataDir: string;
  rcFile: string;
  /** For the processes `webServer` starts, and no others. */
  serverEnv: Record<string, string>;
  serverEnvRemoved: string[];
}

/**
 * Our settings file replaces the project's. With the project's own, coverage.py can write only part of what ran and
 * still look complete. `sigterm` makes it write when the server is stopped.
 */
export function writePythonSettings(runDir: string, project: Project): PythonSettings | undefined {
  const components = pythonComponents(project);
  if (!components.length) return undefined;
  const dataDir = path.join(runDir, 'python');
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const dataFile = path.join(dataDir, '.coverage');
  // coverage.py reads `$` as the start of a variable.
  const value = (text: string) => text.replaceAll('$', '$$$$');
  const sources = new Set(components.flatMap((c) => c.sourceRoots.map((r) => path.resolve(project.root, r))));
  const rcFile = path.join(dataDir, 'coveragerc');
  fs.writeFileSync(
    rcFile,
    [
      '[run]',
      'sigterm = true',
      'parallel = true',
      `data_file = ${value(dataFile)}`,
      'source =',
      ...[...sources].map((source) => `    ${value(source)}`),
      '',
    ].join('\n'),
  );
  return {
    dataDir,
    rcFile,
    // COVERAGE_RCFILE is for a server started with `coverage run`. COVERAGE_FILE wins over the settings file.
    serverEnv: { COVERAGE_PROCESS_START: rcFile, COVERAGE_RCFILE: rcFile, COVERAGE_FILE: dataFile },
    serverEnvRemoved: ['COVERAGE_PROCESS_CONFIG'],
  };
}

/** The first Python that has coverage.py: the one asked for, the project's virtual environment, then `python3`. */
function findPython(project: Project, runDir: string, asked: string | undefined): string {
  if (asked) return asked;
  const folders = new Set<string>();
  for (const component of pythonComponents(project)) {
    for (const source of component.sourceRoots) {
      for (let dir = path.resolve(project.root, source); dir.startsWith(project.root); dir = path.dirname(dir)) {
        folders.add(dir);
        if (dir === path.dirname(dir)) break;
      }
    }
  }
  const candidates = [...folders].flatMap((dir) => ['.venv', 'venv'].map((name) => path.join(dir, name, 'bin', 'python')));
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
  python?: string;
  /** Stops the collection. */
  signal: AbortSignal;
}

/**
 * Runs `testchimp coverage collect` for the Python collectors, with all three URLs on our collector. It reports each
 * component's status to the collector itself. Returns what it said about the ones it could not collect.
 */
export async function collectPython({ run, project, settings, python, signal }: Collect): Promise<Map<string, string>> {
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
  Object.assign(env, { COVERAGE_RCFILE: settings.rcFile, TMPDIR: temp, PYTHONDONTWRITEBYTECODE: '1' });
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
    findPython(project, run.runDir, python),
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
