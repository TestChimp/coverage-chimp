/**
 * What of the user's project is shown. A start command is never shown in full, only its program and what it runs, and of
 * an address only the scheme, host and port. Other text, such as an error message, can still hold secrets: everything
 * that is printed or put in JSON goes through `edge`, which removes more than it has to rather than less.
 */

/** Settings whose value says how to start something and is never a secret. */
const HARMLESS = /^(NODE_ENV|NODE_OPTIONS|PYTHONPATH|CI|HOST|HOSTNAME|PORT|\w*_PORT|\w*_ENV)$/i;
const PLAIN_VALUE = /^(\d*|true|false|\$\{?\w+\}?|["']\$\{?\w+\}?["'])$/i;

const SECRET_NAME = 'key|token|secret|passw|passwd|password|auth|cookie|credential|header';
const VALUE = `("[^"]*"|'[^']*'|[^\\s,;&|}\\]]+)`;

const RULES: [RegExp, string | ((...found: string[]) => string)][] = [
  // A URL, up to where it ends in the text.
  [
    /\b([a-z][a-z0-9+.-]*:\/\/)([^\s'"`<>]*(?:['"][^\s'"`<>/]*@[^\s'"`<>]*)?)/gi,
    (all, scheme, rest) => {
      const punctuation = /[),.;:\]]+$/.exec(rest!)?.[0] ?? '';
      return scheme + hostOf(rest!.slice(0, rest!.length - punctuation.length)) + punctuation;
    },
  ],
  // A query value where there is no scheme, as in a glob pattern.
  [/([?&][\w.[\]-]+=)[^&\s'"`#<]+/g, '$1<redacted>'],
  [/\b(authorization\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?|bearer\s+|basic\s+(?=[A-Za-z0-9+/=]{8}))[^\s'"]+/gi, '$1<redacted>'],
  // A named value: the name stays.
  [new RegExp(`((?:^|[^\\w-])["']?[\\w-]*(?:${SECRET_NAME})[\\w-]*["']?\\s*[:=]\\s*)(?!<redacted>)${VALUE}`, 'gi'), '$1<redacted>'],
  [new RegExp(`((?:^|\\s)--?[\\w-]*(?:${SECRET_NAME}|user)[\\w-]*\\s+)${VALUE}`, 'gi'), '$1<redacted>'],
  // A user and password given to a program, and the password written onto MySQL's -p.
  [new RegExp(`((?:^|\\s)-u\\s+)${VALUE}`, 'g'), '$1<redacted>'],
  [/(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n;|&]*?\s-p)[^\s'"`;|&]+/g, '$1<redacted>'],
  // The path of a Slack webhook is its password, also without a scheme.
  [/(\bhooks\.slack\.com\/)services\/[^\s'"`<>]+/gi, '$1<redacted>'],
  // NAME=value, as in front of a command.
  [
    new RegExp(`(^|[\\s;&|("'])([A-Za-z_]\\w*)=${VALUE}`, 'g'),
    (all, before, name, value) => (HARMLESS.test(name!) || PLAIN_VALUE.test(value!) ? all! : `${before}${name}=<redacted>`),
  ],
  // Things shaped like a key, wherever they are.
  [/\b(sk|pk|rk)[-_][A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{16,}|\bxox[abprs]-[A-Za-z0-9-]{8,}|\bAKIA[0-9A-Z]{16}|\beyJ[\w-]{8,}\.[\w.-]+/g, '<redacted>'],
  [/\b(?=[A-Za-z0-9_+-]*\d)(?=[A-Za-z0-9_+-]*[A-Za-z])[A-Za-z0-9_+-]{32,}/g, '<redacted>'],
];

/** No string of the bundle or of `check` is longer. */
const LIMIT = 500;

export function redact(text: string, limit = LIMIT): string {
  const out = masked(text.slice(0, 4 * limit));
  return out.length > limit ? `${out.slice(0, limit - 3)}...` : out;
}

function masked(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement as string);
  return out;
}

/** Keys whose value is a path on this machine or an id, which a rule for long keys would take for one. */
const OURS = new Set([
  'runDir', 'testsDir', 'repoRoot', 'configFile', 'collectorLog', 'jacocoPath', 'interpreter', 'cwd', 'file',
  'uncommittedSourceFiles', 'commit', 'batchId',
]);

/**
 * The one way out: what is printed or put in JSON passes through here, whether it came from the user's config,
 * commands, environment or Playwright's errors. A value seen under one of `OURS` is left as it is, also inside text.
 */
export function edge() {
  const kept = new Set<string>();
  const keep = (value: unknown, ours: boolean): void => {
    // A short one needs no protection, and would cut up what is around it.
    if (typeof value === 'string') {
      if (ours && value.length >= 8) kept.add(value);
    } else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) keep(inner, OURS.has(key) || (ours && Array.isArray(value)));
    }
  };
  const text = (said: string): string => {
    const ours = [...kept].sort((a, b) => b.length - a.length);
    let out = said;
    ours.forEach((value, i) => (out = out.split(value).join(`\0${i}\0`)));
    return masked(out).replace(/\0(\d+)\0/g, (all, i) => ours[Number(i)] ?? all);
  };
  const copy = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(copy);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, copy(inner)]));
  };
  return {
    text,
    value: <T>(value: T): T => {
      keep(value, false);
      return copy(value) as T;
    },
  };
}

