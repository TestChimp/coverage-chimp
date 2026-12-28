/** What became of each collector in the coverage config: measured, or why not. Never "measured" on a guess. */
import type { CollectorStatus, InspectorReport } from './collector.js';
import type { Project } from './deferred.js';

type CollectorConfig = Project['config']['components'][number]['collectors'][number];

export const isPython = (c: CollectorConfig) => c.type === 'coverage-py' && !c.container;

/** A collector that is finished after the server exits, in a way we do not handle. */
function isUnsupported(c: CollectorConfig): boolean {
  return (c.type === 'coverage-py' && !!c.container) || ('mode' in c && c.type !== 'coverage-py' && c.mode === 'deferred');
}

export interface CollectorResult {
  component: string;
  type: string;
  status: 'measured' | 'not_measured' | 'not_supported';
  reason?: string;
}

export interface Evidence {
  inspect: { appPort: number; inspectorPort: number }[];
  /** App ports something was listening on before the run. */
  busyPorts: Set<number>;
  inspectors: InspectorReport[];
  /** The last status the reporter or `coverage collect` gave each collector. */
  closed: CollectorStatus[];
  /** Components whose server evidence has at least one covered line. */
  serverCodeRan: Set<string>;
  /** A Python server was killed or is still running, so its data is incomplete. */
  pythonCutShort?: 'killed' | 'running';
  /** What `coverage collect` said, by component. */
  problems: Map<string, string>;
  jacocoRefused: boolean;
}

const NO_JACOCO =
  'The JaCoCo tool is not on this machine and Coverage Chimp does not download anything. ' +
  'Put jacococli in ~/.testchimp/tools to measure Java.';

const NO_PYTHON_DATA =
  'The server wrote no data. Coverage Chimp only measures a Python server that Playwright starts with webServer, ' +
  'and an up to date coverage.py must be installed in its Python.';

export function collectorResults(project: Project | undefined, evidence: Evidence): CollectorResult[] {
  return (project?.config.components ?? []).flatMap((component) =>
    component.collectors.map((collector) => {
      const base = { component: component.name, type: collector.type };
      if (isUnsupported(collector)) {
        const what = collector.type === 'coverage-py' ? 'Python in a container' : `a deferred ${collector.type} collector`;
        return { ...base, status: 'not_supported' as const, reason: `Coverage Chimp cannot measure ${what} yet.` };
      }
      const reason = whyNot(component.name, collector, evidence);
      return reason ? { ...base, status: 'not_measured' as const, reason } : { ...base, status: 'measured' as const };
    }),
  );
}

function whyNot(component: string, collector: CollectorConfig, evidence: Evidence): string | undefined {
  const python = isPython(collector);
  if (python && evidence.pythonCutShort === 'killed') {
    return 'A server did not stop within 10 seconds of SIGTERM and was killed, so its data is incomplete.';
  }
  if (python && evidence.pythonCutShort === 'running') {
    return 'A server was still running after the tests, so its data is incomplete.';
  }
  const status = evidence.closed.find((c) => c.componentName === component && c.collectorType === collector.type)?.status;
  switch (status) {
    case 'CODE_COLLECTOR_OK':
      return python && !evidence.serverCodeRan.has(component)
        ? 'The server ran none of the code under its sourceRoots. Check that it runs from this repo.'
        : undefined;
    case 'CODE_COLLECTOR_DIRTY':
      return 'There are uncommitted changes under its sourceRoots. Commit them and run again.';
    case 'CODE_COLLECTOR_UNRESOLVED':
      return 'The commit the app was built from could not be found.';
    case 'CODE_COLLECTOR_INVALID_SHA':
      return 'The running app does not match the commit in the repo. Rebuild, restart and run again.';
    case undefined:
      return 'Coverage did not start or did not finish. Check the Playwright output.';
  }
  if (python) {
    const problem = evidence.problems.get(component);
    return !problem || problem.startsWith('no coverage data') ? NO_PYTHON_DATA : `Its data could not be read: ${problem}`;
  }
  if (collector.type === 'jacoco-tcp' && evidence.jacocoRefused) return NO_JACOCO;
  if (collector.type === 'node-inspector') return whyNoInspector(collector.endpoints, evidence);
  return 'Nothing was collected. Check the Playwright output and the source maps.';
}

function whyNoInspector(endpoints: string[], evidence: Evidence): string {
  const ports = endpoints.map((e) => Number(/:(\d+)$/.exec(e)?.[1]));
  const wanted = evidence.inspect.filter((i) => ports.includes(i.inspectorPort));
  if (!wanted.length) {
    return `No app port is known for the inspector on port ${ports.join(', ')}. Pass --inspect <app port>:${ports[0]}.`;
  }
  const appPorts = wanted.map((i) => i.appPort);
  const busy = appPorts.find((port) => evidence.busyPorts.has(port));
  if (busy !== undefined) {
    return `Something was already listening on port ${busy} before the run, so Playwright did not start the app. Stop it and run again.`;
  }
  const reports = evidence.inspectors.filter((r) => ports.includes(r.inspectorPort));
  if (!reports.length) {
    return `No Node web server started by the run listened on port ${appPorts.join(', ')}, so no inspector was opened.`;
  }
  if (!reports.some((r) => r.opened)) {
    return `Inspector port ${reports[0]!.inspectorPort} could not be opened. Another process may be using it.`;
  }
  return 'The inspector was opened but nothing could be read from it. Check the Playwright output.';
}
