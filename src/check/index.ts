/**
 * `coverage-chimp check`: looks over a project before anything runs. It starts none of the project's servers and runs
 * no test. What it cannot find out, it says.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { CliError } from '../errors.js';
import { userServer } from '../run/owner.js';
import { describeStep, readUnitTests } from '../run/unitTests.js';
import { findPlaywright, type Playwright } from '../run/playwright.js';
import { listening } from '../run/listening.js';
import { blindSpotFinder, MAY_HAVE_BLIND_SPOTS, type BlindSpot } from './blindSpots.js';
import { checkCoverageConfig, CONFIG_FILE, type ConfigCheck } from './coverageConfig.js';
import { gitState, repoRootOf } from './git.js';
import { expanded, planInspectors, type InspectPlan } from './inspect.js';
import { checkJava, type JavaCheck } from './java.js';
import { listTests, type Listed } from './list.js';
import { MAY_HAVE_MOCKS, mockOf, type Mock } from './mocks.js';
import { checkPython, COVERAGE_WITH_START_HOOK, type PythonCheck } from './python.js';
import { addressOnly, commandSummary, redact } from './redact.js';
import { eachCall } from './syntax.js';
import { readSuite, type Suite } from './testFiles.js';
import { MAY_HAVE_URLS, urlFinder } from './testUrls.js';
import { isLocalAddress, portOf } from './urls.js';

export interface CheckOptions {
  playwrightArgs?: string[];
  allowRemote?: boolean;
  python?: string;
  /** Only what `run` needs: Python and Java are not looked into. */
  forRun?: boolean;
}

export interface Problem {
  kind: 'playwright' | 'config' | 'coverage-config' | 'remote-base-url';
  message: string;
  exitCode: 1 | 2;
}

/** How many entries of a long list are given. The total is always given. */
const SHOWN = 200;

export interface CheckResult {
  /** Whether `run` would go ahead. */
  ok: boolean;
  problems: Problem[];
  warnings: string[];
  testsDir: string;
  repoRoot: string;
  playwright: { version: string | null; supported: boolean };
  configFile: string | null;
  tests: { count: number | null; files: number | null; errors: string[] };
  retries: number | null;
  workers: number | null;
  webServers: {
    /** The program and its script, never the whole command. */
    command: string;
    url: string | null;
    port: number | null;
    cwd: string;
    reuseExistingServer: boolean;
    /** Something already listens on its port. */
    running: boolean;
  }[];
  /** Addresses are scheme, host and port only. From the config, and with a file and line those that the test code sets. */
  baseUrls: { url: string; local: boolean; file?: string; line?: number }[];
  remoteBaseUrl: boolean;
  /** Hosts other than this machine that the tests name in `goto` and request calls. */
  otherHosts: { host: string; file: string; line: number; via: 'goto' | 'request' }[];
  /** The warnings about addresses in the test code, which `run` says too. */
  urlWarnings: string[];
  coverageConfig: Omit<ConfigCheck, 'config'>;
  /** The unit test commands `run` would run first, as they are shown to a person, and what is wrong with the list. */
  unitTests: { commands: string[]; errors: string[] };
  inspect: InspectPlan['inspect'];
  inspectUnresolved: InspectPlan['unresolved'];
  git: { repo: boolean; commit: string | null; shallow: boolean; uncommittedSourceFiles: string[]; uncommittedTotal: number };
  blindSpots: BlindSpot[];
  blindSpotsTotal: number;
  blindSpotsNote: string;
  mocksBackend: { pattern: string; kind: Mock['kind']; external: boolean; files: string[]; filesTotal: number }[];
  mocking: { testFiles: number; testFilesMocking: number; testFilesImportingMocks: number; mostTestFilesMock: boolean } | null;
  python: PythonCheck | null;
  java: JavaCheck | null;
}

const BLIND_SPOTS_NOTE =
  'These are possible gaps found by reading the test code, not certain ones. Browser code and API calls in such a page ' +
  'may be missing from the result; server code is still measured. A later @testchimp/playwright may close some of ' +
  'them. Pages made through imports this check does not follow, such as path aliases, are not seen.';

