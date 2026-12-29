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
