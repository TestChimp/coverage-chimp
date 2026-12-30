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
