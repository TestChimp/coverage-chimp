/**
 * The only reporter of `check`'s `playwright test --list`: writes what the loaded config and test files say to a file.
 * Nothing of `webServer.env` is kept.
 */
import fs = require('node:fs');

module.exports = class {
  private found: Record<string, unknown> = {};
  private errors: string[] = [];

  printsToStdio() {
    return false;
  }

  onError(error: { message?: string; value?: string }) {
    this.errors.push(String(error.message ?? error.value ?? '').slice(0, 2000));
    this.write();
  }

  onBegin(config: any, suite: any) {
    // The list of servers is on Playwright's own config object, which the public one carries under a symbol.
    const internal = Object.getOwnPropertySymbols(config)
      .map((symbol) => config[symbol])
      .find((value) => Array.isArray(value?.webServers));
    const servers: any[] = internal?.webServers ?? (config.webServer ? [config.webServer] : []);
    const tests: any[] = suite.allTests();
    // The projects that have tests in this selection. All of them when nothing could be listed.
    const names = new Set(suite.suites.map((s: any) => s.title));
    const used = config.projects.filter((p: any) => names.has(p.name));
    this.found = {
      configFile: config.configFile,
      workers: config.workers,
      projects: (used.length ? used : config.projects).map((p: any) => ({
        name: p.name,
        retries: p.retries,
        testDir: p.testDir,
        baseURL: p.use?.baseURL,
      })),
      webServers: servers.map(({ command, url, port, cwd, reuseExistingServer }) => ({
        command,
        url,
        port,
        cwd,
        reuseExistingServer: !!reuseExistingServer,
      })),
      globalSetup: [config.globalSetup, config.globalTeardown].filter(Boolean),
      tests: tests.length,
      files: [...new Set(tests.map((t) => t.location.file))],
    };
    this.write();
  }

  private write() {
    const text = JSON.stringify({ ...this.found, errors: this.errors });
    fs.writeFileSync(process.env.COVERAGE_CHIMP_LIST_FILE!, text, { mode: 0o600 });
  }
};
