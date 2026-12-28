/** Status rules that a real run reaches only with tools this machine may not have. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectorResults, type Evidence } from '../src/run/collectors.ts';

const component = (name: string, collector: object) => ({ name, sourceRoots: [name], collectors: [collector] });
const project: any = {
  root: '/repo',
  config: {
    components: [
      component('go', { type: 'go-cover', mode: 'deferred', coverDir: 'out' }),
      component('docker', { type: 'coverage-py', dataDir: 'out', container: 'api' }),
      component('py', { type: 'coverage-py', dataDir: 'out' }),
    ],
  },
};
const evidence: Evidence = {
  inspect: [],
  busyPorts: new Set(),
  inspectors: [],
  closed: [{ componentName: 'py', collectorType: 'coverage-py', status: 'CODE_COLLECTOR_OK' }],
  serverCodeRan: new Set(),
  problems: new Map(),
  jacocoRefused: false,
};

test('deferred collectors we cannot finish are not supported, and an empty Python result is not measured', () => {
  const [go, docker, py] = collectorResults(project, evidence);
  assert.equal(go!.status, 'not_supported');
  assert.equal(docker!.status, 'not_supported');
  assert.equal(py!.status, 'not_measured');
  assert.match(py!.reason!, /ran none of the code/);
  const ran = collectorResults(project, { ...evidence, serverCodeRan: new Set(['py']) });
  assert.equal(ran[2]!.status, 'measured');
  const killed = collectorResults(project, { ...evidence, serverCodeRan: new Set(['py']), pythonCutShort: 'killed' });
  assert.match(killed[2]!.reason!, /killed/);
});
