const api = globalThis.browser ?? chrome;
const agent = new URLSearchParams(location.search).get('agent') === 'claude' ? 'claude' : 'codex';
const name = agent === 'claude' ? 'Claude Code' : 'Codex';
const host = agent === 'claude' ? 'org.windowllm.claude' : 'org.windowllm.codex_prototype';
if (agent === 'claude') {
  document.title = 'WindowLLM | Claude Code';
  document.querySelector('h1').textContent = name;
  document.querySelector('#intro').textContent = 'Allowed sites can send prompts and images to Claude Code and receive answers without asking each time. Your sign-in stays with Claude Code.';
  document.querySelector('h2').textContent = 'Sites allowed to request Claude Code';
  document.querySelector('details').hidden = true;
  document.querySelector('#mcp-source').textContent = 'Claude Code uses only local stdio servers you configure in ~/.config/windowllm/mcp.json.';
  document.querySelector('#terms').hidden = false;
}
const enable = document.querySelector('#enable');
const sitesKey = agent === 'claude' ? 'windowllm:claudeSitesV2' : 'windowllm:codexSites';
const check = document.querySelector('#check');
const send = document.querySelector('#send');
const promptInput = document.querySelector('#prompt');
const statusOutput = document.querySelector('#status');
const answer = document.querySelector('#answer');

async function request(message, output) {
  check.disabled = send.disabled = true;
  output.textContent = 'Connecting…';
  try {
    if (message.check) {
      enable.disabled = true;
      if (!await api.permissions.request({ permissions: ['nativeMessaging'] })) {
        throw new Error('Native messaging permission is required.');
      }
    }
    const result = message.check
      ? await api.runtime.sendMessage({ type: 'native_check', agent })
      : await api.runtime.sendNativeMessage(host, message);
    if (result.error) throw new Error(result.error);
    if (message.check) {
      if (!result.isolated || !result.guard || result.protocol !== (agent === 'claude' ? 3 : 2) || !result.version) throw new Error('Update the WindowLLM plugin.');
      output.textContent = result.signedIn ? 'Connected and ready.' : agent === 'claude' ? 'Sign in to Claude Code.' : 'Connected. Sign in with ChatGPT in Codex.';
      enable.disabled = send.disabled = !result.signedIn;
    } else {
      output.textContent = result.text;
      send.disabled = false;
    }
  } catch (error) {
    output.textContent = error.message + ' Check the WindowLLM plugin and hook trust, then retry the connection.';
  } finally {
    check.disabled = false;
  }
}

check.onclick = () => request({ check: true }, statusOutput);
send.onclick = () => {
  if (promptInput.value.trim()) request({ prompt: promptInput.value }, answer);
};

async function getSites() {
  return (await api.storage.local.get(sitesKey))[sitesKey] ?? {};
}

async function render() {
  const list = document.querySelector('#sites');
  list.replaceChildren();
  for (const [origin, mode] of Object.entries(await getSites())) {
    const row = document.createElement('li');
    row.textContent = origin + (mode.startsWith('personal') ? ' · Ask for each action' : ' · Chat and site tools')
      + (mode.includes('+shell') ? ' · Shell' : '') + (mode.includes('+mcp') ? ' · MCP' : '');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'secondary';
    remove.textContent = 'Remove';
    remove.onclick = async () => {
      const sites = await getSites();
      delete sites[origin];
      await api.storage.local.set({ [sitesKey]: sites });
    };
    row.append(document.createElement('br'), remove);
    list.append(row);
  }
}

document.querySelector('#add').onsubmit = async event => {
  event.preventDefault();
  if (enable.disabled) return;
  const notice = document.querySelector('#notice');
  const url = new URL(document.querySelector('#origin').value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.hostname.endsWith('.localhost');
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    notice.textContent = 'Enter only an HTTPS origin or a local development origin.';
    return;
  }
  const mode = document.querySelector('#personal').checked ? 'personal'
    + (document.querySelector('#shell').checked ? '+shell' : '')
    + (document.querySelector('#mcp').checked ? '+mcp' : '') : 'chat';
  const sites = await getSites();
  sites[url.origin] = mode;
  await api.storage.local.set({ [sitesKey]: sites });
  notice.textContent = 'Access updated for ' + url.origin;
  event.target.reset();
  document.querySelector('#additional').hidden = true;
};
api.storage.onChanged.addListener(changes => { if (changes[sitesKey]) void render(); });
void render();
document.querySelector('#personal').onchange = event => {
  document.querySelector('#additional').hidden = !event.target.checked;
};
