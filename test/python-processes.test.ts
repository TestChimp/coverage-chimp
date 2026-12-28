/** Which component a Python process belongs to, where that can be said with certainty. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describePython, provenComponents, suspectComponents } from '../src/run/pythonProcesses.ts';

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
  assert.equal(script('/usr/bin/poetry', 'run', 'x'), 'tool');
});

test('a process without the hook casts doubt on one component only when its script is in it', () => {
  assert.deepEqual(names(suspectComponents([{ script: '/repo/worker/main.py' }], components)), ['worker']);
  assert.deepEqual(names(suspectComponents([{ script: '/repo/manage.py' }], components)), ['api', 'worker']);
  assert.deepEqual(names(suspectComponents([{}], components)), ['api', 'worker']);
  assert.deepEqual(names(suspectComponents([], components)), []);
});

test('with several components, only a process that ran code of one alone proves it', () => {
  assert.deepEqual(names(provenComponents([['/repo/api/a.py'], ['/repo/worker/w.py']], components)), ['api', 'worker']);
  assert.deepEqual(names(provenComponents([['/repo/api/a.py', '/repo/worker/w.py']], components)), []);
  assert.deepEqual(names(provenComponents([['/repo/api/a.py', '/elsewhere/x.py']], components)), ['api']);
});
