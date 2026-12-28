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
  userServers: new Map(),
  seen: [],
  exited: new Set(),
  holdTimedOut: false,
  closed: [{ componentName: 'py', collectorType: 'coverage-py', status: 'CODE_COLLECTOR_OK' }],
  serverCodeRan: new Set(),
  problems: new Map(),
  jacocoRefused: false,
  pythonHooked: true,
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

const node: any = {
  root: '/repo',
  config: { components: [component('server', { type: 'node-inspector', endpoints: ['127.0.0.1:9229'] })] },
};
const served: Evidence = {
  ...evidence,
  inspect: [{ appPort: 3000, inspectorPort: 9229 }],
  inspectors: [{ appPort: 3000, inspectorPort: 9229, opened: true, id: 'ours' }],
  closed: [{ componentName: 'server', collectorType: 'node-inspector', status: 'CODE_COLLECTOR_OK' }],
  seen: [{ endpoint: '127.0.0.1:9229', before: ['ours'], after: ['ours'] }],
};

test('a node server is measured only when the process that was read is the one that reported', () => {
  const only = (change: Partial<Evidence>) => collectorResults(node, { ...served, ...change })[0]!;
  assert.equal(only({}).status, 'measured');
  const other = [{ endpoint: '127.0.0.1:9229', before: ['ours'], after: ['theirs'] }];
  assert.match(only({ seen: other }).reason!, /Another process answered/);
  assert.match(only({ seen: [] }).reason!, /not read while/);
  const twice = [...served.inspectors, { appPort: 3000, inspectorPort: 9229, opened: true, id: 'second' }];
  assert.match(only({ inspectors: twice }).reason!, /restarted/);
});

test('a Python result needs every server hooked and one of them to have run the code', () => {
  const ran = { ...evidence, serverCodeRan: new Set(['py']) };
  const python = { blocked: false, ran: new Set(['py']), notes: new Map([['py', 'a note']]) };
  const only = (change: Partial<typeof python>) => collectorResults(project, { ...ran, python: { ...python, ...change } })[2]!;
  assert.match(only({ blocked: true }).reason!, /without our hook/);
  assert.match(only({ ran: new Set() }).reason!, /ran none of the code/);
  assert.equal(only({}).status, 'measured');
  assert.equal(only({}).note, 'a note');
});
