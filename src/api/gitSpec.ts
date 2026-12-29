/** A spec as it was at a commit. Read from git only: the working tree, the network and hooks are left alone. */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { parse } from 'yaml';
import { offlineEnv } from '../run/env.ts';
import { buildSpec, type SpecDoc } from './spec.ts';

export type { SpecDoc } from './spec.ts';

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 32 * 1024 * 1024,
    // A partial clone would otherwise fetch what it does not have.
    env: { ...process.env, ...offlineEnv, GIT_NO_LAZY_FETCH: '1' },
  });
}

/** `file` is relative to the repo root. Null when there is no readable spec there at that commit. */
export async function loadSpecAt(repo: string, sha: string, file: string): Promise<SpecDoc | null> {
  const relative = path.posix.normalize(file);
  if (!file || relative.startsWith('/') || relative === '..' || relative.startsWith('../')) return null;
  let commit: string;
  try {
    commit = git(repo, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`).trim();
  } catch {
    return null;
  }
  const files = new Map<string, unknown>();
  return buildSpec(relative, (name) => {
    if (!files.has(name)) {
      let content: unknown;
      try {
        // YAML reads JSON too. A link gives the path it points to, which is not an object and is so not followed.
        content = parse(git(repo, 'cat-file', 'blob', `${commit}:${name}`), { merge: true, logLevel: 'error' });
      } catch {
        content = undefined;
      }
      files.set(name, content);
    }
    return files.get(name);
  });
}
