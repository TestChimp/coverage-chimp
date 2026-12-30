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

/** The two places in TestChimp's fixture that keep only the path of a captured call. */
const KEEPS_PATH = /endpoint: (?:stripPath|\(0, capture_1\.stripPath\))\(url\),/;
/** Unreadable addresses give none, and such a call is left out of the report. */
const ORIGIN = 'origin: (() => { try { return new URL(url).origin; } catch { return undefined; } })(),';

/** Without the host it cannot be told whether a call was to the app or to someone else's service. */
export function addOrigin(source: string): string | undefined {
  return KEEPS_PATH.test(source) ? source.replace(KEEPS_PATH, (kept) => `${kept} ${ORIGIN}`) : undefined;
}
