/** The TestChimp library's view of a repo, with every git command of it kept offline and inside a time limit. */
import { execFileSync } from 'node:child_process';
import { GitRepo, MemoryInventoryCache, type Language, type RawFileInventory } from '@testchimp/code-coverage';
import { GitFailed } from '../errors.ts';
import { gitArgs, gitEnv } from '../run/env.ts';

/** A partial clone does not have it, and it is not fetched. */
export class MissingObject extends Error {}

export class OutOfTime extends Error {}

export interface Clock {
  now: () => number;
  /** In the time of `now`. */
  end: number;
}

export const NOT_HERE = 'Some files of the commit are not in this clone, and Coverage Chimp never fetches.';

const MAX_BYTES = 1024 * 1024 * 1024;

/** Of `--format=%ct`, in milliseconds. Anything else would become an invalid date much later. */
export function timeOf(printed: string, args: string[]): number {
  if (!/^\d+$/.test(printed)) throw new GitFailed(args);
  return Number(printed) * 1000;
}

export class OfflineRepo extends GitRepo {
  private readonly clock?: Clock;

  constructor(root: string, clock?: Clock) {
    super(root);
    this.clock = clock;
  }

  private run(args: string[], input?: string): Buffer {
    const left = this.clock ? this.clock.end - this.clock.now() : undefined;
    if (left !== undefined && left <= 0) throw new OutOfTime();
    try {
      return execFileSync('git', [...gitArgs, ...args], {
        cwd: this.root,
        input,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        maxBuffer: MAX_BYTES,
        timeout: left === undefined ? undefined : Math.ceil(left),
        env: { ...process.env, ...gitEnv },
      });
    } catch (error) {
      const { code, stderr } = error as NodeJS.ErrnoException & { stderr?: Buffer };
      if (code === 'ETIMEDOUT') throw new OutOfTime();
      if (/promisor|lazy fetching|missing (blob|tree)|unable to read/i.test(String(stderr ?? ''))) throw new MissingObject();
      throw new GitFailed(args);
    }
  }

  /** In milliseconds. */
  async commitTime(sha: string): Promise<number> {
    const args = ['show', '-s', '--format=%ct', sha];
    return timeOf((await this.git(args)).trim(), args);
  }

  override async git(args: string[]): Promise<string> {
    return this.run(args).toString('utf8');
  }

  override async readBlobs(shas: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(shas)];
    const found = new Map<string, string>();
    if (!unique.length) return found;
    const out = this.run(['cat-file', '--batch'], `${unique.join('\n')}\n`);
    let at = 0;
    for (const sha of unique) {
      const end = out.indexOf(10, at);
      const header = end < 0 ? '' : out.subarray(at, end).toString('utf8');
      // Read as an empty file, it would look as if all its functions were new.
      if (!header || header.endsWith(' missing')) throw new MissingObject();
      const size = Number(header.split(' ')[2]);
      found.set(sha, out.subarray(end + 1, end + 1 + size).toString('utf8'));
      at = end + size + 2;
    }
    return found;
  }

  override async ensureCommit(sha: string): Promise<boolean> {
    return this.hasCommit(sha);
  }
}

/** Keeps what was scanned across commits, and ends a long scan of many files at the time limit. */
export class TimedCache extends MemoryInventoryCache {
  private readonly clock: Clock;

  constructor(clock: Clock) {
    super();
    this.clock = clock;
  }

  override set(blobSha: string, language: Language, inventory: RawFileInventory): void {
    super.set(blobSha, language, inventory);
    if (this.clock.now() >= this.clock.end) throw new OutOfTime();
  }
}
