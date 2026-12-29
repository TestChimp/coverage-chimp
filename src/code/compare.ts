/**
 * Which functions differ between two commits. The library's `computeChangeSet` pairs functions by id only, and the ids
 * of anonymous functions are numbered by their order: one put above the others makes each of them look modified.
 */
import * as lib from '@testchimp/code-coverage';
import type { CodeCoverageConfig, InventoryCache, ScannedFile, Unit } from '@testchimp/code-coverage';
import type { OfflineRepo } from './repo.ts';

export interface Found {
  id: string;
  component: string;
  path: string;
  name: string;
  unit: Unit;
}

export interface Compared {
  added: Found[];
  modified: Found[];
  moved: Found[];
  deleted: Found[];
}

export async function compare(
  repo: OfflineRepo,
  priorSha: string,
  headSha: string,
  config: CodeCoverageConfig,
  cache: InventoryCache,
): Promise<Compared> {
  const scope = lib.makeScope(config.components, { useDefaultExcludes: config.useDefaultExcludes });
  const roots = config.components.flatMap((c) => c.sourceRoots.map(lib.normalizeRoot));
  const diffs = await repo.diff(priorSha, headSha, roots.includes('') ? [] : [...new Set(roots)]);
  const paths = diffs.flatMap((d) => [d.newPath, d.oldPath]).filter((p): p is string => !!p);
  const at = async (sha: string) => groups(await lib.inventoryAtCommit(repo, sha, { scope, cache, paths }));
  const head = await at(headSha);
  const prior = await at(priorSha);

  const result: Compared = { added: [], modified: [], moved: [], deleted: [] };
  const appeared: Found[] = [];
  const gone: Found[] = [];
  for (const key of new Set([...head.keys(), ...prior.keys()])) {
    const now = head.get(key) ?? [];
    const before = prior.get(key) ?? [];
    const positional = [...now, ...before].some(({ unit }) => unit.kind === 'callback' || /#\d+$/.test(unit.signature));
    const pairs = positional ? pairByBodyThenOrder(before, now) : pairById(before, now);
    for (const [was, is] of pairs) if (was.unit.bodyHash !== is.unit.bodyHash) result.modified.push(is);
    const paired = new Set(pairs.flat());
    appeared.push(...now.filter((f) => !paired.has(f)));
    gone.push(...before.filter((f) => !paired.has(f)));
  }

  // The same body elsewhere is a move.
  const goneByBody = groupBy(gone, (f) => f.unit.bodyHash);
  const movedFrom = new Set<Found>();
  const fresh = appeared.filter((f) => {
    const from = goneByBody.get(f.unit.bodyHash)?.shift();
    if (!from) return true;
    movedFrom.add(from);
    result.moved.push(f);
    return false;
  });
  result.added = fresh;
  result.deleted = gone.filter((f) => !movedFrom.has(f));
  return result;
}

/** By file and name, which for an anonymous function is where it is written and what it is passed to. */
function groups(files: Map<string, ScannedFile>): Map<string, Found[]> {
  const all = [...files.values()].flatMap((file) =>
    file.units.map((unit) => ({ id: unit.functionId, component: file.componentName, path: file.path, name: unit.name, unit })),
  );
  return groupBy(all, (f) => `${f.path}\n${f.name}`);
}

type Pair = [was: Found, is: Found];

function pairById(before: Found[], now: Found[]): Pair[] {
  const byId = new Map(before.map((f) => [f.id, f]));
  const pairs = now.flatMap((is): Pair[] => (byId.has(is.id) ? [[byId.get(is.id)!, is]] : []));
  // One left on each side under one name has a new signature.
  const paired = new Set(pairs.flat());
  const was = before.filter((f) => !paired.has(f));
  const is = now.filter((f) => !paired.has(f));
  if (was.length === 1 && is.length === 1) pairs.push([was[0]!, is[0]!]);
  return pairs;
}

/** Equal bodies first, then what is left in the order it is written. */
function pairByBodyThenOrder(before: Found[], now: Found[]): Pair[] {
  const byBody = groupBy(before, (f) => f.unit.bodyHash);
  const pairs: Pair[] = [];
  const left = now.filter((is) => {
    const was = byBody.get(is.unit.bodyHash)?.shift();
    if (was) pairs.push([was, is]);
    return !was;
  });
  const paired = new Set(pairs.flat());
  before.filter((f) => !paired.has(f)).forEach((was, i) => left[i] && pairs.push([was, left[i]!]));
  return pairs;
}

/** `Map.groupBy`, which Node 20 does not have. */
function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const found = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = found.get(key);
    if (group) group.push(item);
    else found.set(key, [item]);
  }
  return found;
}
