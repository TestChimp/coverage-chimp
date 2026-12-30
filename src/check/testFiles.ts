/**
 * The files that make up the suite: the test files, what else is in the test folders, and what they import by a
 * relative path. Nothing outside the repo is read, through a symlink or otherwise, and nothing in `node_modules`.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface SuiteFile {
  path: string;
  text: string;
  /** A file with tests in it, and not a helper of one. */
  isTest: boolean;
  /** Named like a test, but Playwright did not list it and no suite file imports it, so it does not run. */
  unrun: boolean;
  /** Other suite files it imports. */
  imports: string[];
}

const SCRIPT = /\.(c?js|mjs|jsx|c?ts|mts|tsx)$/;
const TEST_NAME = /\.(spec|test|setup|e2e)\.[cm]?[jt]sx?$/;
const SKIPPED = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'test-results', 'playwright-report']);
const IMPORT = /(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*|\bimport\s+)['"](\.{1,2}(?:\/[^'"\n]*)?)['"]/g;
const MAX_FILES = 5000;
const MAX_BYTES = 1024 * 1024;

export interface Suite {
  files: SuiteFile[];
  /** There were more files than are read. */
  cut: boolean;
}

/**
 * `listed` are the files Playwright named. `testDirs` are read whole, unless a folder is where the config or the repo
 * is, since that is the whole project; then only files named like tests are looked for.
 */
export function readSuite(root: string, testDirs: string[], configDir: string, listed: string[]): Suite {
  const realRoot = fs.realpathSync(root);
  const within = (file: string): string | undefined => {
    let real: string;
    try {
      real = fs.realpathSync(file);
    } catch {
      return undefined;
    }
    const relative = path.relative(realRoot, real);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
    return relative.split(path.sep).includes('node_modules') ? undefined : real;
  };

  const queue = new Map<string, boolean>();
  let cut = false;
  const add = (file: string, isTest: boolean) => {
    const real = SCRIPT.test(file) ? within(file) : undefined;
    if (!real) return undefined;
    if (!queue.has(real) && queue.size >= MAX_FILES) {
      cut = true;
      return undefined;
    }
    queue.set(real, isTest || !!queue.get(real));
    return real;
  };

  for (const file of listed) add(file, true);
  const walked = new Set<string>();
  for (const dir of testDirs) {
    const real = within(dir);
    if (!real) continue;
    const whole = real !== realRoot && real !== within(configDir);
    walk(real, walked, (file) => {
      const named = TEST_NAME.test(file);
      // Listed files say which are tests. The names are for when Playwright could not list.
      if (whole || named) add(file, named && !listed.length);
    });
  }

  const files: SuiteFile[] = [];
  // A map visits what is added while it is being walked.
  for (const [file, isTest] of queue) {
    let text = '';
    try {
      if (fs.statSync(file).size > MAX_BYTES) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const imports = [...text.matchAll(IMPORT)].flatMap(([, specifier]) => {
      const target = resolve(path.resolve(path.dirname(file), specifier!));
      const added = target && add(target, false);
      return added ? [added] : [];
    });
    files.push({ path: file, text, isTest, unrun: false, imports });
  }
  const imported = new Set(files.flatMap((f) => f.imports));
  for (const file of files) {
    file.unrun = !!listed.length && !file.isTest && TEST_NAME.test(file.path) && !imported.has(file.path);
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files, cut };
}

/** Symlinks are not followed: what they point to inside the repo is found where it is. */
function walk(dir: string, seen: Set<string>, visit: (file: string) => void): void {
  if (seen.has(dir) || seen.size > MAX_FILES) return;
  seen.add(dir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED.has(entry.name) && !entry.name.startsWith('.')) walk(file, seen, visit);
    } else if (entry.isFile() && SCRIPT.test(entry.name) && !entry.name.endsWith('.d.ts')) visit(file);
  }
}

function resolve(base: string): string | undefined {
  const endings = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts', '.cts', '.jsx'];
  const candidates = [
    base,
    // TypeScript with ES modules imports `./x.js` for `x.ts`.
    base.replace(/\.([cm]?)js$/, '.$1ts'),
    ...endings.map((e) => base + e),
    ...endings.map((e) => path.join(base, `index${e}`)),
  ];
  return candidates.find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}
