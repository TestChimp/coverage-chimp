/** For each start point: which functions changed up to the tested commit, and what the API spec was then. */
import { createHash } from 'node:crypto';
import path from 'node:path';
import * as lib from '@testchimp/code-coverage';
import type { ChangeSet, CodeCoverageConfig } from '@testchimp/code-coverage';
import { readSpecAt, type SpecDoc } from '../api/gitSpec.ts';
import { byText, capped, publishable } from './publish.ts';
import { MissingObject, NOT_HERE, OfflineRepo, OutOfTime, TimedCache, type Clock } from './repo.ts';
import type { StartPoint } from './startPoints.ts';

export interface SpecRef {
  service: string;
  specId: string;
}

export interface Since extends StartPoint {
  functions: { added: string[]; modified: string[]; moved: string[]; deleted: { path: string; name: string }[] };
  specs: SpecRef[] | null;
  specNote?: string;
}

export interface Changes {
  startPoints: Since[];
  /** Each version of a spec once. */
  specs: { id: string; doc: SpecDoc }[];
  currentSpec: SpecRef[];
  defaultStartPoint: string | null;
  /** For the person who runs it. Not part of the bundle. */
  notes: string[];
}

export interface ChangeOptions {
  config: CodeCoverageConfig;
  /** The names of the measured components. Functions of others have no id in the report. */
  measured: string[];
  /** The spec of each service, by its path from the repo root. */
  specs?: { service: string; file: string }[];
  now?: () => number;
}

const MAX_SPECS = 30;
const NOT_COMMITTED = 'The spec is not committed, so how it was then is not known.';
const NOT_THERE = 'The spec was not committed at this point.';
const TOO_MANY = `The report holds at most ${MAX_SPECS} versions of specs.`;

export async function changesSince(repo: string, points: StartPoint[], budgetMs: number, options: ChangeOptions): Promise<Changes> {
  const now = options.now ?? Date.now;
  const clock: Clock = { now, end: now() + budgetMs };
  const unlimited = new OfflineRepo(repo);
  const head = await unlimited.resolveCommit('HEAD');
  const result: Changes = { startPoints: [], specs: [], currentSpec: [], defaultStartPoint: null, notes: [] };
  if (!head) return result;

  const specs = new Specs(repo, head, options.specs ?? []);
  result.currentSpec = (await specs.current(unlimited)) ?? [];

  const git = new OfflineRepo(repo, clock);
  const cache = new TimedCache(clock);
  const measured = new Set(options.measured);
  let done = 0;
  for (const point of points) {
    try {
      if (now() >= clock.end) throw new OutOfTime();
      const changes = await lib.computeChangeSet({
        repo: git,
        headSha: head,
        priorSha: point.sha,
        components: options.config.components,
        useDefaultExcludes: options.config.useDefaultExcludes,
        cache,
      });
      const then = await specs.at(git, point.sha);
      // A spec is read without a pause, so the limit may have passed meanwhile.
      if (now() >= clock.end) throw new OutOfTime();
      const { id, kind, label, sha, date } = point;
      result.startPoints.push({ id, kind, label, sha, date, functions: functionsOf(changes, measured), ...then });
    } catch (error) {
      if (error instanceof OutOfTime) {
        result.notes.push(
          `The time limit was reached: ${done} of ${points.length} start points were worked on, and the rest are left out.`,
        );
        break;
      }
      result.notes.push(
        `Start point ${point.label} is left out: ${error instanceof MissingObject ? NOT_HERE : 'its history could not be read.'}`,
      );
    }
    done++;
  }
  result.specs = specs.all(result);
  const changed = result.startPoints.find(({ functions }) => Object.values(functions).some((list) => list.length));
  result.defaultStartPoint = (changed ?? result.startPoints[0])?.id ?? null;
  return result;
}

