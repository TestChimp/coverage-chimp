/**
 * Start commands, URLs, patterns and error messages come from the user's project and can hold secrets. Everything of
 * theirs that `check` prints goes through here. It removes more than it has to rather than less.
 */

/** Settings whose value says how to start something and is never a secret. */
const HARMLESS = /^(NODE_ENV|NODE_OPTIONS|PYTHONPATH|CI|HOST|HOSTNAME|PORT|\w*_PORT|\w*_ENV)$/i;
const PLAIN_VALUE = /^(\d*|true|false|\$\{?\w+\}?|["']\$\{?\w+\}?["'])$/i;
const SECRET_NAME = 'key|token|secret|passw|passwd|password|auth|cookie|credential|header';
const VALUE = `("[^"]*"|'[^']*'|[^\\s;&|]+)`;

const RULES: [RegExp, string | ((...found: string[]) => string)][] = [
  // user:password@ in a URL.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s'"`@]+@/gi, '$1<redacted>@'],
  // Query and fragment of a URL.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s'"`?#]*)[?#][^\s'"`]*/gi, '$1?<redacted>'],
  // A query value where there is no scheme, as in a glob pattern.
  [/([?&][\w.[\]-]+=)[^&\s'"`#<]+/g, '$1<redacted>'],
  [/\b(authorization\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?|bearer\s+|basic\s+(?=[A-Za-z0-9+/=]{8}))[^\s'"]+/gi, '$1<redacted>'],
  [new RegExp(`((?:^|\\s)--?[\\w-]*(?:${SECRET_NAME}|user)[\\w-]*(?:=|\\s+))${VALUE}`, 'gi'), '$1<redacted>'],
  [new RegExp(`((?:^|\\s)-u\\s+)${VALUE}`, 'g'), '$1<redacted>'],
  // NAME=value in front of a command.
  [
    new RegExp(`(^|[\\s;&|("'])([A-Za-z_]\\w*)=${VALUE}`, 'g'),
    (all, before, name, value) =>
      HARMLESS.test(name!) || PLAIN_VALUE.test(value!) ? all! : `${before}${name}=<redacted>`,
  ],
  // Things shaped like a key, wherever they are.
  [/\b(sk|pk|rk)[-_][A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{16,}|\bxox[abprs]-[A-Za-z0-9-]{8,}|\bAKIA[0-9A-Z]{16}|\beyJ[\w-]{8,}\.[\w.-]+/g, '<redacted>'],
  [/\b(?=[A-Za-z0-9_+-]*\d)(?=[A-Za-z0-9_+-]*[A-Za-z])[A-Za-z0-9_+-]{32,}/g, '<redacted>'],
];

/** No string of the bundle or of `check` is longer. */
const LIMIT = 500;

export function redact(text: string, limit = LIMIT): string {
  let out = text.slice(0, 4 * limit);
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement as string);
  return out.length > limit ? `${out.slice(0, limit - 3)}...` : out;
}
