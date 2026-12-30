/** Where the tests answer requests themselves, so that they never reach the server. */
import { redact } from './redact.js';
import type { Call } from './syntax.js';
import { isLocalHost, parseAddress } from './urls.js';

export interface Mock {
  pattern: string;
  kind: 'route' | 'har';
  /** Another host's address, or static files: not the project's own API. */
  external: boolean;
}

export const MAY_HAVE_MOCKS = /\broute(FromHAR|WebSocket)?\s*\(/;

const PAGE = /(page|context|ctx|popup|tab|frame)\d*(\(\))?$/i;
const ASSETS = /\.\{?(png|jpe?g|gif|svg|webp|woff2?|ttf|css|ico|mp4)\b/i;

export function mockOf({ object, name, args }: Call): Mock | undefined {
  const first = args[0];
  if (name === 'routeFromHAR') {
    const options = args[1]?.text ?? '';
    const url = /\burl\s*:\s*(['"`/][^,}\n]*)/.exec(options)?.[1];
    return made(url ? unquote(url.trim()) : '(every request in the HAR file)', 'har');
  }
  if ((name !== 'route' && name !== 'routeWebSocket') || !first || args.length < 2) return undefined;
  const pattern = unquote(first.text);
  if (!PAGE.test(object) && !/^(\*\*|https?:|wss?:)/.test(pattern)) return undefined;
  // A handler that only passes requests on, perhaps changed, mocks nothing.
  const handler = args[1]!.text;
  if (/\b(continue|fallback)\s*\(/.test(handler) && !/\b(fulfill|abort)\s*\(/.test(handler)) return undefined;
  return made(pattern, 'route');
}

function made(pattern: string, kind: Mock['kind']): Mock {
  const url = /^(https?|wss?):\/\/[^/*]+/.test(pattern) ? parseAddress(pattern.split(/[*{$]/)[0]!) : undefined;
  const elsewhere = !!url && !isLocalHost(url.hostname);
  return { pattern: redact(pattern), kind, external: elsewhere || ASSETS.test(pattern) };
}

const unquote = (text: string) => (/^(['"`])[\s\S]*\1$/.test(text) ? text.slice(1, -1) : text);
