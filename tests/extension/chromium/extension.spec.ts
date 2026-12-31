import { expect, test } from './fixtures';

interface ContractResult {
  readonly done: boolean;
  readonly passed: number;
  readonly failed: number;
  readonly tests: ReadonlyArray<{
    readonly scope: string;
    readonly name: string;
    readonly status: 'pass' | 'fail';
    readonly error?: string;
  }>;
}

test('real extension satisfies the shared API and extension runtime contracts', async ({ context }) => {
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:3199/?runner=chromium');
  await page.waitForFunction(() => Boolean((window as any).__windowllmExtensionE2E?.done));

  const result = await page.evaluate(() => (window as any).__windowllmExtensionE2E) as ContractResult;
  expect(result.tests.filter(contract => contract.status === 'fail')).toEqual([]);
  expect(result.failed).toBe(0);
  expect(result.passed).toBe(14);
});

test('Chrome MV3 worker and extension-owned UI load', async ({ context, extensionId, serviceWorker }) => {
  const pageErrors: string[] = [];
  const manifest = await serviceWorker.evaluate(() => (globalThis as any).chrome.runtime.getManifest());
  expect(manifest.manifest_version).toBe(3);
  expect(manifest.background.service_worker).toBe('background.js');

  await expect.poll(() => context.pages().some(candidate => candidate.url().endsWith('/options.html'))).toBe(true);
  const installedOptionsPage = context.pages().find(candidate => candidate.url().endsWith('/options.html'))!;
  installedOptionsPage.on('pageerror', error => pageErrors.push(error.message));
  await expect(
    installedOptionsPage.getByText('Set Up Your Vault', { exact: true }),
    `options errors: ${pageErrors.join('; ')}; body: ${await installedOptionsPage.locator('body').innerText()}`,
  ).toBeVisible();

  const popupPage = await context.newPage();
  popupPage.on('pageerror', error => pageErrors.push(error.message));
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(
    popupPage.getByText('Set Up Your Vault', { exact: true }),
    `popup errors: ${pageErrors.join('; ')}; body: ${await popupPage.locator('body').innerText()}`,
  ).toBeVisible();
});

test('worker restart preserves the deadline and manual lock reaches every extension page', async ({
  context, extensionId, serviceWorker,
}) => {
  const options = await context.newPage();
  const popup = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await options.locator('#extension-vault-passphrase').fill('fixture-passphrase');
  await options.getByRole('button', { name: 'Create Vault' }).click();
  const lock = options.getByRole('button', { name: 'Lock vault' });
  await expect(lock).toBeVisible();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.getByRole('button', { name: 'Lock vault' }).click();
  await expect(options.getByText('Unlock Your Vault', { exact: true })).toBeVisible();

  const status = () => options.evaluate(() => chrome.runtime.sendMessage({ type: 'vault_status' }));
  expect(await status()).toMatchObject({ isLocked: true });
  // Start with a session that has already used half its idle time.
  await context.clock.setFixedTime(new Date(Date.now() - 15 * 60 * 1000));
  await options.locator('#extension-vault-passphrase').fill('fixture-passphrase');
  await options.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(lock).toBeVisible();
  expect(await status()).toMatchObject({ isLocked: false });

  const cdp = await context.newCDPSession(options);
  let versionId = '';
  let state = '';
  cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
    for (const version of versions) {
      if (version.scriptURL === serviceWorker.url()) {
        versionId = version.versionId;
        state = version.runningStatus;
      }
    }
  });
  await cdp.send('ServiceWorker.enable');
  await expect.poll(() => state).toBe('running');
  await cdp.send('ServiceWorker.stopWorker', { versionId });
  await expect.poll(() => state).toBe('stopped');
  expect(await status()).toMatchObject({ isLocked: false });
  await expect.poll(() => state).toBe('running');
  const worker = context.serviceWorkers().find(candidate => candidate.url() === serviceWorker.url())!;
  await worker.evaluate(() => {
    const afterExpiry = Date.now() + 16 * 60 * 1000;
    Date.now = () => afterExpiry;
  });
  expect(await status()).toMatchObject({ isLocked: true });
  await expect(options.getByText('Unlock Your Vault', { exact: true })).toBeVisible();
  await expect(popup.getByText('Unlock Your Vault', { exact: true })).toBeVisible();
});

test('native provider setup uses the registered Chrome ID and copyable GitHub commands', async ({
  context, extensionId, serviceWorker,
}) => {
  expect(extensionId).toBe('cinagdeelhdkebcpknminkbjkmcijkne');
  const manifest = await serviceWorker.evaluate(() => chrome.runtime.getManifest());
  expect(manifest.optional_permissions).toContain('nativeMessaging');
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/options.html`);
  await page.locator('#extension-vault-passphrase').fill('fixture-passphrase');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Create Vault').click();
  await button('Add Provider').click();
  for (const [label, cli, install] of [['Codex', 'codex', 'add'], ['Claude Code', 'claude', 'install']]) {
    await button(label).click();
    await expect(page.locator('pre')).toHaveText(
      `${cli} plugin marketplace add windowllm/agent-plugins && ${cli} plugin ${install} windowllm@windowllm`,
    );
    await button('Copy command').click();
    await expect(page.getByText('Copied', { exact: true })).toBeVisible();
    await expect(button('Add ' + label)).toBeDisabled();
  }
});
