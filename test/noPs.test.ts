/** Cleanup on a machine without `ps`, as in slim container images. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CLI, addSlowSpec, alive, makeToy, readOut, start, tempDir, until } from './helpers.ts';

/** A PATH with what the toy needs and nothing else. */
function pathWithoutPs(): string {
  const bin = tempDir('chimp-bin');
  for (const name of ['node', 'git', 'env', 'sleep']) {
    const real = name === 'node' ? process.execPath : execFileSync('which', [name], { encoding: 'utf8' }).trim();
    fs.symlinkSync(real, path.join(bin, name));
  }
  return bin;
}

// Slim Linux images only: macOS always has ps, and its processes are found through it.
test('a killed Playwright is cleaned up without ps, and the CLI ends', { timeout: 90_000, skip: process.platform !== 'linux' && 'Linux only' }, async () => {
  const toy = await makeToy('toy-webserver');
  addSlowSpec(toy);
  delete toy.env.COVERAGE_CHIMP_KEEP_RAW;
  toy.env.PATH = pathWithoutPs();
  const { child, done } = start([CLI, 'run', '--tests', toy.dir, '--run-dir', toy.runDir, '--json', '--', 'slow'], {
    env: toy.env,
  });
  await until('the slow test', () => fs.existsSync(path.join(toy.out, 'started')));
  const { runner, worker } = readOut(toy, 'started');
  const server = readOut(toy, 'server.json').pid;
  const limit = setTimeout(() => child.kill('SIGKILL'), 30_000);
  process.kill(runner, 'SIGKILL');
  const result = await done;
  clearTimeout(limit);
  try {
    assert.equal(result.code, 1, `did not end by itself: ${result.stderr}`);
    assert.match(JSON.parse(result.stdout).error, /SIGKILL/);
    await until('server and worker to end', () => !alive(server) && !alive(worker), 10);
    for (const name of ['collector.jsonl', 'coverage', 'test-results']) {
      assert.ok(!fs.existsSync(path.join(toy.runDir, name)), `${name} is left behind`);
    }
  } finally {
    if (alive(server)) process.kill(server, 'SIGKILL');
  }
});
