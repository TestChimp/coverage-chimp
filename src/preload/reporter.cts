/**
 * The reporter added beside the project's own. The preload switches off every load of TestChimp's reporter, so that
 * one listed by the suite stays silent, and keeps ours here.
 */
import fs = require('node:fs');
import path = require('node:path');

require('@testchimp/playwright/reporter');

const ours = (globalThis as any)[Symbol.for('coverage-chimp.reporter')];
const Reporter = ours?.default ?? ours?.TestChimpReporter ?? ours;

module.exports = class extends Reporter {
  private coverageChimpSuite: any;

  onBegin(config: unknown, suite: unknown) {
    (globalThis as any)[Symbol.for('coverage-chimp.check-servers')]?.(config);
    this.coverageChimpSuite = suite;
    return super.onBegin(config, suite);
  }

  /** What is sent with a test's API calls names it by its titles only. The code evidence uses Playwright's id. */
  ingestIdentityContext(test: { id: string }) {
    return { ...super.ingestIdentityContext(test), coverageChimpTestId: test.id };
  }

  async onEnd(result: unknown) {
    this.noteTests();
    await (globalThis as any)[Symbol.for('coverage-chimp.check-inspectors')]?.();
    return super.onEnd(result);
  }

  /** Every test and how it ended. Titles are as written, so this is raw data and deleted with it. */
  private noteTests() {
    const runDir = process.env.COVERAGE_CHIMP_RUN_DIR;
    if (!runDir || !this.coverageChimpSuite) return;
    const tests = this.coverageChimpSuite.allTests().map((t: any) => ({
      id: t.id,
      file: t.location.file,
      line: t.location.line,
      // Without the empty root, the project and the file.
      title: t.titlePath().slice(3).join(' > '),
      outcome: t.outcome(),
      ran: t.results.length > 0,
    }));
    fs.writeFileSync(path.join(runDir, 'tests.json'), JSON.stringify(tests), { mode: 0o600 });
  }
};
