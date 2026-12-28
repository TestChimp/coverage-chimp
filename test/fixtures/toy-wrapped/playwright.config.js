import { defineConfig } from '@playwright/test';

// What a `.env` file loaded with `override: true` does.
process.env.TESTCHIMP_API_KEY = 'key-from-the-suite';
process.env.TESTCHIMP_BACKEND_URL = 'https://example.invalid';
process.env.TESTCHIMP_INGRESS_URL = 'https://example.invalid';
process.env.TESTCHIMP_PLATFORM_BACKEND_URL = 'https://example.invalid';

export default defineConfig({
  testDir: 'tests',
  reporter: [['list'], ['@testchimp/playwright/reporter']],
  use: {
    baseURL: `http://127.0.0.1:${process.env.APP_PORT}`,
    launchOptions: { executablePath: process.env.TOY_CHROMIUM },
  },
});
