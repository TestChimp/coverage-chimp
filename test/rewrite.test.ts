import assert from 'node:assert/strict';
import { test } from 'node:test';

import { addOrigin } from '../src/preload/origin.ts';

// The lines of `@testchimp/playwright` that keep the path of a captured call, as published.
const LINES: [string, string][] = [
  ['1.3.1 page calls', '            endpoint: stripPath(url),'],
  ['1.3.1 request calls', '            endpoint: (0, capture_1.stripPath)(url),'],
  ['1.4.1 page calls', '            ...maskedTarget(url),'],
  ['1.4.1 request calls', '            ...(0, capture_1.maskedTarget)(url),'],
];

for (const [what, line] of LINES) {
  test(`origin is added to the ${what} line`, () => {
    const changed = addOrigin(`return {\n${line}\n  httpMethod: m,\n};`);
    assert.ok(changed);
    assert.match(changed, /origin: \(\(\) => \{ try \{ return new URL\(url\)\.origin;/);
    assert.ok(changed.includes(line.trim()), 'the original line is kept');
  });
}

test('a source without such a line is not changed', () => {
  assert.equal(addOrigin('return { endpoint: stripPath( url ), };'), undefined);
  assert.equal(addOrigin('return { ...maskedTarget( url ), };'), undefined);
});

test('versions: 1.3.1 and later 1.x are read, older and other majors are not', async () => {
  const { isSupportedVersion } = await import('../src/run/apiCapture.ts');
  for (const v of ['1.3.1', '1.3.9', '1.4.1', '1.10.0']) assert.equal(isSupportedVersion(v), true, v);
  for (const v of ['1.3.0', '1.2.9', '2.0.0', '0.9.0', '', null, 'latest']) assert.equal(isSupportedVersion(v), false, String(v));
});

test('the Playwright ES module import is rewritten whatever form the loader gives the source in', async () => {
  const { load } = (await import('../dist/esm-hooks.mjs' as string)) as { load: (url: string, context: object, next: () => Promise<{ source?: unknown }>) => Promise<{ source?: unknown }> };
  const rewrite = (url: string, loaded: { source?: unknown }) => load(url, {}, async () => loaded);
  const url = 'file:///app/tests/node_modules/playwright/test.mjs';
  const text = "export const x = 1;\nimport playwright from './test.js';\nexport const y = playwright.x;\n";
  const bytes = new TextEncoder().encode(text);
  const forms: [string, unknown][] = [
    ['string', text],
    ['Buffer', Buffer.from(text)],
    ['Uint8Array', bytes],
    ['ArrayBuffer', bytes.buffer],
    ['Buffer view into a larger pool', Buffer.concat([Buffer.from('xx'), Buffer.from(text)]).subarray(2)],
  ];
  for (const [what, source] of forms) {
    const out = await rewrite(url, { source });
    assert.equal(typeof out.source, 'string', what);
    assert.match(String(out.source), /__chimpRequire\(import\.meta\.url\)\('\.\/test\.js'\)/, what);
    assert.ok(!String(out.source).includes("import playwright from './test.js';"), what);
  }
});

test('other modules are left alone, and an unexpected Playwright file names what it found', async () => {
  const { load } = (await import('../dist/esm-hooks.mjs' as string)) as { load: (url: string, context: object, next: () => Promise<{ source?: unknown }>) => Promise<{ source?: unknown }> };
  const rewrite = (url: string, loaded: { source?: unknown }) => load(url, {}, async () => loaded);
  const other = { source: Buffer.from('import playwright from "./test.js";') };
  assert.equal(await rewrite('file:///a/b.mjs', other), other);
  const seen: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string) => (seen.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    const odd = { source: Buffer.from('export default 1;\n') };
    assert.equal(await rewrite('file:///app/node_modules/playwright/test.mjs', odd), odd);
  } finally {
    process.stderr.write = write;
  }
  assert.match(seen.join(''), /unexpected shape.*Found: "export default 1;/);
});

test('a Playwright file that was already rewritten is left alone, without a warning', async () => {
  const { load } = (await import('../dist/esm-hooks.mjs' as string)) as { load: (url: string, context: object, next: () => Promise<{ source?: unknown }>) => Promise<{ source?: unknown }> };
  const url = 'file:///app/tests/node_modules/playwright/test.mjs';
  const text = "/** header */\nimport playwright from './test.js';\nexport const y = playwright.x;\n";
  const first = await load(url, {}, async () => ({ source: Buffer.from(text) }));
  const seen: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string) => (seen.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    const second = await load(url, {}, async () => first);
    assert.equal(second, first);
  } finally {
    process.stderr.write = write;
  }
  assert.deepEqual(seen, []);
  assert.equal(String(first.source).split('__chimpRequire(import.meta.url)').length, 2, 'rewritten once');
});

test('a CommonJS module without a source gets one only on the Node versions that refuse it', async () => {
  const { load } = (await import('../dist/esm-hooks.mjs' as string)) as { load: (url: string, context: object, next: () => Promise<{ source?: unknown; format?: string }>) => Promise<{ source?: unknown; format?: string }> };
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  const { join } = await import('node:path');
  const file = join(mkdtempSync(join((await import('node:os')).tmpdir(), 'chimp-')), 'dep.cjs');
  writeFileSync(file, 'module.exports = 1;\n');
  const out = await load(pathToFileURL(file).href, {}, async () => ({ format: 'commonjs', source: undefined }));
  const own = await load('file:///app/node_modules/playwright-core/lib/x.js', {}, async () => ({ format: 'commonjs', source: undefined }));
  assert.equal(own.source, undefined, "Playwright's own files are never given a source");
  const reporter = await load(pathToFileURL(join(process.cwd(), 'dist', 'reporter.cjs')).href, {}, async () => ({ format: 'commonjs', source: undefined }));
  assert.equal(reporter.source, undefined, "the CLI's own reporter is never given a source");
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major === 22 && minor >= 15 && minor < 23) assert.equal(String(out.source), 'module.exports = 1;\n');
  else assert.equal(out.source, undefined);
});
