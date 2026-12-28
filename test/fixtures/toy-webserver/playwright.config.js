// The usual setup: Playwright starts the app itself, with settings of the project's own.
module.exports = {
  testDir: 'tests',
  use: {
    baseURL: `http://127.0.0.1:${process.env.APP_PORT}`,
    launchOptions: { executablePath: process.env.TOY_CHROMIUM },
  },
  webServer: {
    // The shell writes its environment first: a server that is not Node gets exactly this.
    command: 'env > "$TOY_OUT/shell-env" && exec node server/index.cjs',
    url: `http://127.0.0.1:${process.env.APP_PORT}`,
    reuseExistingServer: false,
    env: {
      TESTCHIMP_API_KEY: 'sk-live-4f9a0c2e7b1d',
      TESTCHIMP_INGRESS_URL: 'https://example.invalid',
      TESTCHIMP_RELEASE: 'prod',
      EXPLORECHIMP_ENABLED: 'true',
      NODE_OPTIONS: '--no-warnings',
    },
  },
};
