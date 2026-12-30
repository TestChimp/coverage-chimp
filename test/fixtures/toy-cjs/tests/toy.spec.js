const { test, expect } = require('@playwright/test');

test('click greets', async ({ page }) => {
  await page.goto('/');
  await page.click('#b');
  await expect(page.locator('#o')).toHaveText('world');
});

test('api hello', async ({ request }) => {
  expect((await request.get('/api/hello')).status()).toBe(200);
});

test('fails on purpose', async () => {
  expect(1).toBe(2);
});
