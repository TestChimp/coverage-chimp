/** What the repo's history says. Read only: no index refresh, no hook or monitor of the repo's, and never a fetch. */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { gitEnv } from '../run/env.ts';

export interface GitState {
  repo: boolean;
  root: string;
  commit: string | null;
  shallow: boolean;
  /** Changed or new source files that are not in the commit, relative to the root. */
  uncommitted: string[];
}

const SOURCE = /\.(c?js|mjs|jsx|c?ts|mts|tsx|vue|svelte|py|java|kt|go|cs|rs)$/i;

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...gitEnv },
  });
}

export function repoRootOf(dir: string): string | undefined {
  try {
    return path.resolve(git(dir, 'rev-parse', '--show-toplevel').trim());
  } catch {
    return undefined;
  }
}

/** `roots` limits the uncommitted files to these folders, and `skip` leaves the tests' own out. */
export function gitState(testsDir: string, roots: string[], skip: string[]): GitState {
  const root = repoRootOf(testsDir);
  if (!root) return { repo: false, root: testsDir, commit: null, shallow: false, uncommitted: [] };
  let commit: string | null = null;
  try {
    commit = git(root, 'rev-parse', '--verify', '--quiet', 'HEAD').trim();
  } catch {
    // No commit yet.
  }
  const shallow = git(root, 'rev-parse', '--is-shallow-repository').trim() === 'true';
  const under = (file: string, folder: string) => folder === '.' || folder === '' || file.startsWith(`${folder}/`);
  const normal = (folder: string) => path.posix.normalize(folder).replace(/\/$/, '');
  const entries = git(root, 'status', '--porcelain', '-z', '--untracked-files=all').split('\0');
  const uncommitted: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!entry) continue;
    // A rename or copy has its old name in the next entry.
    if (/[RC]/.test(entry.slice(0, 2))) i++;
    const file = entry.slice(3);
    if (!SOURCE.test(file) || /(^|\/)node_modules\//.test(file)) continue;
    const wanted = roots.length
      ? roots.some((r) => under(file, normal(r)))
      : !skip.some((r) => under(file, normal(r)));
    if (wanted) uncommitted.push(file);
  }
  return { repo: true, root, commit, shallow, uncommitted: uncommitted.sort() };
}
