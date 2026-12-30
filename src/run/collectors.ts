/** What became of each collector in the coverage config: measured, or why not. Never "measured" on a guess. */
import fs from 'node:fs';
import path from 'node:path';
import type { CollectorStatus, InspectorReport } from './collector.js';
import type { Project } from './deferred.js';

type CollectorConfig = Project['config']['components'][number]['collectors'][number];

export const isPython = (c: CollectorConfig) => c.type === 'coverage-py' && !c.container;

/** A collector that is finished after the server exits, in a way we do not handle. */
export function isUnsupported(c: CollectorConfig): boolean {
  return (c.type === 'coverage-py' && !!c.container) || ('mode' in c && c.type !== 'coverage-py' && c.mode === 'deferred');
}

export interface CollectorResult {
  component: string;
  type: string;
  status: 'measured' | 'not_measured' | 'not_supported';
  reason?: string;
  /** What a measured result does not include, or rests on. */
  note?: string;
}

export interface Evidence {
  inspect: { appPort: number; inspectorPort: number }[];
  noPort?: Map<number, string>;
  /** Inspector ports whose app port `check` worked out, as against one the user gave. */
  workedOut?: Set<number>;
  /** App ports something was listening on before the run. */
  busyPorts: Set<number>;
  inspectors: InspectorReport[];
  /** Inspector ids of servers the user started, by inspector port. */
  userServers: Map<number, { id: string; script?: string; cwd?: string }>;
  /** Who answered on each endpoint just before and just after live coverage was read. */
  seen: Seen[];
  /** Inspector ports whose server went through a normal exit. */
  exited: Set<number>;
  /** A server's `gracefulShutdown` timeout ran short, and the reading of its coverage was not waited for. */
  holdTimedOut: boolean;
  /** The last status the reporter or `coverage collect` gave each collector. */
  closed: CollectorStatus[];
  /** Components whose server evidence has at least one covered line. */
  serverCodeRan: Set<string>;
  /** A Python process did not write its data at its end, so the data is incomplete. */
  pythonCutShort?: 'killed' | 'running' | 'unsaved';
  /** Our hook noted at least one Python process, so there is something to vouch for the data. */
  pythonHooked?: boolean;
  /**
   * From the Python processes: why one without our hook leaves the components' data in doubt, which components a
   * hooked one ran, and what to say beside a component that is measured.
   */
  python?: { blocked?: string; ran: Set<string>; notes: Map<string, string> };
  /** What `coverage collect` said, by component. */
  problems: Map<string, string>;
  jacocoRefused: boolean;
}

const noJacoco = (version = '') =>
  'The JaCoCo tool is not on this machine and Coverage Chimp does not download anything. To measure Java, put ' +
  `jacococli ${version} at ~/.testchimp/tools/jacococli-${version}.jar.`;

const NO_PYTHON_DATA =
  'The server wrote no data. Coverage Chimp only measures a Python server that Playwright starts with webServer, ' +
  'and coverage.py 7.13 or newer must be installed in its Python.';

const NO_HOOK =
  'No Python process of the server loaded our hook, so its data cannot be shown to be complete. The hook needs ' +
  'coverage.py 7.13 or newer, and a command that does not use python -I, -E or -S or replace PYTHONPATH in a script.';

const NONE_RAN =
  'The server ran none of the code under its sourceRoots. Check that it runs from this repo.';

const LOOPBACK: Record<string, string[]> = {
  '127.0.0.1': ['127.0.0.1'],
  '[::1]': ['::1'],
  // It may be either, and whoever reads from the endpoint may pick either.
  localhost: ['127.0.0.1', '::1'],
};

export function parseEndpoint(endpoint: string): { hosts: string[]; port: number } | undefined {
  const [, host, port] = /^(?:\w+:\/\/)?([^/]+?):(\d+)\/?$/.exec(endpoint) ?? [];
  const hosts = host ? LOOPBACK[host] : undefined;
  return hosts && { hosts, port: Number(port) };
}

export interface Seen {
  endpoint: string;
  before: string[];
  after: string[];
}

export function collectorResults(project: Project | undefined, evidence: Evidence): CollectorResult[] {
  return (project?.config.components ?? []).flatMap((component) => {
    const results: CollectorResult[] = component.collectors.map((collector) => {
      const base = { component: component.name, type: collector.type };
      if (isUnsupported(collector)) {
        const what = collector.type === 'coverage-py' ? 'Python in a container' : `a deferred ${collector.type} collector`;
        return { ...base, status: 'not_supported' as const, reason: `Coverage Chimp cannot measure ${what} yet.` };
      }
      const reason = whyNot(component.name, collector, evidence, project!);
      if (reason) return { ...base, status: 'not_measured' as const, reason };
      const note = isPython(collector) ? evidence.python?.notes.get(component.name) : undefined;
      return { ...base, status: 'measured' as const, ...(note && { note }) };
    });
    // With one collector missing, what only it would have seen looks uncovered.
    const missing = results.find((r) => r.status !== 'measured');
    if (!missing) return results;
    const reason = `Another collector of this component (${missing.type}) was not measured, so its result would be partial.`;
    return results.map((r) => (r.status === 'measured' ? { ...r, status: 'not_measured' as const, reason } : r));
  });
}

