// Explicit live test only. Uses ChatGPT subscription quota.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const home = await mkdtemp(join(tmpdir(), 'windowllm-live-'));
const env = { HOME: home, CODEX_HOME: join(home, '.codex'), PATH: process.env.PATH, TMPDIR: home };
const profile = join(home, process.platform === 'darwin'
  ? 'Library/Application Support/Google/Chrome for Testing' : '.config/google-chrome');
const dir = resolve('packages/extension/dist');
try {
  await mkdir(env.CODEX_HOME);
  await mkdir(profile, { recursive: true });
  // Only the disposable plugin copy uses the experimental two-turn test host.
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: home, env, encoding: 'utf8' });
  run('codex', 'plugin', 'marketplace', 'add', resolve('../agent-plugins'));
  const { installedPath } = JSON.parse(run('codex', 'plugin', 'add', 'windowllm@windowllm', '--json'));
  await copyFile(join(import.meta.dirname, 'probe.py'), join(installedPath, 'host.py'));
  run('/usr/bin/python3', '-I', join(installedPath, 'register.py'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', executablePath: process.env.WINDOWLLM_CHROMIUM,
    env: { ...env, CODEX_HOME: process.env.CODEX_HOME || join(homedir(), '.codex') },
    args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
  });
  try {
    const site = await context.newPage();
    await site.route('https://sheet.test/', route => route.fulfill({
      contentType: 'text/html',
      body: '<table><tr><td id="B2"></td></tr></table><script>document.querySelector("td").textContent = 10000 + Math.floor(Math.random()*90000); window.read_cell = cell => Number(document.getElementById(cell).textContent)</script>',
    }));
    await site.goto('https://sheet.test/');
    const page = await context.newPage();
    // The test driver relays this single operation. No general RPC or website access.
    let cell;
    await page.exposeFunction('readCell', async name => {
      assert.equal(name, 'B2');
      cell = await site.evaluate(key => window.read_cell(key), name);
      return cell;
    });
    await page.goto('chrome-extension://cinagdeelhdkebcpknminkbjkmcijkne/codex.html');
    const turns = await page.evaluate(() => new Promise((resolve, reject) => {
      const port = chrome.runtime.connectNative('org.windowllm.codex_prototype');
      const turns = [];
      let deltas = [];
      port.onDisconnect.addListener(() => reject(Error(chrome.runtime.lastError?.message || 'Disconnected')));
      port.onMessage.addListener(async data => {
        if (data.error) reject(Error(data.error));
        if (data.cell) port.postMessage({ value: await window.readCell(data.cell) });
        if (data.delta) deltas.push(data.delta);
        if ('answer' in data) {
          turns.push({ ...data, deltas });
          deltas = [];
        }
        if (data.done) resolve(turns);
      });
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 128;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'blue';
      ctx.fillRect(0, 0, 128, 128);
      port.postMessage({ image: canvas.toDataURL() });
    }));
    console.log(JSON.stringify(turns));
    assert.match(turns[0].answer, /^blue\.?$/i);
    assert.ok(cell);
    assert.equal(turns[1].answer, 'GOLD-247 ' + cell);
    assert.ok(turns[1].deltas.length > 1);
    assert.equal(turns[1].deltas.join(''), turns[1].answer);
  } finally {
    await context.close();
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
