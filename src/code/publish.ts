/**
 * Names of functions come from the code and are published. An identifier stays. A string written inside a name, such
 * as an object key or the path of a route, goes through the filter of the API paths.
 */
import { looksSensitive } from '../api/paths.ts';

export const MAX_LENGTH = 500;

const LITERAL = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
const ADDRESS = /[^\s'"`()]@[\w-]+\.\w/;

export const capped = (text: string): string => (text.length > MAX_LENGTH ? text.slice(0, MAX_LENGTH) : text);

export function publishable(name: string): string {
  const cleaned = name.replace(LITERAL, (all, quote: string, inside: string) =>
    looksSensitive(inside) ? `${quote}…${quote}` : all,
  );
  return capped(ADDRESS.test(cleaned) ? '(hidden name)' : cleaned);
}

export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
