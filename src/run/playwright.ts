/** Finds the project's own Playwright and runs it. */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CliError } from '../errors.js';

export interface Playwright {
  cli: string;
  version: string;
}

const MINIMUM = [1, 40] as const;
const PACKAGES = [path.join('@playwright', 'test'), 'playwright'];

/** The nearest installed Playwright at or above the tests folder, which is what `npx playwright` would run. */
export function findPlaywright(testsDir: string): Playwright {
  for (let dir = testsDir; ; dir = path.dirname(dir)) {
    for (const name of PACKAGES) {
      const root = path.join(dir, 'node_modules', name);
      const manifest = path.join(root, 'package.json');
      if (!fs.existsSync(manifest)) continue;
      const { version } = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { version: string };
      requireSupported(version);
      return { cli: path.join(root, 'cli.js'), version };
    }
    if (dir === path.dirname(dir)) break;
  }
  throw new CliError(`Playwright was not found in ${testsDir} or above it. Install the project's dependencies first.`, 2);
}

function requireSupported(version: string): void {
  const [major = 0, minor = 0] = version.split('.').map((part) => Number.parseInt(part, 10));
  if (major > MINIMUM[0] || (major === MINIMUM[0] && minor >= MINIMUM[1])) return;
  throw new CliError(`This project uses Playwright ${version}. Coverage Chimp needs ${MINIMUM.join('.')} or newer.`, 1);
}

export function startPlaywright(
  playwright: Playwright,
  options: { testsDir: string; args: string[]; env: NodeJS.ProcessEnv; outputToStderr: boolean },
): ChildProcess {
  const out = options.outputToStderr ? 2 : 'inherit';
  return spawn(process.execPath, [playwright.cli, 'test', ...options.args], {
    cwd: options.testsDir,
    env: options.env,
    stdio: ['ignore', out, 'inherit'],
    // Its own process group, so a Ctrl+C reaches it once, passed on by us.
    detached: true,
  });
}
