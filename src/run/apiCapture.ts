/**
 * Whether API calls were captured in a way we can read. The preload changes a line of TestChimp's fixture as it loads,
 * so this is only so for a version we know, and only when that line was found. Never "measured" on a guess.
 */

/**
 * Versions of `@testchimp/playwright` that can be read: 1.3.0 and later 1.x (1.3.0 and 1.3.1 capture calls with the same code). The line we change must still be found
 * (checked per file below), so a release that moves it is "not measured", never guessed. A new major is not trusted.
 */
export function isSupportedVersion(version: string | null): boolean {
  const m = /^1\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version ?? '');
  if (!m) return false;
  const minor = Number(m[1]);
  return minor >= 3;
}

/** The two files of the fixture that capture calls: those of pages, and those of the `request` fixture. */
export const CAPTURE_FILES = ['capture', 'request-capture'];

/** What the preload noted as it loaded one of them. */
export interface CaptureNote {
  file: string;
  version: string | null;
  /** The line was found and changed. */
  changed: boolean;
  /** It is the copy that the CLI brings, not one in the project. Only that copy records calls. */
  own?: boolean;
}

export type ApiCapture = { status: 'measured' } | { status: 'not_measured'; reason: string };

export function judgeApiCapture(all: CaptureNote[]): ApiCapture {
  const notes = all.filter((n) => n.own !== false);
  const bad = notes.find((n) => !n.changed || !isSupportedVersion(n.version));
  if (bad) {
    const version = /^[\w.+-]{1,30}$/.test(bad.version ?? '') ? ` (${bad.version})` : '';
    return { status: 'not_measured', reason: `This @testchimp/playwright version${version} is not supported for API calls yet. It needs 1.3.0 or a later 1.x: run \`npm i -D @testchimp/playwright@latest\` in the project and try again.` };
  }
  if (!CAPTURE_FILES.every((file) => notes.some((n) => n.file === file))) {
    return { status: 'not_measured', reason: "TestChimp's API capture did not load, so no calls could be recorded." };
  }
  return { status: 'measured' };
}
