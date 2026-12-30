/**
 * Node evaluates CommonJS imported from an ES module without calling `Module.prototype.load`, so the preload would
 * never see `playwright/test` in ES module specs. Make `playwright/test.mjs` use `require` instead.
 */
const PLAYWRIGHT_TEST_ESM = /\/node_modules\/playwright\/test\.mjs$/;
const IMPORT = "import playwright from './test.js';";
const REQUIRE = [
  "import { createRequire as __chimpRequire } from 'node:module';",
  "const playwright = __chimpRequire(import.meta.url)('./test.js');",
].join('\n');

export function rewrite<T extends { source?: unknown }>(url: string, loaded: T): T {
  if (!PLAYWRIGHT_TEST_ESM.test(url)) return loaded;
  const source = String(loaded.source);
  if (!source.includes(IMPORT)) {
    process.stderr.write(`coverage-chimp: ${url} has an unexpected shape, ES module tests will not be measured.\n`);
    return loaded;
  }
  return { ...loaded, source: source.replace(IMPORT, REQUIRE) };
}

export { addOrigin } from './origin.ts';