/** Host and port of what follows the scheme: no user, password, path, query or fragment. */
function hostOf(rest: string): string {
  const at = rest.lastIndexOf('@');
  const host = rest.slice(at + 1).split(/[/?#]/)[0]!;
  // Anything else may be a password with a sign in it that cut the address short.
  return /^(\[[\da-f:.]*\]|([\w.*-]|\$\{\w+\})*)(:(\d+|\*|\$\{\w+\}))?$/i.test(host) ? host : '<redacted>';
}

/** An address, with or without a scheme, as far as it is shown. */
export function addressOnly(address: string): string {
  const [, scheme = '', rest = ''] = /^([a-z][a-z0-9+.-]*:\/\/)?([\s\S]*)$/i.exec(address)!;
  return redact(scheme + hostOf(rest));
}

/** Programs that start the program after them. */
const WRAPPERS = /^(env|exec|nohup|sudo|time|npx|cross-env|dotenv)$/;
const RUNNERS = /^(uv|poetry|pipenv|pdm|hatch)$/;
const SCRIPT = /^[\w./-]+\.(c?js|mjs|jsx|c?ts|mts|tsx|py|sh|jar|rb|php)$/;
const APP = /^[A-Za-z_][\w.]*:[A-Za-z_]\w*$/;
const SERVES_APPS = /^(uvicorn|gunicorn|hypercorn)$/;
const SUBCOMMANDS = /^(start|dev|serve|preview|up|run|runserver|compose)$/;

/** The words of a shell command, and what joins them. */
const WORDS = /&&|\|\||[;|&\n]|(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"';|&])+/g;
const unquoted = (word: string) => word.replace(/^(["'])([\s\S]*)\1$/, '$2');

/**
 * The program a start command runs and its script, which is enough to tell servers apart. Nothing else is shown: a
 * value of any other kind may be a secret.
 */
export function commandSummary(command: string, depth = 0): string {
  // The server is the last thing a chain starts, and the first of a pipe.
  const commands: string[][] = [[]];
  let piped = false;
  for (const word of command.match(WORDS) ?? []) {
    if (word === '|') piped = true;
    else if (/^(&&|\|\||;|&|\n)$/.test(word)) {
      piped = false;
      commands.push([]);
    } else if (!piped) commands.at(-1)!.push(word);
  }
  const words = [...commands].reverse().find((c) => c.length && !/^(cd|export|echo|sleep|wait)$/.test(c[0]!)) ?? [];
  let at = 0;
  const skip = () => {
    while (at < words.length && (/^\w+=/.test(words[at]!) || words[at]!.startsWith('-'))) at++;
  };
  skip();
  while (at < words.length - 1) {
    const word = unquoted(words[at]!);
    if (WRAPPERS.test(word)) at++;
    else if (RUNNERS.test(word) && words[at + 1] === 'run') at += 2;
    else break;
    skip();
  }
  const program = unquoted(words[at] ?? '').split('/').pop()!;
  if (!/^\$?\{?[\w.+-]{1,40}\}?$/.test(program)) return redact(program ? 'a command' : '');
  const rest = words.slice(at + 1);
  const shown = [program];
  const packageRunner = /^(npm|pnpm|yarn|bun)$/.test(program);
  for (let i = 0; i < rest.length; i++) {
    const word = unquoted(rest[i]!);
    if (/^(sh|bash|zsh)$/.test(program) && /^-\w*c$/.test(word)) {
      return depth < 2 && rest[i + 1] ? commandSummary(unquoted(rest[i + 1]!), depth + 1) : program;
    }
    if (/^(-r|--require|--import|--loader)$/.test(word)) i++;
    else if (/^(-c|-e|--eval|-p|--print)$/.test(word) && /^(python[\d.]*|node|ruby|php)$/.test(program)) break;
    else if (word === '-m' && /^[\w.]+$/.test(rest[i + 1] ?? '')) shown.push('-m', rest[++i]!);
    else if (packageRunner) {
      if (word.startsWith('-')) continue;
      if (word === 'run' && /^[\w:.-]{1,40}$/.test(rest[i + 1] ?? '')) shown.push('run', rest[i + 1]!);
      else if (SUBCOMMANDS.test(word) || word === 'test') shown.push(word);
      break;
    } else if (program === 'make') {
      if (/^[\w-]{1,30}$/.test(word) && !word.startsWith('-')) {
        shown.push(word);
        break;
      }
    } else if (SCRIPT.test(word) && !word.startsWith('-')) {
      shown.push(word);
      break;
    } else if (APP.test(word) && shown.some((s) => SERVES_APPS.test(s))) {
      shown.push(word);
      break;
    } else if (SUBCOMMANDS.test(word) && /^(next|vite|flask|docker|ng|rails)$/.test(program)) {
      shown.push(word);
    }
  }
  return redact(shown.join(' '));
}
