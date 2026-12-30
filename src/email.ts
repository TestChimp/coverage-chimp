/**
 * The owner's email address: where the report's sign-in link goes. It is sent in one header with the upload and
 * kept nowhere on this machine. Errors here never repeat what was typed.
 */
import { CliError } from './errors.ts';

const MAX_LENGTH = 254;
const ASKS = 3;
/** Printable ASCII, and none of the characters that can break a header, an address list or markup. */
const FORBIDDEN = new Set(',;"\\()[]:<>');

/** The address as the server will read it (trimmed, lower case), or null. The rules are the server's. */
export function parseEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  if (!email || email.length > MAX_LENGTH) return null;
  const at = email.indexOf('@');
  if (at <= 0 || at === email.length - 1 || at !== email.lastIndexOf('@')) return null;
  for (const char of email) {
    const code = char.charCodeAt(0);
    if (code < 0x21 || code > 0x7e || FORBIDDEN.has(char)) return null;
  }
  const domain = email.slice(at + 1);
  if (!domain.includes('.')) return null;
  if (domain.split('.').some((label) => !label || label.startsWith('-') || label.endsWith('-'))) return null;
  return email;
}

/** `jane@acme.com` is shown as `j***@acme.com`, as the server does. */
export function maskEmail(email: string): string {
  return `${email[0]}***${email.slice(email.lastIndexOf('@'))}`;
}

export interface EmailSources {
  flag?: string;
  env: NodeJS.ProcessEnv;
  /** Somebody is at a terminal. */
  tty: boolean;
  yes: boolean;
  ask(question: string): Promise<string>;
}

const QUESTION =
  'Which email should we send the report link to? It is used only to send and protect the report, ' +
  'and is deleted with it after 30 days.\nEmail: ';
const NEEDED = 'An email address is needed. Pass --email <address> or set COVERAGE_CHIMP_EMAIL.';

/** The flag, then COVERAGE_CHIMP_EMAIL, then a question, which is asked only when somebody is there to answer. */
export async function resolveEmail(sources: EmailSources): Promise<string> {
  const { flag, env, tty, yes, ask } = sources;
  if (flag !== undefined) {
    const email = parseEmail(flag);
    if (!email) throw new CliError('The address given with --email is not a valid email address.', 2);
    return email;
  }
  const fromEnv = env.COVERAGE_CHIMP_EMAIL;
  if (fromEnv) {
    const email = parseEmail(fromEnv);
    if (!email) throw new CliError('COVERAGE_CHIMP_EMAIL does not hold a valid email address.', 2);
    return email;
  }
  if (!tty || yes) throw new CliError(NEEDED, 2);
  let question = QUESTION;
  for (let attempt = 0; attempt < ASKS; attempt++) {
    const answer = (await ask(question)).trim();
    if (!answer) throw new CliError(NEEDED, 2);
    const email = parseEmail(answer);
    if (email) return email;
    question = 'That is not a valid email address. Try again.\nEmail: ';
  }
  throw new CliError('That is not a valid email address. Pass it with --email <address>.', 2);
}
