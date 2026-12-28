import { test, expect } from '@playwright/test';

const expected: string = 'world';

test('click greets', async ({ page }) => {
  await page.goto('/');
  await page.click('#b');
  await expect(page.locator('#o')).toHaveText(expected);
});

test('api hello', async ({ request }) => {
  expect((await request.get('/api/hello')).status()).toBe(200);
});

test('fails on purpose', async () => {
  expect(1).toBe(2);
});
