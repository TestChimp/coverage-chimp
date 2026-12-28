/** The one place that decides what environment a child process gets. */

/** Settings the preload keeps fixed, so the project's own `.env` files cannot send the run elsewhere. */
export const PINNED_SETTINGS = [
  'TESTCHIMP_API_KEY',
  'TESTCHIMP_PROJECT_ID',
  'TESTCHIMP_BACKEND_URL',
  'TESTCHIMP_INGRESS_URL',
  'TESTCHIMP_PLATFORM_BACKEND_URL',
  'TESTCHIMP_ENABLE_CODE_COVERAGE',
  'TESTCHIMP_ENABLE_API_CAPTURE',
  'TESTCHIMP_COVERAGE_DIR',
  'TESTCHIMP_BATCH_ID_FILE',
  'TESTCHIMP_BATCH_INVOCATION_ID',
] as const;

export interface ChildRun {
  runDir: string;
  batchId: string;
  collectorUrl: string;
  /** Absolute path of the preload. */
  preload: string;
  /** Absolute path of the reporter added beside the project's own. */
  reporter: string;
}

/** A `--require` option for NODE_OPTIONS. Node reads backslash escapes inside double quotes. */
export function requireOption(file: string): string {
  return `--require "${file.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function childEnv(run: ChildRun, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (!name.startsWith('TESTCHIMP_') && name !== 'EXPLORECHIMP_ENABLED') env[name] = value;
  }

  const ours: Record<(typeof PINNED_SETTINGS)[number], string> = {
    TESTCHIMP_API_KEY: 'local',
    TESTCHIMP_PROJECT_ID: 'local',
    TESTCHIMP_BACKEND_URL: run.collectorUrl,
    TESTCHIMP_INGRESS_URL: run.collectorUrl,
    TESTCHIMP_PLATFORM_BACKEND_URL: run.collectorUrl,
    TESTCHIMP_ENABLE_CODE_COVERAGE: '1',
    TESTCHIMP_ENABLE_API_CAPTURE: '1',
    TESTCHIMP_COVERAGE_DIR: `${run.runDir}/coverage`,
    TESTCHIMP_BATCH_ID_FILE: `${run.runDir}/batch-id`,
    TESTCHIMP_BATCH_INVOCATION_ID: run.batchId,
  };
  Object.assign(env, ours);

  // The collector is local. A proxy set in the caller's shell must not be asked to reach it.
  const direct = [env.NO_PROXY ?? env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  env.NO_PROXY = direct;
  env.no_proxy = direct;

  env.NODE_OPTIONS = [env.NODE_OPTIONS, requireOption(run.preload)].filter(Boolean).join(' ');
  env.COVERAGE_CHIMP_RUN_DIR = run.runDir;
  env.PW_TEST_REPORTER = run.reporter;
  // An HTML report that opens a browser and waits would hang the run.
  env.PLAYWRIGHT_HTML_OPEN = 'never';
  env.PW_TEST_HTML_REPORT_OPEN = 'never';
  return env;
}