const PYTHON_CUT_SHORT = {
  killed: 'A server did not stop within 10 seconds of SIGTERM and was killed, so its data is incomplete.',
  running: 'A server was still running after the tests, so its data is incomplete.',
  unsaved:
    'A Python process ended without writing its data, for example a worker that was killed, so the data is incomplete.',
};

function whyNot(component: string, collector: CollectorConfig, evidence: Evidence, project: Project): string | undefined {
  const python = isPython(collector);
  if (python && evidence.pythonCutShort) return PYTHON_CUT_SHORT[evidence.pythonCutShort];
  const status = evidence.closed.find((c) => c.componentName === component && c.collectorType === collector.type)?.status;
  switch (status) {
    case 'CODE_COLLECTOR_OK':
      // TestChimp says OK for whatever answered. Which process that was is checked here.
      if (collector.type === 'node-inspector') {
        return whyNotOurs(collector.endpoints, evidence) ?? whyNotItsServer(component, collector.endpoints, evidence, project);
      }
      if (!python) return undefined;
      if (!evidence.pythonHooked) return NO_HOOK;
      if (evidence.python?.blocked) return evidence.python.blocked;
      return evidence.serverCodeRan.has(component) && evidence.python?.ran.has(component) !== false ? undefined : NONE_RAN;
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
  if (collector.type === 'jacoco-tcp' && evidence.jacocoRefused) return noJacoco(project.jacocoVersion);
  if (collector.type === 'node-inspector') {
    return whyNotOurs(collector.endpoints, evidence) ?? 'Nothing was collected. Check the Playwright output and the source maps.';
  }
  return 'Nothing was collected. Check the Playwright output and the source maps.';
}

/** Why what was read on some endpoint may not be all, and only, what the app under test ran. */
function whyNotOurs(endpoints: string[], evidence: Evidence): string | undefined {
  for (const endpoint of endpoints) {
    const reason = whyNotEndpoint(endpoint, evidence);
    if (reason) return reason;
  }
  return undefined;
}

function whyNotEndpoint(endpoint: string, evidence: Evidence): string | undefined {
  const port = parseEndpoint(endpoint)?.port;
  if (port === undefined) return `Coverage Chimp can only measure an inspector on this machine, not ${endpoint}.`;
  const appPorts = evidence.inspect.filter((i) => i.inspectorPort === port).map((i) => i.appPort);
  if (!appPorts.length) {
    return evidence.noPort?.get(port) ?? `No app port is known for the inspector on port ${port}. Pass --inspect <app port>:${port}.`;
  }
  const reports = evidence.inspectors.filter((r) => r.inspectorPort === port);
  const busy = appPorts.find((appPort) => evidence.busyPorts.has(appPort));
  let expected: string | undefined;
  if (busy !== undefined) {
    expected = reports.length ? undefined : evidence.userServers.get(port)?.id;
    if (!expected) {
      return (
        `Something was already listening on port ${busy} before the run, and it could not be shown that the same ` +
        `single process has the inspector on port ${port}. Stop it, or start it with --inspect=127.0.0.1:${port}.`
      );
    }
  } else {
    if (!reports.length) {
      return `No Node web server started by the run listened on port ${appPorts.join(', ')}, so no inspector was opened.`;
    }
    if (reports.some((r) => !r.opened)) {
      return reports.some((r) => r.opened)
        ? `More than one process served port ${appPorts.join(', ')}, for example a cluster with several workers.`
        : `Inspector port ${port} could not be opened. Another process may be using it.`;
    }
    if (new Set(reports.map((r) => r.id)).size > 1) {
      return 'The server was restarted during the run, or more than one process served it.';
    }
    expected = reports[0]!.id;
  }
  const checks = evidence.seen.filter((s) => s.endpoint === endpoint);
  if (checks.some((s) => [...s.before, ...s.after].some((id) => id !== expected))) {
    return `Another process answered on inspector port ${port}.`;
  }
  if (checks.some((s) => s.before.length && s.after.length)) return undefined;
  if (evidence.holdTimedOut) {
    return (
      'Reading its coverage takes longer than half of its gracefulShutdown timeout, so it was given up to leave the ' +
      'server time for its own cleanup. Raise the timeout.'
    );
  }
  if (evidence.exited.has(port)) return 'The server exited by itself before its coverage was read.';
  return 'Its coverage was not read while the server was running. Check the Playwright output.';
}

/**
 * A pair that `check` worked out rests on what the config's commands look like. It counts only when the server that
 * opened the inspector runs from inside the component.
 */
function whyNotItsServer(name: string, endpoints: string[], evidence: Evidence, project: Project): string | undefined {
  const component = project.config.components.find((c) => c.name === name)!;
  for (const endpoint of endpoints) {
    const port = parseEndpoint(endpoint)?.port;
    if (port === undefined || !evidence.workedOut?.has(port)) continue;
    const opened = evidence.inspectors.filter((r) => r.inspectorPort === port);
    // A server the user started has nothing of ours in it, so it is told by what the operating system says of it.
    const own = evidence.userServers.get(port);
    const appPort = evidence.inspect.find((i) => i.inspectorPort === port)!.appPort;
    const servers = opened.length ? opened : own ? [{ ...own, appPort }] : [];
    const stranger = servers.find((s) => !isServerOf(component, s, project));
    if (!stranger) continue;
    if (!stranger.script && !stranger.cwd) {
      return (
        `The app port of inspector port ${port} was worked out, but it could not be told where that server runs from. ` +
        `If it is the right server, pass --inspect ${stranger.appPort}:${port}.`
      );
    }
    const script = stranger.script ? path.relative(project.root, stranger.script) : '';
    return (
      `The app port of inspector port ${port} was worked out, but the server that has the inspector ` +
      `(${script && !script.startsWith('..') ? script : 'its script is not in this repo'}) is not inside its ` +
      `sourceRoots. If it is the right server, pass --inspect ${stranger.appPort}:${port}.`
    );
  }
  return undefined;
}

function isServerOf(
  component: Project['config']['components'][number],
  { script, cwd }: { script?: string; cwd?: string },
  { root, config }: Project,
): boolean {
  const roots = component.sourceRoots.map((r) => path.resolve(root, r));
  const all = config.components.flatMap((c) => c.sourceRoots.map((r) => path.resolve(root, r)));
  const inside = (file: string, folder: string) => file === folder || file.startsWith(folder + path.sep);
  // Inside one of its roots, and not inside another component's folder within that root.
  const own = (file: string | undefined) =>
    !!file && roots.some((r) => inside(file, r) && !all.some((other) => other.length > r.length && inside(file, other)));
  if (own(script) || own(cwd)) return true;
  // A compiled server: the script is not among the sources, but is of the same package. Not when it is another
  // component's by its folder.
  if (script && !all.some((other) => inside(script, other)) && roots.some((r) => samePackage(script, r, root))) return true;
  if (component.framework !== 'next' || !script) return false;
  // A Next.js server runs from its build or from the package, so it is told by the folder of the app.
  const build = script.indexOf(`${path.sep}.next${path.sep}`);
  const packaged = script.includes(`${path.sep}node_modules${path.sep}next${path.sep}`);
  const app = build >= 0 ? script.slice(0, build) : packaged ? cwd : undefined;
  return !!app && roots.some((r) => inside(r, app));
}

/** The nearest folder at or above `from`, within the repo, that has a `package.json`. */
function packageOf(from: string, repo: string): string | undefined {
  for (let dir = from; dir === repo || dir.startsWith(repo + path.sep); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return undefined;
}

const NOT_PACKAGES = new Set(['node_modules', 'dist', 'build', 'out', 'coverage']);

function folders(dir: string): string[] {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && !NOT_PACKAGES.has(e.name) && !e.name.startsWith('.'))
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

/** Whether the repo is a monorepo of several packages, with or without a `package.json` in each. */
function severalPackages(repo: string): boolean {
  if (fs.existsSync(path.join(repo, 'pnpm-workspace.yaml'))) return true;
  try {
    if (JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).workspaces) return true;
  } catch {
    // Not one that says.
  }
  if (['packages', 'apps', 'services'].some((name) => folders(path.join(repo, name)).length > 1)) return true;
  const holds = (dir: string, depth: number): boolean =>
    folders(dir).some((sub) => fs.existsSync(path.join(sub, 'package.json')) || (depth > 1 && holds(sub, depth - 1)));
  return holds(repo, 3);
}

/**
 * Whether a script and a source root belong to one package. The root of a monorepo does not count: everything without
 * a package of its own is under it, whatever it belongs to.
 */
export function samePackage(script: string, sourceRoot: string, repo: string): boolean {
  const own = packageOf(path.dirname(script), repo);
  return !!own && own === packageOf(sourceRoot, repo) && !(own === repo && severalPackages(repo));
}
