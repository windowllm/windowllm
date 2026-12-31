// Opt-in subscription test using the actual plugin, extension and website API.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const home = await mkdtemp(join(tmpdir(), 'windowllm-site-'));
const env = { HOME: home, CODEX_HOME: join(home, '.codex'), PATH: process.env.PATH, TMPDIR: home };
const profile = join(home, process.platform === 'darwin'
  ? 'Library/Application Support/Google/Chrome for Testing' : '.config/google-chrome');
const dir = resolve('packages/extension/dist');
const site = 'https://sheet.test';
const extension = 'chrome-extension://cinagdeelhdkebcpknminkbjkmcijkne/';
const mode = process.argv[2] ?? 'all';
const fixture = process.argv[3] === 'claude-fixture';
const claude = fixture || process.argv[3] === 'claude';
const agent = claude ? 'claude' : 'codex';
const label = claude ? 'Claude Code' : 'Codex';
try {
  await mkdir(env.CODEX_HOME);
  await mkdir(profile, { recursive: true });
  const config = join(home, '.config/windowllm');
  await mkdir(config, { recursive: true });
  await writeFile(join(config, 'actions.json'), JSON.stringify({ [site]: { stamp: ['/usr/bin/printf', 'BRONZE-913'] } }));
  if (mode === 'actions' && claude) {
    await writeFile(join(config, 'mcp.json'), JSON.stringify({ mcpServers: {
      fixture: { command: '/usr/bin/python3', args: ['-I', resolve('tests/extension/codex-live/fixture_mcp.py')] }
    } }));
  }
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: home, env, encoding: 'utf8' });
  if (claude) {
    run('claude', 'plugin', 'marketplace', 'add', resolve('../agent-plugins'));
    run('claude', 'plugin', 'install', 'windowllm@windowllm');
    run('claude', '--init-only');
    // Keep registration in the temporary profile. Only the stock CLI uses its normal login.
    await mkdir(join(home, '.local/bin'), { recursive: true });
    if (fixture) {
      const script = await readFile(new URL('./claude_fixture.py', import.meta.url));
      await writeFile(join(home, '.local/bin/claude'), script, { mode: 0o700 });
    } else {
      await writeFile(join(home, '.local/bin/claude'), '#!/bin/sh\nexport HOME="$USER_HOME"\nexec claude "$@"\n', { mode: 0o700 });
      Object.assign(env, { USER_HOME: homedir(), USER: process.env.USER, TMPDIR: tmpdir() });
    }
  } else {
    run('codex', 'plugin', 'marketplace', 'add', resolve('../agent-plugins'));
    const { installedPath } = JSON.parse(run('codex', 'plugin', 'add', 'windowllm@windowllm', '--json'));
    run('/usr/bin/python3', '-I', join(installedPath, 'register.py'));
  }
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', executablePath: process.env.WINDOWLLM_CHROMIUM,
    env: { ...env, CODEX_HOME: process.env.CODEX_HOME || join(homedir(), '.codex') },
    args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
  });
  try {
    const options = await context.newPage();
    options.setDefaultTimeout(8000);
    options.on('pageerror', error => console.error(error.message));
    const button = name => options.getByRole('button', { name, exact: true });
    await options.goto(extension + 'options.html');
    await options.locator('input[type=password]').first().fill('disposable-test');
    await button('Create Vault').click();
    await button('Add Provider').click();
    await button(label).click();
    if (claude) await options.getByText('Anthropic’s terms and authentication rules').waitFor();
    assert.ok(await button('Add ' + label).isDisabled());
    await button('Check installation').click();
    await button('Check installation').waitFor();
    await options.waitForFunction(() => !document.body.innerText.includes('Checking local installation'), null, { timeout: 40000 });
    assert.ok(await button('Add ' + label).isEnabled(), await options.locator('[role=status]').last().innerText());
    await button('Add ' + label).click();
    await options.getByText('Manage site access').waitFor();
    console.log(label, 'provider setup passed');
    await options.goto(extension + 'codex.html?agent=' + agent);
    await options.click('#check');
    await options.waitForSelector('#check:enabled');
    assert.equal(await options.innerText('#status'), 'Connected and ready.');
    // Both fixture pages have normal vault permission. Only one has Codex access.
    await options.evaluate(async origins => {
      for (const origin of origins) await chrome.runtime.sendMessage({ type: 'grant_permission', payload: { origin } });
    }, [site, 'https://other.test']);
    const page = await context.newPage();
    await page.route('https://*.test/**', route => route.fulfill({
      contentType: 'text/html', body: '<table><tr><td id="B2">89778</td></tr></table>',
    }));
    if (claude) {
      assert.ok(await options.isVisible('#terms'));
      await options.evaluate(() => chrome.storage.local.set({
        'windowllm:claudeSites': { 'https://other.test': 'personal' },
      }));
    }
    await options.fill('#origin', site);
    await options.check('#personal');
    if (mode === 'actions') {
      await options.check('#shell');
      if (claude) await options.check('#mcp');
    }
    await options.click('#enable');
    await options.waitForSelector('#sites li');
    await page.goto('https://other.test/');
    const models = () => page.evaluate(async () => (await window.llm.models.list()).map(m => m.id));
    assert.deepEqual(await models(), []);
    await page.goto(site);
    assert.deepEqual(await models(), [agent + '/default']);
    console.log('Origin-scoped discovery passed');
    if (mode === 'all' || mode === 'chat') {
      const noPopup = () => assert.fail('Ordinary inference opened a review window');
      context.on('page', noPopup);
      const result = await page.evaluate(async model => {
        const session = await window.llm.requestSession({ model, tools: [{
          name: 'read_cell', description: 'Read the spreadsheet cell specified by address',
          parameters: { type: 'object', properties: { cell: { type: 'string' } }, required: ['cell'], additionalProperties: false },
        }] });
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 128;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'blue';
        ctx.fillRect(0, 0, 128, 128);
        const first = await session.complete({role: 'user', content: [
          {type: 'text', text:'Remember GOLD-247. Identify the image color. Answer only with its name.'},
          {type: 'image', data: canvas.toDataURL()},
        ]});
        const next = await session.complete('Call read_cell for B2 now. Do not guess the value.');
        const call = next.toolCalls?.[0];
        if (call?.name !== 'read_cell' || call.arguments.cell !== 'B2') throw Error('Missing B2 tool request');
        const values = [];
        for await (const chunk of session.stream([
          { role: 'tool', toolCallId: call.id, content: document.getElementById(call.arguments.cell).textContent },
          { role: 'user', content: 'The result is above. Reply only with the remembered code and the cell value separated by one space.' },
        ])) if (chunk.type === 'text') values.push(chunk.text);
        session.destroy();
        return [first.message.content, call.name, values];
      }, agent + '/default');
      context.off('page', noPopup);
      console.log(result);
      assert.match(result[0], /^blue\.?$/i);
      assert.ok(result[2].length > 1);
      assert.equal(result[2].join('').trim(), 'GOLD-247 89778');
    }
    if (mode === 'actions') {
      const requests = [
        ['Request personal_shell with exactly this command: printf SHELL-314. Return only its stdout.',
         'Run this shell command once?', { command: 'printf SHELL-314' }, 'SHELL-314'],
      ];
      // Only Claude uses the disposable MCP catalog. Never invoke the user's own servers.
      if (claude) requests.push([
        'Request personal_mcp_call for server fixture, tool fixture_stamp, arguments "{}". Return only the stamp.',
        'Call this MCP tool once?', { server: 'fixture', tool: 'fixture_stamp', arguments: {} }, 'AMBER-628',
      ]);
      for (const [prompt, title, expected, stamp] of requests) {
        const decisions = [];
        const handle = async popup => {
          await popup.waitForSelector('#allow:enabled');
          const heading = await popup.innerText('#title');
          assert.equal(await popup.innerText('#site'), site);
          const detail = JSON.parse(await popup.innerText('#detail'));
          if (!decisions.length) {
            assert.equal(heading, title);
            assert.deepEqual(detail, expected);
          } else {
            assert.equal(heading, 'Share this result once?');
            assert.ok(detail.includes(stamp));
          }
          decisions.push(heading);
          await popup.click('#allow');
        };
        context.on('page', handle);
        const value = await page.evaluate(async ({model, prompt}) => {
          const session = await window.llm.requestSession({ model });
          try { return (await session.complete(prompt)).message.content; }
          finally { session.destroy(); }
        }, { model: agent + '/default', prompt });
        context.off('page', handle);
        assert.equal(value.trim(), stamp);
        assert.equal(decisions.length, 2);
        console.log(title, 'approval and release passed');
      }
    }
    if (mode === 'all' || mode === 'personal') {
      const ask = () => page.evaluate(async model => {
        const session = await window.llm.requestSession({ model });
        try {
          const result = await session.complete('Request approval using personal_task_stamp and return only the stamp it provides.');
          return result.message.content;
        } catch (error) { return error.message; }
        finally { session.destroy(); }
      }, agent + '/default');
      const review = async (label, accept) => {
        const popup = await context.waitForEvent('page', { timeout: 60000 });
        await popup.waitForSelector('#allow:enabled');
        assert.equal(await popup.innerText('#site'), site);
        assert.match(await popup.innerText('#title'), label);
        if (accept) assert.match(await popup.innerText('#detail'), /BRONZE-913/);
        await popup.click(accept ? '#allow' : '#deny');
      };
      const denied = ask();
      await review(/Run this local task/, false);
      assert.match(await denied, /denied/);
      const approved = ask();
      await review(/Run this local task/, true);
      await review(/Share this result/, true);
      assert.equal((await approved).trim(), 'BRONZE-913');
      console.log('Denial, fresh approval and result release passed');
    }
    await options.click('#sites button');
    await options.waitForSelector('#sites li', { state: 'detached' });
    assert.deepEqual(await models(), []);
    console.log('Revocation passed');
  } finally {
    await context.close();
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
