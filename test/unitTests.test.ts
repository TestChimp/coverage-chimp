import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { describeStep, readUnitTests, runUnitTests, unitTestEnv } from '../src/run/unitTests.ts';

function repoWith(config: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-unit-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.mkdirSync(path.join(dir, '.testchimp'));
  fs.writeFileSync(path.join(dir, '.testchimp', 'coverage.json'), JSON.stringify(config));
  fs.mkdirSync(path.join(dir, 'api'));
  return dir;
}

const node = process.execPath;

describe('unitTests config', () => {
  it('is an empty plan without the key or the file', () => {
    assert.deepEqual(readUnitTests(repoWith({ components: [] })), { steps: [], errors: [] });
    assert.deepEqual(readUnitTests(os.tmpdir()).steps, []);
  });

  it('reads a command with defaults', () => {
    const plan = readUnitTests(repoWith({ unitTests: [{ component: 'api', cwd: 'api', command: ['npm', 'run', 'test:coverage'] }] }));
    assert.deepEqual(plan.errors, []);
    assert.deepEqual(plan.steps, [{ component: 'api', cwd: 'api', command: ['npm', 'run', 'test:coverage'], timeoutSeconds: 600 }]);
    assert.equal(describeStep(plan.steps[0]!), 'api: npm run test:coverage in api');
  });

  it('refuses a string command, an absolute or outside cwd and a bad timeout', () => {
    const plan = readUnitTests(
      repoWith({
        unitTests: [
          { command: 'npm test' },
          { command: ['npm', 'test'], cwd: '/etc' },
          { command: ['npm', 'test'], cwd: '../other' },
          { command: ['npm', 'test'], timeoutSeconds: 99999 },
        ],
      }),
    );
    assert.deepEqual(plan.steps, []);
    assert.equal(plan.errors.length, 4);
  });

  it('does not show the arguments past the third word', () => {
    const shown = describeStep({ cwd: '.', command: ['npx', 'jest', '--coverage', '--token=secret'], timeoutSeconds: 5 });
    assert.equal(shown, 'npx jest --coverage ...');
  });

  it('drops TestChimp settings from the environment', () => {
    const env = unitTestEnv({ PATH: '/bin', TESTCHIMP_API_KEY: 'x', COVERAGE_CHIMP_EMAIL: 'a@b.c' });
    assert.deepEqual(Object.keys(env).sort(), ['CI', 'PATH']);
  });
});

describe('runUnitTests', () => {
  it('runs the command in its folder and reports the exit code', async () => {
    const dir = repoWith({
      unitTests: [{ cwd: 'api', command: [node, '-e', "require('fs').writeFileSync('ran.txt', process.env.TESTCHIMP_X ?? 'clean')"] }],
    });
    process.env.TESTCHIMP_X = 'leak';
    const said: string[] = [];
    const results = await runUnitTests(readUnitTests(dir), dir, (t) => said.push(t));
    delete process.env.TESTCHIMP_X;
    assert.equal(results[0]!.exitCode, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'api', 'ran.txt'), 'utf8'), 'clean');
    // The file it wrote is new in the repo, and the person is told.
    assert.match(said.join(''), /left 1 new or changed file/);
  });

  it('goes on after a failing step and reports a missing program', async () => {
    const dir = repoWith({
      unitTests: [{ command: [node, '-e', 'process.exit(3)'] }, { command: ['definitely-not-a-program-xyz'] }],
    });
    const said: string[] = [];
    const results = await runUnitTests(readUnitTests(dir), dir, (t) => said.push(t));
    assert.equal(results[0]!.exitCode, 3);
    assert.equal(results[1]!.exitCode, null);
    assert.match(results[1]!.problem ?? '', /could not start/);
  });

  it('stops a command that runs out of time', async () => {
    const dir = repoWith({ unitTests: [{ command: [node, '-e', 'setInterval(() => {}, 1000)'], timeoutSeconds: 1 }] });
    const results = await runUnitTests(readUnitTests(dir), dir, () => {});
    assert.equal(results[0]!.timedOut, true);
    assert.match(results[0]!.problem ?? '', /stopped after 1 seconds/);
  });
});
