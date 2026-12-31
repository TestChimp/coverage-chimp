// Runs before `npm test`: installs only what the tests need and this machine does not have yet.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const at = (...p) => path.join(root, ...p);
const run = (cmd, args, cwd = root) => {
  console.log(`setup: ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
};

const gitVersion = /(\d+)\.(\d+)/.exec(execFileSync('git', ['--version'], { encoding: 'utf8' }));
if (Number(gitVersion?.[1]) < 2 || (Number(gitVersion?.[1]) === 2 && Number(gitVersion?.[2]) < 30)) {
  console.error(`The tests need git 2.30 or newer, and ${execFileSync('which', ['git'], { encoding: 'utf8' }).trim()} is ${gitVersion?.[0]}. Put a newer git first on PATH.`);
  process.exit(1);
}

for (const version of ['latest', 'v140']) {
  if (!fs.existsSync(at('test', 'playwrights', version, 'node_modules'))) run('npm', ['ci', '--prefix', `test/playwrights/${version}`]);
}
if (!fs.existsSync(at('test', 'python', '.venv', 'bin', 'coverage'))) {
  run('python3', ['-m', 'venv', 'test/python/.venv']);
  run(at('test', 'python', '.venv', 'bin', 'pip'), ['install', '-q', '-r', 'test/python/requirements.txt']);
}
if (!process.env.CHIMP_TEST_CHROMIUM && !fs.existsSync('/opt/pw-browsers/chromium')) {
  const chromium = execFileSync('node', ['-e', "console.log(require('@playwright/test').chromium.executablePath())"], {
    cwd: at('test', 'playwrights', 'latest'),
    encoding: 'utf8',
  }).trim();
  if (!fs.existsSync(chromium)) run(at('test', 'playwrights', 'latest', 'node_modules', '.bin', 'playwright'), ['install', 'chromium'], at('test', 'playwrights', 'latest'));
}