export async function check(testsDir: string, options: CheckOptions = {}): Promise<CheckResult> {
  const dir = path.resolve(testsDir);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new CliError(`The tests folder does not exist: ${dir}`, 2);
  }
  const problems: Problem[] = [];
  const warnings: string[] = [];
  const repoRoot = repoRootOf(dir) ?? dir;

  let playwright: Playwright | undefined;
  let version: string | null = null;
  try {
    playwright = findPlaywright(dir);
    version = playwright.version;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    version = /uses Playwright ([\w.-]+)\. /.exec(error.message)?.[1] ?? null;
    problems.push({ kind: 'playwright', message: error.message, exitCode: error.exitCode as 1 | 2 });
  }

  const listed: Listed = playwright ? await listTests(dir, playwright, options.playwrightArgs ?? []) : { errors: [] };
  const errors = listed.errors.slice(0, 5).map((e) => redact(e.split('\n')[0]!));
  const loaded = listed.configFile !== undefined;
  if (playwright && !loaded) {
    problems.push({
      kind: 'config',
      message: `Playwright could not read the project's config, so nothing can be checked or run. It said: ${errors[0] || 'nothing'}`,
      exitCode: 1,
    });
  } else if (errors.length) {
    warnings.push(`Playwright reported errors while loading the tests, so the test count is not complete. First: ${errors[0]}`);
  } else if (listed.tests === 0) {
    warnings.push('Playwright found no tests.');
  }

  const { config, ...coverageConfig } = await checkCoverageConfig(repoRoot);
  const { components } = coverageConfig;
  if (coverageConfig.error) {
    problems.push({ kind: 'coverage-config', message: coverageConfig.error, exitCode: 1 });
  } else if (!coverageConfig.found) {
    warnings.push(`There is no ${CONFIG_FILE} in the repo, so a run would measure no code. It says which folders and servers to measure.`);
  }
  const unit = readUnitTests(repoRoot);
  for (const error of unit.errors) warnings.push(`${CONFIG_FILE}: ${error}`);
  for (const c of coverageConfig.components) {
    for (const source of c.sourceRoots) {
      if (!fs.existsSync(path.resolve(repoRoot, source))) {
        warnings.push(`The source root "${source}" of ${c.name} does not exist.`);
      }
    }
  }

  const configDir = listed.configFile ? path.dirname(listed.configFile) : dir;
  const servers = (listed.webServers ?? []).map((s) => ({
    ...s,
    port: s.port ?? (s.url ? portOf(s.url) : undefined),
    cwd: path.resolve(configDir, s.cwd ?? '.'),
  }));

  const urls = new Set<string>();
  const fromEnv = process.env.PLAYWRIGHT_TEST_BASE_URL;
  for (const p of listed.projects ?? []) {
    const url = p.baseURL ?? fromEnv;
    if (url) urls.add(url);
  }
  const basePorts = [...urls].filter(isLocalAddress).flatMap((u) => portOf(u) ?? []);
  // Playwright also waits on a `webServer` url, and the tests may use it.
  for (const s of servers) if (s.url && !isLocalAddress(s.url)) urls.add(s.url);
  if (loaded && !urls.size && !servers.length) {
    warnings.push(
      'The config sets no base URL and has no webServer, so it is not known which app the tests run against. ' +
        'If a variable names it, set it here as you do when running the tests.',
    );
  }
  const usableConfig = problems.some((p) => p.kind === 'coverage-config') ? undefined : config;
  const plan = planInspectors(usableConfig, repoRoot, servers, basePorts, await runningApps(usableConfig, basePorts));
  for (const { reason } of plan.unresolved) warnings.push(reason);

  const webServers: CheckResult['webServers'] = [];
  for (const s of servers) {
    const running = s.port !== undefined && (await listening(s.port));
    if (running) warnings.push(await runningWarning(s.port!, s.reuseExistingServer, plan, config));
    webServers.push({
      command: commandSummary(s.command),
      url: s.url ? addressOnly(s.url) : null,
      port: s.port ?? null,
      cwd: path.relative(repoRoot, s.cwd) || '.',
      reuseExistingServer: s.reuseExistingServer,
      running,
    });
  }

  if (components.some((c) => c.collectors.includes('coverage-py')) && loaded && !startsPython(servers)) {
    const names = components.filter((c) => c.collectors.includes('coverage-py')).map((c) => c.name);
    warnings.push(
      `No webServer entry in the Playwright config appears to start a Python server. Coverage Chimp only measures one ` +
        `that Playwright starts, so ${names.join(', ')} may not be measured.`,
    );
  }

  const testDirs = [...new Set((listed.projects ?? []).map((p) => p.testDir))];
  const relative = (file: string) => path.relative(fs.realpathSync(repoRoot), file);
  const state = gitState(
    dir,
    coverageConfig.components.flatMap((c) => c.sourceRoots),
    testDirs.map((d) => path.relative(repoRoot, d)).filter((d) => d && !d.startsWith('..')),
  );
  if (!state.repo) warnings.push('This is not a git repository. Coverage is tied to commits, so nothing can be measured.');
  else if (!state.commit) warnings.push('The repository has no commit yet. Coverage is tied to commits, so commit first.');
  if (state.uncommitted.length) {
    warnings.push(
      `${state.uncommitted.length} source files have changes that are not committed. A component with such a file ` +
        'under its source roots is not measured.',
    );
  }
  if (state.shallow) warnings.push('This is a shallow clone, so comparing with earlier commits or releases may not be possible.');

  const suite = readSuite(repoRoot, testDirs.length ? testDirs : [dir], configDir, listed.files ?? []);
  const addresses = await readAddresses(suite, relative);
  const baseUrls: CheckResult['baseUrls'] = [
    ...[...urls].sort().map((url) => ({ url: addressOnly(url), local: isLocalAddress(url) })),
    ...addresses.baseUrls,
  ];
  const remote = baseUrls.filter((u) => !u.local);
  if (remote.length && !options.allowRemote) {
    const named = remote.slice(0, 10).map((u) => (u.file ? `${u.url} (${u.file}:${u.line})` : u.url));
    problems.push({
      kind: 'remote-base-url',
      message:
        `The tests run against ${named.join(', ')}, which is not this machine. Code there cannot be ` +
        'measured and the tests would act on it. Point the base URL at a local app, or pass --allow-remote to run anyway.',
      exitCode: 1,
    });
  }
  warnings.push(...addresses.warnings);

  const code = await readTestCode(suite, relative, new Set((listed.globalSetup ?? []).map((f) => fs.realpathSync(f))));
  if (code.cut) warnings.push('There are too many files in the test folders, and not all were read.');
  if (code.mocking.mostTestFilesMock) {
    warnings.push(
      'Most test files mock the API. Mocked requests never reach your server, so server coverage will be low for ' +
        'much of what these tests do.',
    );
  } else if (mocksThroughHelpers(code.mocking)) {
    warnings.push(
      'Most test files mock the API or import a helper that does. Mocked requests never reach your server, so server ' +
        'coverage may be low for much of what these tests do.',
    );
  }

  const has = (type: string) => components.some((c) => c.collectors.includes(type));
  const sourceRoots = components.filter((c) => c.collectors.includes('coverage-py')).flatMap((c) => c.sourceRoots);
  const python = options.forRun ? undefined : checkPython(repoRoot, sourceRoots, has('coverage-py'), options.python);
  if (python) warnings.push(...pythonWarnings(python));
  const java = options.forRun ? undefined : await checkJava(repoRoot, has('jacoco-tcp'));
  if (java && !java.jacocoFound) {
    warnings.push(
      `Java cannot be measured: the JaCoCo tool is missing. It needs jacococli ${java.jacocoVersion} at ${java.jacocoPath}. ` +
        'Coverage Chimp does not download it.',
    );
  }

  return {
    ok: !problems.length,
    problems,
    warnings,
    testsDir: dir,
    repoRoot,
    playwright: { version, supported: !!playwright },
    configFile: listed.configFile ?? null,
    tests: { count: loaded ? listed.tests! : null, files: loaded ? listed.files!.length : null, errors },
    retries: loaded ? Math.max(0, ...listed.projects!.map((p) => p.retries)) : null,
    workers: listed.workers ?? null,
    webServers,
    baseUrls,
    remoteBaseUrl: remote.length > 0,
    otherHosts: addresses.otherHosts.slice(0, SHOWN),
    urlWarnings: addresses.warnings,
    coverageConfig,
    unitTests: { commands: unit.steps.map((s) => redact(describeStep(s))), errors: unit.errors.map((e) => redact(e)) },
    inspect: plan.inspect,
    inspectUnresolved: plan.unresolved,
    git: {
      repo: state.repo,
      commit: state.commit,
      shallow: state.shallow,
      uncommittedSourceFiles: state.uncommitted.slice(0, SHOWN),
      uncommittedTotal: state.uncommitted.length,
    },
    blindSpots: code.blindSpots.slice(0, SHOWN),
    blindSpotsTotal: code.blindSpots.length,
    blindSpotsNote: BLIND_SPOTS_NOTE,
    mocksBackend: code.mocks,
    mocking: code.mocking,
    python: python ?? null,
    java: java ?? null,
  };
}

