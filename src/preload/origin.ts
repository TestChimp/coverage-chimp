/**
 * The two places in TestChimp's fixture that keep only the path of a captured call: `endpoint: stripPath(url),` up to
 * 1.3.1 and `...maskedTarget(url),` (which also masks tokens) from 1.4.
 */
const KEEPS_PATH =
  /endpoint: (?:stripPath|\(0, capture_1\.stripPath\))\(url\),|\.\.\.(?:maskedTarget|\(0, capture_1\.maskedTarget\))\(url\),/;
/** Unreadable addresses give none, and such a call is left out of the report. */
const ORIGIN = 'origin: (() => { try { return new URL(url).origin; } catch { return undefined; } })(),';

/** Without the host it cannot be told whether a call was to the app or to someone else's service. */
export function addOrigin(source: string): string | undefined {
  return KEEPS_PATH.test(source) ? source.replace(KEEPS_PATH, (kept) => `${kept} ${ORIGIN}`) : undefined;
}
