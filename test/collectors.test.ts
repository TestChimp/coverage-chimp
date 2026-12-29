/** Status rules that a real run reaches only with tools this machine may not have. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  const python = { blocked: undefined as string | undefined, ran: new Set(['py']), notes: new Map([['py', 'a note']]) };
  const only = (change: Partial<typeof python>) => collectorResults(project, { ...ran, python: { ...python, ...change } })[2]!;
  assert.match(only({ blocked: 'ran without our hook' }).reason!, /without our hook/);
  assert.match(only({ ran: new Set() }).reason!, /ran none of the code/);
  assert.equal(only({}).status, 'measured');
  assert.equal(only({}).note, 'a note');
});

test('a worked out pair whose server cannot be placed is not measured', () => {
  const running: Evidence = { ...served, busyPorts: new Set([3000]), inspectors: [], workedOut: new Set([9229]) };
  const only = (change: object) =>
    collectorResults(node, { ...running, userServers: new Map([[9229, { id: 'ours', ...change }]]) })[0]!;
  assert.match(only({}).reason!, /could not be told where.*--inspect 3000:9229/);
  assert.equal(only({ cwd: '/repo/server' }).status, 'measured');
  assert.match(only({ cwd: '/repo' }).reason!, /not inside its sourceRoots.*--inspect 3000:9229/);
});

test('a worked out pair counts when the server is inside the component, or is the Next server of it', () => {
  const next: any = {
    root: '/repo',
    config: {
      components: [
        { ...component('server', { type: 'node-inspector', endpoints: ['127.0.0.1:9229'] }), framework: 'next', sourceRoots: ['src'] },
      ],
    },
  };
  const status = (project: any, script: string, cwd = '/repo') => {
    const inspectors = [{ ...served.inspectors[0]!, script, cwd }];
    return collectorResults(project, { ...served, inspectors, workedOut: new Set([9229]) })[0]!.status;
  };
  assert.equal(status(node, '/repo/server/index.js'), 'measured');
  assert.equal(status(node, '/repo/index.js', '/repo/server'), 'measured');
  assert.equal(status(node, '/repo/other/index.js'), 'not_measured');
  assert.equal(status(next, '/repo/.next/standalone/server.js', '/repo/.next/standalone'), 'measured');
  assert.equal(status(next, '/repo/node_modules/next/dist/bin/next'), 'measured');
  assert.equal(status(next, '/repo/apps/other/.next/standalone/server.js'), 'not_measured');
  assert.equal(status(next, '/repo/tools/mock.js'), 'not_measured');
  assert.equal(status(node, '/repo/.next/standalone/server.js'), 'not_measured');
});

test('a script of the same package as the sources is their server, unless the package is the root of a monorepo', () => {
  const status = (files: string[], script: string, root: string) => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'chimp-packages-'));
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), '{}');
    }
    const project: any = {
      root: repo,
      config: { components: [{ ...component('server', { type: 'node-inspector', endpoints: ['127.0.0.1:9229'] }), sourceRoots: [root] }] },
    };
    const inspectors = [{ ...served.inspectors[0]!, script: path.join(repo, script), cwd: repo }];
    const [result] = collectorResults(project, { ...served, inspectors, workedOut: new Set([9229]) });
    fs.rmSync(repo, { recursive: true, force: true });
    return result!.status;
  };
  const single = ['package.json', 'src/index.ts', 'dist/server.js'];
  assert.equal(status(single, 'dist/server.js', 'src'), 'measured');
  // Each package of a monorepo, and not the root of it.
  const packages = ['package.json', 'packages/api/package.json', 'packages/web/package.json'];
  assert.equal(status(packages, 'packages/api/dist/server.js', 'packages/api/src'), 'measured');
  assert.equal(status(packages, 'packages/web/server.cjs', 'packages/api'), 'not_measured');
  assert.equal(status(packages, 'boot.js', 'src'), 'not_measured');
  assert.equal(status(['package.json', 'services/a/package.json'], 'scripts/mock.js', 'src'), 'not_measured');
  // Packages without a package.json of their own are still several.
  assert.equal(status(['package.json', 'packages/api/a.js', 'packages/web/b.js'], 'packages/web/b.js', 'packages/api'), 'not_measured');
});