const mocksThroughHelpers = (m: NonNullable<CheckResult['mocking']>) =>
  (m.testFilesMocking + m.testFilesImportingMocks) * 2 > m.testFiles;

/** Apps already running on a base URL's port whose one process also has an inspector of the config. */
async function runningApps(config: ConfigCheck['config'], basePorts: number[]): Promise<Map<number, number>> {
  const found = new Map<number, number>();
  const endpoints = (config?.components ?? []).flatMap((c) =>
    c.collectors.flatMap((k) => (k.type === 'node-inspector' ? k.endpoints : [])),
  );
  for (const endpoint of new Set(endpoints)) {
    const port = portOf(endpoint);
    for (const appPort of new Set(basePorts)) {
      if (port !== undefined && (await userServer(appPort, endpoint))) found.set(port, appPort);
    }
  }
  return found;
}

const startsPython = (servers: { command: string; cwd: string }[]) =>
  servers.some((s) => /\b(python[\d.]*|uvicorn|gunicorn|hypercorn|flask|django|poetry|pipenv|uv)\b|\.py\b/i.test(expanded(s)));

async function runningWarning(
  port: number,
  reused: boolean,
  plan: InspectPlan,
  config: ConfigCheck['config'],
): Promise<string> {
  if (!reused) {
    return `Something is already listening on port ${port}, and reuseExistingServer is off, so Playwright will refuse to start. Stop it first.`;
  }
  const pair = plan.inspect.find((i) => i.appPort === port);
  const endpoint = (config?.components ?? [])
    .flatMap((c) => c.collectors.flatMap((k) => (k.type === 'node-inspector' ? k.endpoints : [])))
    .find((e) => pair && portOf(e) === pair.inspectorPort);
  if (endpoint && (await userServer(port, endpoint))) {
    return `An app is already running on port ${port} and has the inspector on port ${pair!.inspectorPort}, so its Node code can be measured as it is.`;
  }
  return `An app is already running on port ${port}. Playwright will reuse it, and it will not be measured unless you stop it first.`;
}

