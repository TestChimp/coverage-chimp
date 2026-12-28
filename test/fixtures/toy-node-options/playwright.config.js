// Replaces NODE_OPTIONS instead of appending to it.
process.env.NODE_OPTIONS = '--no-warnings';

module.exports = {
  testDir: 'tests',
  use: {
    baseURL: `http://127.0.0.1:${process.env.APP_PORT}`,
    launchOptions: { executablePath: process.env.TOY_CHROMIUM },
  },
};
