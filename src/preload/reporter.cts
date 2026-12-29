/**
 * The reporter added beside the project's own. The preload switches off every load of TestChimp's reporter, so that
 * one listed by the suite stays silent, and keeps ours here.
 */
require('@testchimp/playwright/reporter');

const ours = (globalThis as any)[Symbol.for('coverage-chimp.reporter')];
const Reporter = ours?.default ?? ours?.TestChimpReporter ?? ours;

module.exports = class extends Reporter {
  onBegin(config: unknown, suite: unknown) {
    (globalThis as any)[Symbol.for('coverage-chimp.check-servers')]?.(config);
    return super.onBegin(config, suite);
  }

  /** What is sent with a test's API calls names it by its titles only. The code evidence uses Playwright's id. */
  ingestIdentityContext(test: { id: string }) {
    return { ...super.ingestIdentityContext(test), coverageChimpTestId: test.id };
  }

  async onEnd(result: unknown) {
    await (globalThis as any)[Symbol.for('coverage-chimp.check-inspectors')]?.();
    return super.onEnd(result);
  }
};
