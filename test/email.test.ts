import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maskEmail, parseEmail, resolveEmail } from '../src/email.ts';

test('parseEmail trims and lower-cases a plain address', () => {
  assert.equal(parseEmail('  Jane.Doe+cc@Acme.Example.COM \n'), 'jane.doe+cc@acme.example.com');
  assert.equal(parseEmail('a@b.co'), 'a@b.co');
});

test('parseEmail refuses what the server refuses', () => {
  const bad = [
    '',
    '   ',
    'no-at-sign.example.com',
    '@acme.com',
    'jane@',
    'a@b@c.com',
    'jane doe@acme.com',
    'jane@acme .com',
    'jane\t@acme.com',
    'jane\u0000@acme.com',
    'jane\r\n@acme.com',
    '<jane@acme.com>',
    'jane@acme.com>',
    'jane,bob@acme.com',
    'jane;@acme.com',
    '"jane"@acme.com',
    'ja\\ne@acme.com',
    '(jane)@acme.com',
    'jane[1]@acme.com',
    'jane:x@acme.com',
    'jane@localhost',
    'jane@acme..com',
    'jane@.acme.com',
    'jane@acme.com.',
    'jane@-acme.com',
    'jane@acme-.com',
    'jane@acme.-com',
    'jäne@acme.com',
    'jane@acmé.com',
    `${'a'.repeat(250)}@b.co`,
  ];
  for (const raw of bad) assert.equal(parseEmail(raw), null, JSON.stringify(raw));
});

test('parseEmail allows exactly 254 characters', () => {
  const local = 'a'.repeat(254 - '@b.co'.length);
  assert.equal(parseEmail(`${local}@b.co`)?.length, 254);
  assert.equal(parseEmail(`a${local}@b.co`), null);
});

test('maskEmail keeps the first letter and the domain', () => {
  assert.equal(maskEmail('jane@acme.com'), 'j***@acme.com');
});

function opts(over: Partial<Parameters<typeof resolveEmail>[0]> = {}) {
  const asked: string[] = [];
  return {
    asked,
    options: {
      env: {} as NodeJS.ProcessEnv,
      tty: false,
      yes: false,
      ask: async (q: string) => (asked.push(q), ''),
      ...over,
    },
  };
}

test('the flag wins over the environment and the prompt', async () => {
  const { asked, options } = opts({ flag: 'Flag@Acme.com', env: { COVERAGE_CHIMP_EMAIL: 'env@acme.com' }, tty: true });
  assert.equal(await resolveEmail(options), 'flag@acme.com');
  assert.deepEqual(asked, []);
});

test('the environment wins over the prompt', async () => {
  const { asked, options } = opts({ env: { COVERAGE_CHIMP_EMAIL: 'env@acme.com' }, tty: true });
  assert.equal(await resolveEmail(options), 'env@acme.com');
  assert.deepEqual(asked, []);
});

test('an empty environment variable is not set', async () => {
  const { options } = opts({ env: { COVERAGE_CHIMP_EMAIL: '' } });
  await assert.rejects(resolveEmail(options), /--email/);
});

test('a bad flag is an error even if the environment is good, and the error does not repeat the address', async () => {
  const { options } = opts({ flag: 'secret-typo', env: { COVERAGE_CHIMP_EMAIL: 'env@acme.com' }, tty: true });
  await assert.rejects(resolveEmail(options), (e: Error) => /--email/.test(e.message) && !e.message.includes('secret-typo'));
});

test('a bad environment variable is an error that names the variable', async () => {
  const { options } = opts({ env: { COVERAGE_CHIMP_EMAIL: 'nope' } });
  await assert.rejects(resolveEmail(options), (e: Error) => /COVERAGE_CHIMP_EMAIL/.test(e.message) && !e.message.includes('nope'));
});

test('in a terminal it asks, and asks again after a bad address', async () => {
  const answers = ['not an address', 'Me@Acme.com'];
  const asked: string[] = [];
  const email = await resolveEmail({
    env: {},
    tty: true,
    yes: false,
    ask: async (q) => (asked.push(q), answers.shift() ?? ''),
  });
  assert.equal(email, 'me@acme.com');
  assert.equal(asked.length, 2);
  assert.match(asked[0]!, /Which email should we send the report link to\?/);
  assert.match(asked[0]!, /deleted with it after 30 days/);
  assert.match(asked[1]!, /not a valid email address/);
});

test('it gives up after three bad answers or an empty one', async () => {
  const bad = opts({ tty: true, ask: async () => 'x' });
  await assert.rejects(resolveEmail(bad.options), /valid email address/);
  const empty = opts({ tty: true, ask: async () => '' });
  await assert.rejects(resolveEmail(empty.options), /--email/);
});

test('with --yes or without a terminal it never asks and says to pass --email', async () => {
  for (const [tty, yes] of [[true, true], [false, false], [false, true]] as const) {
    const { asked, options } = opts({ tty, yes });
    await assert.rejects(resolveEmail(options), /--email.*COVERAGE_CHIMP_EMAIL/s);
    assert.deepEqual(asked, []);
  }
});