function pythonWarnings({ interpreter, foundIn, coverageVersion, startHook }: PythonCheck): string[] {
  const need = `coverage.py ${COVERAGE_WITH_START_HOOK} or newer`;
  if (!interpreter) return [`No Python was found, so it is not known whether ${need} is installed.`];
  const whose = foundIn === 'path' ? `python3 on your PATH (no virtual environment was found in the project)` : interpreter;
  if (!coverageVersion) return [`coverage.py is not installed in ${whose}. A Python server needs ${need}.`];
  return startHook
    ? []
    : [`${whose} has coverage.py ${coverageVersion}, which cannot start measuring a server by itself. It needs ${need}.`];
}

/** Addresses in the files that run, which decide whether `run` goes ahead and what it warns about. */
async function readAddresses({ files }: Suite, relative: (file: string) => string) {
  const baseUrls: CheckResult['baseUrls'] = [];
  const unknown: string[] = [];
  const otherHosts: CheckResult['otherHosts'] = [];
  for (const { path: file, text, unrun } of files) {
    if (unrun || !MAY_HAVE_URLS.test(text)) continue;
    const name = relative(file);
    const find = urlFinder();
    await eachCall(file, text, (call) => {
      const found = find(call);
      if (!found) return;
      const { line } = found;
      if (found.kind === 'base-url') baseUrls.push({ url: found.url, local: found.local, file: name, line });
      else if (found.kind === 'base-url-unknown') unknown.push(`${name}:${line}`);
      else otherHosts.push({ host: found.host, file: name, line, via: found.via });
    });
  }
  const byPlace = (a: { file?: string; line?: number }, b: { file?: string; line?: number }) =>
    a.file!.localeCompare(b.file!) || a.line! - b.line!;
  baseUrls.sort(byPlace);
  otherHosts.sort(byPlace);

  const more = (all: unknown[]) => (all.length > 20 ? ` and ${all.length - 20} more places` : '');
  const warnings = unknown
    .slice(0, 20)
    .map(
      (place) =>
        `${place} sets a baseURL to a value that is not written out, so it is not known whether those ` +
        'tests run against this machine.',
    );
  if (unknown.length > 20) warnings.push(`So do ${unknown.length - 20} more places.`);
  if (otherHosts.length) {
    const places = otherHosts.slice(0, 20).map((h) => `${h.host} (${h.file}:${h.line})`);
    warnings.push(
      `The tests also open or call addresses that are not this machine: ${places.join(', ')}${more(otherHosts)}. ` +
        'This may be meant, such as the login page of another company. Code there is not measured.',
    );
  }
  return { baseUrls, otherHosts, warnings };
}

