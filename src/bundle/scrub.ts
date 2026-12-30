/** Test titles, file paths and other names of the user's: no email, long token or home folder is published. */
import os from 'node:os';
import { looksSensitive } from '../api/paths.ts';
import { redact } from '../check/redact.ts';
import { capped } from '../code/publish.ts';

const EMAIL = /[^\s'"`()<>[\]{},;:/\\]+(@|%40)[\w-]+(\.[\w-]+)+/gi;
const LONG_TOKEN = /(?=[\w+=-]*\d)(?=[\w+=-]*[A-Za-z])[A-Za-z0-9+=]{20,}|[0-9a-f]{32,}/gi;
/** A phone or card number written in groups. */
const NUMBER = /\+?\d[\d ().-]{7,}\d/g;
/** `@smoke`, as tests are tagged. */
const TAG = /^\(?@[A-Za-z][\w-]*[):,]?$/;

export function scrub(text: string, home = os.homedir()): string {
  let out = home.length > 1 ? text.split(home).join('~') : text;
  out = out.replace(EMAIL, '(email)');
  out = redact(out, Infinity).replace(LONG_TOKEN, '(token)').replace(NUMBER, '(number)');
  // Word by word and folder by folder: whatever else looks like a secret or a person goes.
  out = out
    .split(/([\s/]+)/)
    .map((word) => (!TAG.test(word) && looksSensitive(word) ? '(hidden)' : word))
    .join('');
  return capped(out);
}

/** A key or token by its shape: its letters and digits take turns often, which those of a long name do not. */
const SECRET = /eyJ[\w-]{8,}(\.[\w-]+)*|(?<![A-Za-z0-9])(sk|pk|rk|gh[pousr]|xox[abprs])[-_](?=[A-Za-z_-]*\d)[\w-]{8,}|AKIA[0-9A-Z]{16}|[0-9a-f]{32,}|[A-Za-z0-9+=]{20,}/g;
const isToken = (run: string): boolean => !/^[A-Za-z0-9+=]+$/.test(run) || /^[0-9a-f]+$/.test(run) || (run.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g)?.length ?? 0) >= 3;

/**
 * The last pass over every string that leaves, whatever made it: home folder, email addresses and long tokens. It
 * changes nothing else, so that signatures and reasons stay readable.
 */
export function lastPass(text: string, { tokens = true, home = os.homedir() } = {}): string {
  let out = home.length > 1 ? text.split(home).join('~') : text;
  out = out.replace(EMAIL, '(email)');
  return tokens ? out.replace(SECRET, (run) => (isToken(run) ? '(token)' : run)) : out;
}

/** Keys whose strings are ids and hashes of ours or Playwright's. */
const IDS = new Set(['id', 'sha', 'specId', 'tests', 'added', 'modified', 'moved', 'defaultStartPoint']);

/** A copy with every string through `lastPass`, keys of spec documents too. */
export function lastPassOver<T>(value: T, ids: Set<string> = IDS, key = ''): T {
  if (typeof value === 'string') return lastPass(value, { tokens: !ids.has(key) }) as T;
  // What a list holds goes by the list's key.
  if (Array.isArray(value)) return value.map((item) => lastPassOver(item, ids, key)) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, inner]) => [
      lastPass(name),
      // Inside a spec document a property may have any name, `id` too.
      lastPassOver(inner, name === 'doc' ? new Set() : ids, name),
    ]),
  ) as T;
}
