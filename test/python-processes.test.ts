/** Which component a Python process belongs to, where that can be said with certainty. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describePython, judge } from '../src/run/pythonProcesses.ts';

const components = [
  { name: 'api', roots: ['/repo/api'] },
  { name: 'worker', roots: ['/repo/worker'] },
];
const names = (set: Set<string>) => [...set].sort();

test('the script a Python process runs is read from its arguments only when that is certain', () => {
  const script = (...argv: string[]) => {
    const found = describePython(['/usr/bin/python3', ...argv]);
    return found === 'tool' ? found : found.script;
  };
  assert.equal(script('-I', 'api/main.py'), 'api/main.py');
  assert.equal(script('-X', 'dev', '-m', 'coverage', 'run', '--branch', 'api/main.py', '--port', '1'), 'api/main.py');
  assert.equal(script('-m', 'uvicorn', 'main:app'), undefined);
  assert.equal(script('-c', 'import server', 'api/main.py'), undefined);
  assert.equal(script('/venv/bin/gunicorn', '-c', 'conf.py'), undefined);
  assert.equal(script('-m', 'http.server', '8000'), 'tool');
  for (const launcher of ['poetry', 'honcho', 'invoke', 'supervisord', 'nox']) assert.equal(script(`/usr/bin/${launcher}`, 'x'), 'tool');
});

test('a process without the hook blocks unless its script and folder are known to be outside every source root', () => {
  const blocked = (script?: string, cwd?: string) => judge(components, [], [{ script, cwd }]).blocked;
  assert.equal(blocked('/repo/worker/main.py', '/repo'), true);
  assert.equal(blocked(undefined, '/repo'), true);
  // Where it started is not known, so a relative script cannot be placed.
  assert.equal(blocked('stubs/stub.py'), true);
  assert.equal(blocked('/elsewhere/stub.py', '/repo/api'), true);
  assert.equal(blocked('/repo/stubs/stub.py', '/repo'), false);
  assert.deepEqual(judge(components, [], [{ script: '/repo/stubs/stub.py', cwd: '/repo' }]).outside, ['/repo/stubs/stub.py']);
});

test('a component is run by the servers that ran its code, and has its own when one belongs to it', () => {
  const server = { name: 'api/main.py', mains: ['/repo/api/main.py'], files: ['/repo/api/a.py', '/repo/worker/w.py'] };
  const { ran } = judge(components, [server], []);
  assert.deepEqual(ran.get('api'), { own: true, servers: ['api/main.py'] });
  assert.deepEqual(ran.get('worker'), { own: false, servers: ['api/main.py'] });
  // With nothing to say where it belongs, a process that ran one component's code alone is that component's.
  assert.equal(judge(components, [{ name: 'x', mains: [], files: ['/repo/api/a.py'] }], []).ran.get('api')!.own, true);
  assert.equal(judge(components, [{ name: 'x', mains: [], cwd: '/repo/worker', files: server.files }], []).ran.get('worker')!.own, true);
  assert.equal(judge(components, [server], []).ran.has('other'), false);
});
