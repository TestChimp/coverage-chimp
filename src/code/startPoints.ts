/** The commits a "changed since" view can start at: tags, the branch point, dates back, and the last commits. */
import { looksSensitive } from '../api/paths.ts';
import { MAX_LENGTH } from './publish.ts';
import { OfflineRepo } from './repo.ts';

export type Kind = 'tag' | 'branch' | 'date' | 'commit';

export interface StartPoint {
  id: string;
  kind: Kind;
  label: string;
  sha: string;
  /** When it was committed. */
  date: string;
}

export interface StartPoints {
  points: StartPoint[];
  /** What the history does not have. */
  notes: string[];
}

const MAX_POINTS = 32;
/** What the branch point, the dates and the commits can take is left to them. */
const MAX_TAGS = 11;
/** 7 and 14 days, 1 month and 3 months: the report's "changed since" choices. */
const DAYS = [7, 14, 30, 90];
const COMMITS = 15;
const DEFAULT_BRANCHES = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
const DAY = 24 * 3600 * 1000;

export async function findStartPoints(repo: string): Promise<StartPoints> {
  const git = new OfflineRepo(repo);
  const notes: string[] = [];
  const say = async (...args: string[]) => (await git.git(args)).trim();
  const orNone = async (...args: string[]) => say(...args).catch(() => '');
  const head = await git.resolveCommit('HEAD');
  if (!head) return { points: [], notes: ['There is no commit, so there is nothing to compare with.'] };

  if ((await say('rev-parse', '--is-shallow-repository')) === 'true') {
    notes.push('This is a shallow clone, so older history and some start points are missing.');
  }
  if (!(await orNone('symbolic-ref', '-q', 'HEAD'))) notes.push('HEAD is detached, so no branch is checked out.');
  const headTime = await git.commitTime(head);

  const found: { kind: Kind; sha: string; time: number; label: string }[] = [];
  const at = async (kind: Kind, sha: string, label: string) =>
    found.push({ kind, sha, label, time: await git.commitTime(sha) });

  const format = '--format=%(refname:strip=2)%00%(objectname)%00%(*objectname)%00%(committerdate:unix)%00%(*committerdate:unix)';
  const tags = (await say('for-each-ref', '--merged', head, format, 'refs/tags'))
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [label = '', object = '', peeled = '', time = '', peeledTime = ''] = line.split('\0');
      return { kind: 'tag' as const, label, sha: peeled || object, time: Number(peeledTime || time) * 1000 };
    });
  if (!tags.length) notes.push('There are no tags, so no start point by release.');
  tags.sort((a, b) => b.time - a.time || (a.label < b.label ? 1 : -1));
  // One per commit before the limit: a release can have a tag for each of its packages.
  const releases = new Map<string, (typeof tags)[number]>();
  for (const tag of tags) if (tag.sha !== head && !releases.has(tag.sha)) releases.set(tag.sha, tag);
  found.push(...[...releases.values()].slice(0, MAX_TAGS));

  for (const ref of DEFAULT_BRANCHES) {
    if (!(await git.resolveCommit(ref))) continue;
    const base = await orNone('merge-base', head, ref);
    if (base && base !== head) {
      const name = ref === 'origin/HEAD' ? await orNone('symbolic-ref', '--short', 'refs/remotes/origin/HEAD') : ref;
      await at('branch', base, (name || ref).replace(/^origin\//, ''));
    }
    break;
  }

  for (const days of DAYS) {
    const before = new Date(headTime - days * DAY).toISOString();
    const sha = await say('rev-list', '-1', '--first-parent', `--before=${before}`, head);
    if (sha) await at('date', sha, `${days} days ago`);
  }

  const commits = (await say('rev-list', '--first-parent', '--skip=1', '-n', String(COMMITS), head)).split('\n').filter(Boolean);
  if (!commits.length) notes.push('There is only one commit here, so there is no earlier state to compare with.');
  for (const sha of commits) await at('commit', sha, sha.slice(0, 7));

  const seen = new Set([head]);
  const points: StartPoint[] = [];
  for (const { kind, sha, time, label } of found) {
    if (seen.has(sha) || points.length === MAX_POINTS) continue;
    seen.add(sha);
    const date = new Date(time).toISOString();
    const shown = label.length > MAX_LENGTH || looksSensitive(label) ? `${kind} ${date.slice(0, 10)}` : label;
    points.push({ id: `${kind}-${sha.slice(0, 12)}`, kind, label: shown, sha, date });
  }
  return { points, notes };
}
