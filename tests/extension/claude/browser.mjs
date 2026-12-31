// Pass --live to run one fixed subscription diagnostic from a temporary browser profile.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const live = process.argv.includes("--live");
const home = await mkdtemp(join(tmpdir(), 'windowllm-claude-'));
const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: process.env.PATH, TMPDIR: home };
const profile = join(home, process.platform === 'darwin'
  ? 'Library/Application Support/Google/Chrome for Testing' : '.config/google-chrome');
const dir = resolve('packages/extension/dist');
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: home, env, encoding: 'utf8', timeout: 60000 });
try {
  await mkdir(profile, { recursive: true });
  await writeFile(join(home, 'temporary-windowllm-test'), '');
  run('/usr/bin/python3', '-I', join(import.meta.dirname, 'install.py'));
  const details = run('claude', 'plugin', 'details', 'windowllm-test@windowllm-lab');
  assert.match(details, /Skills.*label/);
  assert.match(details, /Hooks.*SessionStart/);
  run('claude', '--init-only');
  const manifest = JSON.parse(await readFile(join(profile, 'NativeMessagingHosts/org.windowllm.claude_test.json')));
  // Local marketplaces can run hooks from the source directory or the installed copy.
  const root = await realpath(home);
  assert.ok([join(root, 'market/fixture/host.py'),
    join(root, '.claude/plugins/cache/windowllm-lab/windowllm-test/0.1.0/host.py')].includes(manifest.path));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', executablePath: process.env.WINDOWLLM_CHROMIUM,
    env: live ? { ...env, WINDOWLLM_LIVE_CLAUDE_HOME: process.env.HOME, USER: process.env.USER, TMPDIR: process.env.TMPDIR } : env,
    args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
  });
  try {
    const page = await context.newPage();
    await page.goto('chrome-extension://cinagdeelhdkebcpknminkbjkmcijkne/codex.html');
    const reply = await page.evaluate(() =>
      chrome.runtime.sendNativeMessage('org.windowllm.claude_test', { check: true }));
    assert.equal(reply.version, run('claude', '--version').trim());
    if (live) assert.equal(reply.answer.split('\n').at(-1), '7291');
    console.log('Plugin install, skill discovery, SessionStart registration, Native Messaging and CLI launch passed.', reply);
  } finally {
    await context.close();
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
