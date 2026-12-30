/**
 * Addresses written in the tests that are not this machine. A base URL set with `test.use` or `test.extend`, or given to a new
 * context, decides what a test runs against, so it counts like the one in the config. An address that is opened or called may be another company's page,
 * such as a login, so it is only said.
 */
import type { Node } from 'web-tree-sitter';
import { addressOnly, redact } from './redact.js';
import type { Call } from './syntax.js';
import { isLocalHost, parseAddress } from './urls.js';

export type UrlFinding =
  /** A `baseURL` for tests or a context. `local` says whether it is this machine. */
  | { kind: 'base-url'; url: string; line: number; local: boolean }
  /** One with a value that is not written out. */
  | { kind: 'base-url-unknown'; line: number }
  /** A host that `goto` or a request call names. */
  | { kind: 'host'; host: string; line: number; via: 'goto' | 'request' };

/** Cheap test for whether a file can have any. */
export const MAY_HAVE_URLS = /\bbaseURL\b|\b(https?|wss?):\/\//i;

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'fetch']);
/** Names that hold an `APIRequestContext`, as far as a name tells. */
const REQUEST = /(^|\.)(request|\w*(api|request)(client|context)?)$/i;

/** The text of a string, as far as it is written out. `whole` is false when something is put into it. */
function written(node: Node): { text: string; whole: boolean } | undefined {
  if (node.type === 'string') return { text: node.text.slice(1, -1), whole: true };
  if (node.type === 'template_string') {
    const text = node.text.slice(1, -1);
    const at = text.indexOf('${');
    return at < 0 ? { text, whole: true } : { text: text.slice(0, at), whole: false };
  }
  if (node.type === 'binary_expression') {
    const left = node.childForFieldName('left');
    const start = left && written(left);
    return start ? { text: start.text, whole: false } : undefined;
  }
  return undefined;
}

/** The host of an absolute address that is not this machine, when the whole host is written out. */
function otherHost(node: Node): string | undefined {
  const value = written(node);
  if (!value || !/^(https?|wss?):\/\//i.test(value.text)) return undefined;
  // What is put in later may be part of the host, unless the host is already closed.
  if (!value.whole && !/^\w+:\/\/[^/?#]+[/?#]/.test(value.text)) return undefined;
  const url = parseAddress(value.text);
  return url && !isLocalHost(url.hostname) ? redact(url.host) : undefined;
}

/** The value of `baseURL` in an object written in place: the node, or `null` when it is a variable of that name. */
function baseUrlIn(options: Node | undefined): { value: Node | null; line: number } | undefined {
  if (options?.type !== 'object') return undefined;
  for (const entry of options.namedChildren.filter((c) => c !== null)) {
    const line = entry.startPosition.row + 1;
    if (entry.type === 'shorthand_property_identifier' && entry.text === 'baseURL') return { value: null, line };
    const key = entry.type === 'pair' ? entry.childForFieldName('key')?.text.replace(/^['"]|['"]$/g, '') : undefined;
    if (key === 'baseURL') return { value: entry.childForFieldName('value'), line };
  }
  return undefined;
}

function useFinding({ value: given, line }: { value: Node | null; line: number }): UrlFinding | undefined {
  // A fixture given with options: `[value, { option: true }]`.
  const value = given?.type === 'array' ? given.namedChild(0) : given;
  if (value && (value.type === 'undefined' || value.type === 'null')) return undefined;
  const literal = value && written(value);
  if (!literal?.whole) return { kind: 'base-url-unknown', line };
  // A path keeps the address it is relative to.
  return !literal.text || literal.text.startsWith('/')
    ? undefined
    : { kind: 'base-url', url: addressOnly(literal.text), line, local: isLocal(literal.text) };
}

const isLocal = (address: string) => {
  const url = parseAddress(address);
  return !!url && isLocalHost(url.hostname);
};

/** Looks at the calls of one file, in the order they are written. */
export function urlFinder(): (call: Call) => UrlFinding | undefined {
  /** Variables holding a request context the test made. */
  const made = new Set<string>();
  return ({ object, name, args, line, assignedTo }) => {
    const [first] = args;
    // `browser.newContext` and `newPage` take one too. `request.newContext` is for calls, and is only said below.
    const newBrowserPart = (name === 'newContext' && !/request$/i.test(object)) || name === 'newPage';
    if (name === 'use' || name === 'extend' || newBrowserPart) {
      const found = baseUrlIn(first);
      return found && useFinding(found);
    }
    let address: Node | undefined = first;
    if (name === 'newContext' && /request$/i.test(object)) {
      if (assignedTo) made.add(assignedTo);
      const found = baseUrlIn(first);
      address = found?.value ?? undefined;
      // Calls to it are the app's. One elsewhere may be another company's API, so it is only said as a host.
      const literal = address && written(address);
      if (literal?.whole && isLocal(literal.text)) {
        return { kind: 'base-url', url: addressOnly(literal.text), line: found!.line, local: true };
      }
    } else if (name !== 'goto' && !(VERBS.has(name) && (REQUEST.test(object) || made.has(object)))) {
      return undefined;
    }
    const host = address && otherHost(address);
    return host ? { kind: 'host', host, line, via: name === 'goto' ? 'goto' : 'request' } : undefined;
  };
}
