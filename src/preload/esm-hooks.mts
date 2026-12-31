/** Loader hook for Node versions without `module.registerHooks`. */
import { readFileSync } from 'node:fs';
import type { LoadHook } from 'node:module';
import { fileURLToPath } from 'node:url';

import { rewrite } from './rewrite.cts';

/**
 * Node 22.15 to 22.22 refuse a CommonJS module that a loader hook returns without a source, which is how
 * Playwright's own loading of a CommonJS dependency from an ES module config reaches the hook ("Expected a string,
 * an ArrayBuffer, or a TypedArray to be returned for the "source" from the "load" hook"). Node 22.23 and 22.14 accept it.
 */
function needsCommonJsSource(): boolean {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major === 22 && minor >= 15 && minor < 23;
}

/** Playwright's own files are loaded as before: handing their source over changes their load order and breaks Playwright 1.40. */
const PLAYWRIGHT_OWN = /[\\/]node_modules[\\/](?:playwright|playwright-core|@playwright[\\/][^\\/]+)[\\/]/;

/** The CLI's own files (the reporters among them) are loaded as before too. */
const OWN_DIR = new URL('.', import.meta.url).href;

export const load: LoadHook = async (url, context, nextLoad) => {
  const loaded = await nextLoad(url, context);
  if (loaded.source == null && loaded.format === 'commonjs' && url.startsWith('file:') && needsCommonJsSource() && !PLAYWRIGHT_OWN.test(url) && !url.startsWith(OWN_DIR)) {
    try {
      return { ...loaded, source: readFileSync(fileURLToPath(url)) };
    } catch {
      // Leave it to Node, which reports the unreadable file itself.
    }
  }
  return rewrite(url, loaded);
};