/** `setup` files run outside any test, so their pages are no gap. */
async function readTestCode({ files, cut }: Suite, relative: (file: string) => string, setup: Set<string>) {
  const blindSpots: BlindSpot[] = [];
  const mocks = new Map<string, { mock: Mock; files: Set<string> }>();
  /** Files that mock the project's own API. */
  const mocking = new Set<string>();
  for (const file of files) {
    if (!MAY_HAVE_BLIND_SPOTS.test(file.text) && !MAY_HAVE_MOCKS.test(file.text)) continue;
    const name = relative(file.path);
    const blindSpot = blindSpotFinder();
    await eachCall(file.path, file.text, (call) => {
      const kind = blindSpot(call);
      const seen = blindSpots.at(-1);
      const repeated = seen?.file === name && seen.line === call.line && seen.kind === kind;
      if (kind && !repeated && !setup.has(file.path)) blindSpots.push({ file: name, line: call.line, kind });
      const mock = mockOf(call);
      if (!mock) return;
      const key = `${mock.kind} ${mock.pattern}`;
      const found = mocks.get(key) ?? { mock, files: new Set<string>() };
      mocks.set(key, found);
      found.files.add(name);
      if (!mock.external) mocking.add(file.path);
    });
  }

  // A test file that imports a mocking helper, directly or through others.
  const importing = new Set(mocking);
  for (let size = -1; size !== importing.size; ) {
    size = importing.size;
    for (const file of files) if (file.imports.some((i) => importing.has(i))) importing.add(file.path);
  }
  const tests = files.filter((f) => f.isTest);
  const direct = tests.filter((f) => mocking.has(f.path)).length;
  const through = tests.filter((f) => importing.has(f.path)).length - direct;
  return {
    cut,
    blindSpots: blindSpots.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    mocks: [...mocks]
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, SHOWN)
      .map(([, { mock, files: found }]) => ({ ...mock, files: [...found].sort().slice(0, 20), filesTotal: found.size })),
    mocking: {
      testFiles: tests.length,
      testFilesMocking: direct,
      testFilesImportingMocks: through,
      mostTestFilesMock: direct * 2 > tests.length,
    },
  };
}
