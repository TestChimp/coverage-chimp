/**
 * Node evaluates CommonJS imported from an ES module without calling `Module.prototype.load`, so the preload would
 * never see `playwright/test` in ES module specs. Make `playwright/test.mjs` use `require` instead.
 */
const PLAYWRIGHT_TEST_ESM = /\/node_modules\/playwright\/test\.mjs$/;
const IMPORT = "import playwright from './test.js';";
const MARK = '__chimpRequire';
const REQUIRE = [
  "import { createRequire as __chimpRequire } from 'node:module';",
  "const playwright = __chimpRequire(import.meta.url)('./test.js');",
].join('\n');

/** The text of a loader's `source`, which Node gives as a string, a Buffer, another typed array or an ArrayBuffer. */
function sourceText(source: unknown): string | undefined {
  if (typeof source === 'string') return source;
  if (ArrayBuffer.isView(source)) return Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString('utf8');
  if (source instanceof ArrayBuffer) return Buffer.from(source).toString('utf8');
  return undefined;
}

export function rewrite<T extends { source?: unknown }>(url: string, loaded: T): T {
  if (!PLAYWRIGHT_TEST_ESM.test(url)) return loaded;
  const source = sourceText(loaded.source);
  // Two hooks can be registered on one run (the loader thread loads this preload too), so the second one sees a file
  // that the first has already rewritten.
  if (source !== undefined && source.includes(MARK) && !source.includes(IMPORT)) return loaded;
  if (source === undefined || !source.includes(IMPORT)) {
    const found = source === undefined ? `no text (${Object.prototype.toString.call(loaded.source)})` : JSON.stringify(source.slice(0, 80));
    process.stderr.write(`coverage-chimp: ${url} has an unexpected shape, ES module tests will not be measured. Found: ${found}\n`);
    return loaded;
  }
  return { ...loaded, source: source.replace(IMPORT, REQUIRE) };
}

export { addOrigin } from './origin.ts';
