// Run after build:codex. Never use the developer's browser profile or Codex login.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const home = await mkdtemp(join(tmpdir(), 'windowllm-codex-'));
const env = {
  HOME: home,
  CODEX_HOME: join(home, '.codex'),
  PATH: process.env.PATH,
  TMPDIR: home,
};
const run = (command, ...args) => execFileSync(command, args, { cwd: home, env, encoding: 'utf8' });
const profile = join(home, process.platform === 'darwin'
  ? 'Library/Application Support/Google/Chrome for Testing'
  : '.config/google-chrome');
const dir = resolve('packages/extension/dist');
try {
  await mkdir(env.CODEX_HOME);
  await mkdir(profile, { recursive: true });
  run('codex', 'plugin', 'marketplace', 'add', resolve('../agent-plugins'));
  const { installedPath } = JSON.parse(run('codex', 'plugin', 'add', 'windowllm@windowllm', '--json'));
  // Exercise the installed hook in isolation. Do not modify Codex's hook trust.
  const hooks = JSON.parse(await readFile(join(installedPath, 'hooks/codex.json'), 'utf8'));
  const command = hooks.hooks.SessionStart[0].hooks[0].command;
  assert.equal(command, '/usr/bin/python3 -I "${PLUGIN_ROOT}/register.py"');
  run('/usr/bin/python3', '-I', join(installedPath, 'register.py'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', executablePath: process.env.WINDOWLLM_CHROMIUM,
    headless: true, env,
    args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
  });
  try {
    const page = await context.newPage();
    await page.goto('chrome-extension://cinagdeelhdkebcpknminkbjkmcijkne/codex.html');
    await page.click('#check');
    await page.waitForSelector('#check:enabled');
    assert.equal(await page.innerText('#status'), 'Connected. Sign in with ChatGPT in Codex.');
    assert(await page.isDisabled('#send'));
    console.log('Extension launched the installed plugin and confirmed Codex isolation.');
  } finally {
    await context.close();
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
