import { test, expect, type Page } from '@playwright/test';

const vault = 'https://windowllm.localhost:3100/vault';
const idle = 30 * 60 * 1000;
const start = Date.UTC(2026, 11, 1);
const lockButton = (page: Page) => page.getByRole('button', { name: 'Lock vault' });
const prompt = (page: Page) => page.getByRole('button', { name: 'Unlock Vault' });

async function setup(page: Page) {
  await page.goto(vault);
  await page.locator('#vault-passphrase').fill('fixture-passphrase');
  await page.getByRole('button', { name: 'Create Vault' }).click();
  await expect(lockButton(page)).toBeVisible();
  await page.evaluate(async () => {
    await window.vaultAPI!.providers.create({
      type: 'openai', name: 'Test', enabled: false, apiKey: 'fixture-value',
    });
  });
}

test('manual lock clears a second dashboard and prevents reload restoration', async ({ page, context }) => {
  await setup(page);
  const other = await context.newPage();
  await other.goto(vault);
  await expect(lockButton(other)).toBeVisible();
  await lockButton(page).click();
  await expect(prompt(other)).toBeVisible();
  await expect(other.locator('#vault-passphrase')).toHaveValue('');
  expect(await other.evaluate(() => window.vaultAPI!.encryption_.isLocked())).toBe(true);
  await other.reload();
  await expect(prompt(other)).toBeVisible();
});

test('passive reload does not renew activity and expiry is shared', async ({ page, context }) => {
  await context.clock.install({ time: new Date(start) });
  await setup(page);
  const other = await context.newPage();
  await other.goto(vault);
  await expect(lockButton(other)).toBeVisible();
  await context.clock.fastForward(idle - 10000);
  await other.reload();
  await expect(lockButton(other)).toBeVisible();
  await context.clock.fastForward(10000);
  await expect(prompt(page)).toBeVisible();
  await expect(prompt(other)).toBeVisible();
});

test('a key save renews activity for both windows', async ({ page, context }) => {
  await context.clock.install({ time: new Date(start) });
  await setup(page);
  const other = await context.newPage();
  await other.goto(vault);
  await expect(lockButton(other)).toBeVisible();
  await context.clock.fastForward(idle / 2);
  await other.evaluate(() => window.vaultAPI!.providers.create({
    type: 'openai', name: 'Second', enabled: false, apiKey: 'second-fixture',
  }));
  await context.clock.fastForward(idle / 2 + 1000);
  await expect.poll(() => page.evaluate(() => window.vaultAPI!.encryption_.isLocked())).toBe(false);
  await context.clock.fastForward(idle / 2);
  await expect(prompt(page)).toBeVisible();
  await expect(prompt(other)).toBeVisible();
});

test('a browser restart restores only the remaining idle time', async ({ playwright, browserName }, info) => {
  const profile = info.outputPath('vault-profile');
  for (const elapsed of [0, idle - 1, idle]) {
    const context = await playwright[browserName].launchPersistentContext(profile, {
      ignoreHTTPSErrors: true,
      channel: browserName === 'chromium' ? 'chromium' : undefined,
    });
    try {
      await context.clock.setFixedTime(new Date(start + elapsed));
      const page = await context.newPage();
      if (!elapsed) {
        await setup(page);
      } else {
        await page.goto(vault);
        await expect(elapsed < idle ? lockButton(page) : prompt(page)).toBeVisible();
        expect(await page.evaluate(() => window.vaultAPI!.encryption_.isLocked())).toBe(elapsed === idle);
      }
    } finally {
      await context.close();
    }
  }
});
