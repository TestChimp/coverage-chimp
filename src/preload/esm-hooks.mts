/** Loader hook for Node versions without `module.registerHooks`. */
import type { LoadHook } from 'node:module';
import { rewrite } from './rewrite.cts';

export const load: LoadHook = async (url, context, nextLoad) => rewrite(url, await nextLoad(url, context));
