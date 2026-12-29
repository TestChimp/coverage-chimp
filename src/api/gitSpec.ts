/** A spec as it was at a commit. Read from git only: the working tree, the network and hooks are left alone. */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { parse } from 'yaml';
import { offlineEnv } from '../run/env.ts';
import { buildSpec, SpecLimit, type SpecDoc } from './spec.ts';

export type { SpecDoc } from './spec.ts';

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 500;

export type SpecResult = { spec: SpecDoc } | { spec: null; reason: string };

const UNREADABLE = 'The spec could not be read at this commit.';
const TOO_MUCH = 'The spec is too large or recursive, so it was not used.';

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: MAX_BYTES,
    // A partial clone would otherwise fetch what it does not have.
    env: { ...process.env, ...offlineEnv, GIT_NO_LAZY_FETCH: '1' },
  });
}

/** `file` is relative to the repo root. A spec that cannot be used gives the reason, and never stops the run. */
export async function readSpecAt(repo: string, sha: string, file: string): Promise<SpecResult> {
  const none = { spec: null, reason: UNREADABLE };
  // Everything is inside: a spec that cannot be used, for whatever reason, must not stop the run.
  try {
    const relative = path.posix.normalize(file);
    if (!file || relative.startsWith('/') || relative === '..' || relative.startsWith('../')) return none;
    const commit = git(repo, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`).trim();
    const files = new Map<string, unknown>();
    const spec = buildSpec(relative, (name) => {
      if (!files.has(name)) {
        if (files.size >= MAX_FILES) throw new SpecLimit();
        files.set(name, contentOf(repo, `${commit}:${name}`));
      }
      return files.get(name);
    });
    return spec ? { spec } : none;
  } catch (error) {
    // Running out of stack is a `RangeError`.
    return { spec: null, reason: error instanceof SpecLimit || error instanceof RangeError ? TOO_MUCH : UNREADABLE };
  }
}

function contentOf(repo: string, blob: string): unknown {
  try {
    // A link gives the path it points to, which is not an object and is so not followed.
    const text = git(repo, 'cat-file', 'blob', blob);
    try {
      // The YAML parser reads JSON too, but takes a hundred times as long.
      return JSON.parse(text);
    } catch {
      // Without the check for repeated keys, which takes the square of a map's size. The last one then counts.
      return parse(text, { merge: true, maxAliasCount: 100, uniqueKeys: false, logLevel: 'error' });
    }
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === 'ENOBUFS' || error instanceof RangeError || /alias count/i.test(message)) throw new SpecLimit();
    return undefined;
  }
}

export async function loadSpecAt(repo: string, sha: string, file: string): Promise<SpecDoc | null> {
  return (await readSpecAt(repo, sha, file)).spec;
}
