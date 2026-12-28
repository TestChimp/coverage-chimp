import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  use: {
    baseURL: `http://127.0.0.1:${process.env.APP_PORT}`,
    launchOptions: { executablePath: process.env.TOY_CHROMIUM },
  },
});
