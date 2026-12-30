/** The project's own Python, and whether its coverage.py can start measuring a server by itself. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The first version whose install always brings the file that starts it in a new process. */
export const COVERAGE_WITH_START_HOOK = '7.13.0';

export interface PythonCheck {
  /** The interpreter looked at, or null. */
  interpreter: string | null;
  /** `project` is a virtual environment of the project's, `path` is whatever `python3` is. */
  foundIn: 'option' | 'project' | 'VIRTUAL_ENV' | 'path' | null;
  coverageVersion: string | null;
  startHook: boolean;
}

export function hasStartHook(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map((n) => Number.parseInt(n, 10));
  return major > 7 || (major === 7 && minor >= 13);
}

const PROJECT_FILES = ['pyproject.toml', 'requirements.txt', 'manage.py', 'setup.py', 'Pipfile'];

/** The repo's root, the folders just under it, and the folders down to each source root. */
function folders(root: string, sourceRoots: string[]): string[] {
  const found = new Set([root]);
  for (const source of sourceRoots) {
    for (let dir = path.resolve(root, source); dir.startsWith(root + path.sep); dir = path.dirname(dir)) found.add(dir);
  }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
      found.add(path.join(root, entry.name));
    }
  }
  return [...found];
}

/** Undefined when nothing says the project has Python. */
export function checkPython(
  root: string,
  sourceRoots: string[],
  wanted: boolean,
  asked: string | undefined,
): PythonCheck | undefined {
  const dirs = folders(root, sourceRoots);
  if (!wanted && !dirs.some((dir) => PROJECT_FILES.some((f) => fs.existsSync(path.join(dir, f))))) return undefined;
  const venvs = dirs.flatMap((dir) => ['.venv', 'venv'].map((name) => path.join(dir, name, 'bin', 'python')));
  const candidates: [string, PythonCheck['foundIn']][] = asked
    ? [[asked, 'option']]
    : [
        ...venvs.filter((p) => fs.existsSync(p)).map((p) => [p, 'project'] as [string, 'project']),
        ...(process.env.VIRTUAL_ENV
          ? [[path.join(process.env.VIRTUAL_ENV, 'bin', 'python'), 'VIRTUAL_ENV'] as [string, 'VIRTUAL_ENV']]
          : []),
        ['python3', 'path'],
      ];
  let first: PythonCheck = { interpreter: null, foundIn: null, coverageVersion: null, startHook: false };
  const env = { ...process.env };
  delete env.COVERAGE_PROCESS_START;
  delete env.COVERAGE_PROCESS_CONFIG;
  for (const [interpreter, foundIn] of candidates) {
    // `-I` keeps the current folder off the path, so no file there can stand in for a module.
    const run = spawnSync(
      interpreter,
      ['-I', '-B', '-c', 'try:\n import coverage\n print(coverage.__version__)\nexcept ImportError:\n print("")'],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 20_000 },
    );
    if (run.status !== 0) continue;
    const version = /^\d+\.\d+[\w.]*$/.exec(run.stdout.trim())?.[0] ?? null;
    const found = { interpreter, foundIn, coverageVersion: version, startHook: !!version && hasStartHook(version) };
    if (version) return found;
    if (!first.interpreter) first = found;
  }
  return first;
}
