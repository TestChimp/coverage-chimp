/**
 * The one place that decides what environment a child process gets. The preload uses the same rules inside the run,
 * where the project's config, `.env` files and `webServer.env` can all try to change the settings.
 */

/** Our TestChimp settings, for the preload to put back wherever the project replaced them. */
export const SETTINGS_VARIABLE = 'COVERAGE_CHIMP_SETTINGS';

/** The file the list reporter writes to. While it is set, the preload starts no server and no worker. */
export const LIST_VARIABLE = 'COVERAGE_CHIMP_LIST_FILE';

/** Where the preload tells the collector that Playwright started a server. */
export const SERVER_ROUTE = '/coverage-chimp/server';

/** How the CLI tells the preload what to do about servers. */
export const SERVER_OPTIONS_VARIABLE = 'COVERAGE_CHIMP_SERVER_OPTIONS';

/** Where the preload says whether it opened an inspector in a server. */
export const INSPECTOR_ROUTE = '/coverage-chimp/inspector';

export interface ServerOptions {
  /** The server that listens on `appPort` opens its inspector on `inspectorPort`. */
  inspect: { appPort: number; inspectorPort: number }[];
  /** Every node-inspector endpoint of the project, for checking who answers on it. */
  endpoints: string[];
  /** Holds what tells coverage.py processes' ends apart. Added to the PYTHONPATH of `webServer` processes. */
  pythonPath?: string;
  /** Stop servers with SIGTERM before SIGKILL, for those that write their coverage when they exit. */
  softStop: boolean;
  /** Added to the environment of `webServer` processes only. */
  serverEnv: Record<string, string>;
  /** Removed from it. */
  serverEnvRemoved: string[];
  /** Where coverage.py data goes instead of the folder in the project's `coverage.json`. */
  pythonDataDir?: string;
  nextBrowserMaps: boolean;
}

/** The only setting of TestChimp's that its reporter has to write itself during a run. */
const REPORTER_WRITES = ['TESTCHIMP_CODE_COVERAGE_ACTIVE'];

/** For every git command of ours: nothing is fetched, not even what a partial clone lacks, and nothing is asked. */
export const gitEnv = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' };

/** Before every git command of ours, so that no setting of the user's changes what it prints or runs. */
export const gitArgs = [
  '--no-optional-locks',
  ...['core.fsmonitor=false', 'log.showSignature=false', 'core.pager=cat', 'color.ui=false'].flatMap((setting) => ['-c', setting]),
];

/** Keeps the Go tools and git from fetching anything, in processes that only read what a run left. */
export const offlineEnv = { GOTOOLCHAIN: 'local', GOPROXY: 'off', ...gitEnv };

/** A setting that nobody but us may set. */
export function isGuarded(name: string): boolean {
  if (REPORTER_WRITES.includes(name)) return false;
  return name.startsWith('TESTCHIMP_') || name === 'EXPLORECHIMP_ENABLED';
}

/** Removes every TestChimp setting from `env` and puts ours in. */
export function applySettings(env: NodeJS.ProcessEnv, settings: Record<string, string>): void {
  for (const name of Object.keys(env)) if (isGuarded(name)) delete env[name];
  Object.assign(env, settings);
}

export interface ChildRun {
  runDir: string;
  batchId: string;
  collectorUrl: string;
  /** Absolute path of the preload. Left out for processes of our own that are not part of the test run. */
  preload?: string;
  /** Absolute path of the reporter added beside the project's own. */
  reporter?: string;
}

/** A `--require` option for NODE_OPTIONS. Node reads backslash escapes inside double quotes. */
export function requireOption(file: string): string {
  return `--require "${file.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function childEnv(run: ChildRun, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const settings = {
    TESTCHIMP_API_KEY: 'local',
    TESTCHIMP_PROJECT_ID: 'local',
    TESTCHIMP_BACKEND_URL: run.collectorUrl,
    TESTCHIMP_INGRESS_URL: run.collectorUrl,
    TESTCHIMP_PLATFORM_BACKEND_URL: run.collectorUrl,
    TESTCHIMP_ENABLE_CODE_COVERAGE: '1',
    TESTCHIMP_ENABLE_API_CAPTURE: '1',
    TESTCHIMP_BATCH_ID_FILE: `${run.runDir}/batch-id`,
    TESTCHIMP_BATCH_INVOCATION_ID: run.batchId,
    // Without these the TestChimp packages write under ~/.testchimp.
    TESTCHIMP_COVERAGE_DIR: `${run.runDir}/coverage`,
    TESTCHIMP_CODE_COVERAGE_CACHE: `${run.runDir}/cache`,
    TESTCHIMP_TOOLS_DIR: `${run.runDir}/tools`,
    TESTCHIMP_HOME: `${run.runDir}/home`,
  };
  // Stops only git's quiet fetch of what a partial clone lacks, also by the reporter's library. The tests' own
  // fetches must work as without us, so nothing else of git is changed.
  const env: NodeJS.ProcessEnv = { ...inherited, GIT_NO_LAZY_FETCH: '1' };
  delete env.TESTCHIMP_CODE_COVERAGE_ACTIVE;
  // Set only for `check`'s listing of the tests, where it stops the preload from letting anything start.
  delete env[LIST_VARIABLE];
  applySettings(env, settings);
  env[SETTINGS_VARIABLE] = JSON.stringify(settings);

  // The collector is local. A proxy set in the caller's shell must not be asked to reach it.
  const direct = [env.NO_PROXY ?? env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  env.NO_PROXY = direct;
  env.no_proxy = direct;

  if (run.preload) env.NODE_OPTIONS = [env.NODE_OPTIONS, requireOption(run.preload)].filter(Boolean).join(' ');
  env.COVERAGE_CHIMP_RUN_DIR = run.runDir;
  if (run.reporter) env.PW_TEST_REPORTER = run.reporter;
  // An HTML report that opens a browser and waits would hang the run.
  env.PLAYWRIGHT_HTML_OPEN = 'never';
  env.PW_TEST_HTML_REPORT_OPEN = 'never';
  return env;
}
