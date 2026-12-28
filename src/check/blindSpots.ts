/**
 * Places in the tests where browser code and API calls may go unrecorded. `@testchimp/playwright` 1.3.1 records through
 * the `page` fixture, so pages a test makes itself are missed. A later version may close some of these gaps: this file
 * is the one list of them.
 */
import type { Call } from './syntax.js';

export const BLIND_SPOT_KINDS = {
  'own-page': 'a page made with browser.newPage()',
  'own-context': 'a context made with browser.newContext(), and its pages',
  'browser-launch': 'a browser the test starts or connects to itself',
  'persistent-context': 'a persistent context',
  'page-in-beforeAll': 'a page or context made in beforeAll',
  'popup-or-second-tab': 'a popup or a second tab',
} as const;

export type BlindSpotKind = keyof typeof BLIND_SPOT_KINDS;

export interface BlindSpot {
  file: string;
  line: number;
  kind: BlindSpotKind;
}

const BROWSER_TYPE = /(^|\.)(chromium|firefox|webkit|_electron|_android|electron|browserType)$/i;
const BROWSER = /browser(\(\))?$/i;
const CONTEXT = /(context|ctx)(\(\))?$/i;

/** Cheap test for whether a file can have any. */
export const MAY_HAVE_BLIND_SPOTS = /newPage|newContext|launch|connect|popup|['"`]page['"`]/;

/** Looks at the calls of one file, in the order they are written. */
export function blindSpotFinder(): (call: Call) => BlindSpotKind | undefined {
  /** Variables holding a context the test made: their pages are that same gap. */
  const ownContexts = new Set<string>();
  return ({ object, name, args, inBeforeAll, assignedTo }) => {
    const made = (kind: BlindSpotKind) => (inBeforeAll ? 'page-in-beforeAll' : kind);
    switch (name) {
      case 'launch':
      case 'connect':
      case 'connectOverCDP':
        return BROWSER_TYPE.test(object) ? made('browser-launch') : undefined;
      case 'launchPersistentContext':
        return made('persistent-context');
      case 'newContext':
        // `request.newContext()` is for API calls, which are recorded.
        if (!BROWSER.test(object)) return undefined;
        if (assignedTo) ownContexts.add(assignedTo);
        return made('own-context');
      case 'newPage':
        if (ownContexts.has(object)) return undefined;
        if (BROWSER.test(object)) return made('own-page');
        return CONTEXT.test(object) ? made('popup-or-second-tab') : undefined;
      case 'waitForEvent':
      case 'on':
      case 'once': {
        const event = args[0]?.text.slice(1, -1);
        return event === 'popup' || (event === 'page' && CONTEXT.test(object)) ? 'popup-or-second-tab' : undefined;
      }
      default:
        return undefined;
    }
  };
}
