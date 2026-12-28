/** The folder one run writes into. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliError } from '../errors.js';

/** Present in every folder we made, so we never take over one that someone else uses. */
const MARKER = '.coverage-chimp-run';

/** Everything holding values from the run: what the tests sent us and what the TestChimp packages left behind. */
// `test-results` is where we point Playwright's output: its traces and error files can hold bodies, tokens and source.
const RAW = ['collector.jsonl', 'coverage', 'cache', 'tools', 'home', 'batch-id', 'test-results', 'python', 'tmp'];

export function defaultRunsDir(): string {
  return path.join(os.homedir(), '.coverage-chimp', 'runs');
}

/** The path with symlinks resolved, for a path that may not exist yet. */
function real(file: string): string {
  if (fs.existsSync(file)) return fs.realpathSync(file);
  const parent = path.dirname(file);
  return parent === file ? file : path.join(real(parent), path.basename(file));
}

function isInside(file: string, folder: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function repoRoot(testsDir: string): string {
  for (let dir = testsDir; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
  }
  return testsDir;
}

export function prepareRunDir(requested: string, testsDir: string): string {
  const runDir = path.resolve(requested);
  const target = real(runDir);
  // Our own folder is allowed even for someone who keeps their home folder in git.
  if (!isInside(target, real(defaultRunsDir())) && isInside(target, repoRoot(real(testsDir)))) {
    throw new CliError(`The run folder cannot be inside the repo: ${runDir}`, 2);
  }
  const found = fs.statSync(runDir, { throwIfNoEntry: false });
  if (found && !(found.isDirectory() && (fs.existsSync(path.join(runDir, MARKER)) || !fs.readdirSync(runDir).length))) {
    throw new CliError(`The run folder exists and is not one of ours: ${runDir}`, 2);
  }
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runDir, 0o700);
  fs.writeFileSync(path.join(runDir, MARKER), '');
  return runDir;
}

export function removeRawData(runDir: string): void {
  for (const name of RAW) fs.rmSync(path.join(runDir, name), { recursive: true, force: true });
}

/** The user's cached JaCoCo tool is copied into the run folder, so it is read and never written. */
export function copyCachedTools(runDir: string): void {
  const cached = path.join(os.homedir(), '.testchimp', 'tools');
  if (!fs.existsSync(cached)) return;
  for (const name of fs.readdirSync(cached)) {
    if (!/^jacococli-.*\.jar$/.test(name)) continue;
    fs.mkdirSync(path.join(runDir, 'tools'), { recursive: true });
    fs.copyFileSync(path.join(cached, name), path.join(runDir, 'tools', name));
  }
}
