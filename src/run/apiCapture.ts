/**
 * Whether API calls were captured in a way we can read. The preload changes a line of TestChimp's fixture as it loads,
 * so this is only so for a version we know, and only when that line was found. Never "measured" on a guess.
 */

/** Versions of `@testchimp/playwright` that the change was tried on. */
const KNOWN_VERSIONS = ['1.3.1', '1.4.1'];

/** The two files of the fixture that capture calls: those of pages, and those of the `request` fixture. */
export const CAPTURE_FILES = ['capture', 'request-capture'];

/** What the preload noted as it loaded one of them. */
export interface CaptureNote {
  file: string;
  version: string | null;
  /** The line was found and changed. */
  changed: boolean;
}

export type ApiCapture = { status: 'measured' } | { status: 'not_measured'; reason: string };

export function judgeApiCapture(notes: CaptureNote[]): ApiCapture {
  const bad = notes.find((n) => !n.changed || !KNOWN_VERSIONS.includes(n.version ?? ''));
  if (bad) {
    const version = /^[\w.+-]{1,30}$/.test(bad.version ?? '') ? ` (${bad.version})` : '';
    return { status: 'not_measured', reason: `This @testchimp/playwright version${version} is not supported for API calls yet.` };
  }
  if (!CAPTURE_FILES.every((file) => notes.some((n) => n.file === file))) {
    return { status: 'not_measured', reason: "TestChimp's API capture did not load, so no calls could be recorded." };
  }
  return { status: 'measured' };
}
