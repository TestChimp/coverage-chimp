/** Which component a Python process belongs to, where that can be said with certainty. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describePython, judge } from '../src/run/pythonProcesses.ts';

const components = [
  { name: 'api', roots: ['/repo/api'] },
  { name: 'worker', roots: ['/repo/worker'] },
];
const names = (set: Set<string>) => [...set].sort();

test('what a Python process runs and why it has no hook are read from its arguments', () => {
  const about = (...argv: string[]) => {
    const found = describePython(['/usr/bin/python3', ...argv]);
    return found === 'tool' ? found : [found.script, found.runs, found.flag];
  };
  assert.deepEqual(about('-IB', 'api/main.py'), ['api/main.py', 'api/main.py', '-I']);
  assert.deepEqual(about('-X', 'dev', '-m', 'coverage', 'run', '--branch', 'api/main.py'), ['api/main.py', 'api/main.py', undefined]);
  assert.deepEqual(about('-S', '-m', 'uvicorn', 'main:app'), [undefined, '-m uvicorn', '-S']);
  assert.deepEqual(about('-c', 'password = 1', 'api/main.py'), [undefined, '-c', undefined]);
  assert.deepEqual(about('-E', '/venv/bin/gunicorn', '-c', 'conf.py'), [undefined, 'gunicorn', '-E']);
  assert.deepEqual(about('-m', 'http.server', '8000'), [undefined, '-m http.server', undefined]);
  for (const launcher of ['poetry', 'honcho', 'invoke', 'supervisord', 'nox']) assert.equal(about(`/usr/bin/${launcher}`, 'x'), 'tool');
});

test('a process without the hook blocks unless a hooked one comes from it', () => {
  const seen = [
    { pid: 10, ancestors: [1] },
    { pid: 12, ancestors: [11, 10, 1] },
    { pid: 13, ancestors: [1] },
  ];
  const hooked = [{ pid: 12, name: 'x', mains: [], files: [] }];
  assert.deepEqual(judge(components, hooked, seen).unvouched.map((p) => p.pid), [13]);
});

test('a component is run by the servers that ran its code, and has its own when one belongs to it', () => {
  const server = { pid: 1, name: 'api/main.py', mains: ['/repo/api/main.py'], files: ['/repo/api/a.py', '/repo/worker/w.py'] };
  const { ran } = judge(components, [server], []);
  assert.deepEqual(ran.get('api'), { own: true, servers: ['api/main.py'] });
  assert.deepEqual(ran.get('worker'), { own: false, servers: ['api/main.py'] });
  // With nothing to say where it belongs, a process that ran one component's code alone is that component's.
  assert.equal(judge(components, [{ pid: 1, name: 'x', mains: [], files: ['/repo/api/a.py'] }], []).ran.get('api')!.own, true);
  assert.equal(judge(components, [{ pid: 1, name: 'x', mains: [], cwd: '/repo/worker', files: server.files }], []).ran.get('worker')!.own, true);
  assert.equal(judge(components, [server], []).ran.has('other'), false);
});
