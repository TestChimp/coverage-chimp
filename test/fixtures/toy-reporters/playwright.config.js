module.exports = {
  testDir: 'tests',
  reporter: [
    ['line'],
    ['json', { outputFile: `${process.env.TOY_OUT}/results.json` }],
    ['./reporting/marker.js'],
  ],
  globalTeardown: './reporting/teardown.js',
  use: {
    baseURL: `http://127.0.0.1:${process.env.APP_PORT}`,
    launchOptions: { executablePath: process.env.TOY_CHROMIUM },
  },
};