function functionsOf(changes: ChangeSet, measured: Set<string>): Since['functions'] {
  const own = changes.changed.filter((f) => measured.has(f.componentName));
  const ids = (...kinds: string[]) => own.filter((f) => kinds.includes(f.changeKind)).map((f) => f.functionId).sort(byText);
  return {
    added: ids('NEW'),
    modified: ids('MODIFIED', 'SIGNATURE_CHANGED'),
    moved: ids('MOVED'),
    deleted: changes.deleted
      .filter((f) => measured.has(f.componentName))
      .map((f) => ({ path: capped(f.path), name: publishable(f.name) }))
      .sort((a, b) => byText(a.path, b.path) || byText(a.name, b.name)),
  };
}

type SpecsThen = Pick<Since, 'specs' | 'specNote'>;

class Specs {
  private readonly docs = new Map<string, SpecDoc>();
  private readonly repo: string;
  private readonly head: string;
  private readonly files: { service: string; file: string }[];

  constructor(repo: string, head: string, files: { service: string; file: string }[]) {
    this.repo = repo;
    this.head = head;
    this.files = files
      .map(({ service, file }) => ({ service, file: path.posix.normalize(file) }))
      .sort((a, b) => byText(a.service, b.service));
  }

  /** The services whose spec is committed and can be read. */
  async current(git: OfflineRepo): Promise<SpecRef[]> {
    const found: SpecRef[] = [];
    for (const { service, file } of this.files) {
      if (!(await this.committed(git, file))) continue;
      const { spec } = await readSpecAt(this.repo, this.head, file);
      const specId = spec && this.keep(spec);
      if (specId) found.push({ service: capped(service), specId });
    }
    return found;
  }

  /** All of them or none: with one missing, its operations would all look new. */
  async at(git: OfflineRepo, sha: string): Promise<SpecsThen> {
    const none = (specNote: string) => ({ specs: null, specNote });
    if (!this.files.length) return { specs: null };
    const renamed = await this.renamedSince(git, sha);
    const specs: SpecRef[] = [];
    for (const { service, file } of this.files) {
      if (!(await this.committed(git, file))) return none(NOT_COMMITTED);
      const then = renamed.get(file) ?? file;
      if (!(await git.git(['ls-tree', '--name-only', sha, '--', then])).trim()) return none(NOT_THERE);
      const read = await readSpecAt(this.repo, sha, then);
      if (!read.spec) return none(read.reason);
      const specId = this.keep(read.spec);
      if (!specId) return none(TOO_MANY);
      specs.push({ service: capped(service), specId });
    }
    return { specs };
  }

  /** The versions that the report refers to. */
  all(result: Changes): Changes['specs'] {
    const used = new Set([result.currentSpec, ...result.startPoints.map((p) => p.specs ?? [])].flat().map((s) => s.specId));
    return [...used].sort(byText).map((id) => ({ id, doc: this.docs.get(id)! }));
  }

  private keep(doc: SpecDoc): string | undefined {
    const id = createHash('sha256').update(JSON.stringify(doc)).digest('hex').slice(0, 16);
    if (!this.docs.has(id)) {
      if (this.docs.size >= MAX_SPECS) return undefined;
      this.docs.set(id, doc);
    }
    return id;
  }

  private async committed(git: OfflineRepo, file: string): Promise<boolean> {
    if (file.startsWith('../') || path.posix.isAbsolute(file)) return false;
    return !!(await git.git(['ls-tree', '--name-only', this.head, '--', file])).trim();
  }

  /** Old name by name at the tested commit. */
  private async renamedSince(git: OfflineRepo, sha: string): Promise<Map<string, string>> {
    try {
      const entries = await git.diff(sha, this.head);
      return new Map(entries.flatMap((e) => (e.status === 'R' ? [[e.newPath!, e.oldPath!] as const] : [])));
    } catch (error) {
      if (error instanceof OutOfTime) throw error;
      return new Map(); // Then only a spec that did not move is found.
    }
  }
}
