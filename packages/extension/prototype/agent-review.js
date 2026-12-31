const api = globalThis.browser ?? chrome;
const port = api.runtime.connect({ name: 'review' });
const el = id => document.getElementById(id);
let provider;
const allow = el('allow');
const file = el('file');
const deny = () => port.postMessage({ approved: false });
el('deny').onclick = deny;
port.onDisconnect.addListener(() => window.close());
function approve(result) {
  allow.disabled = true;
  port.postMessage({ approved: true, result });
}
function release(text) {
  el('title').textContent = 'Share this result once?';
  el('explain').textContent = provider + ' and the site above may receive the entire text. Check for private information before sharing.';
  el('label').textContent = 'Exact text as a JSON string';
  el('detail').textContent = JSON.stringify(text).replace(/[\u202a-\u202e\u2066-\u2069]/g,
    c => '\\u' + c.charCodeAt(0).toString(16));
  allow.textContent = 'Share once';
  allow.onclick = () => approve(text);
  allow.disabled = false;
  el('deny').focus();
}
port.onMessage.addListener(({ origin, action, agent }) => {
  provider = agent;
  el('site').textContent = origin;
  document.querySelector('small').textContent = provider + ' / One-time permission';
  el('detail').textContent = action.detail;
  if (action.kind === 'release') return release(action.detail);
  if (action.kind === 'read') {
    el('title').textContent = 'Choose a text file to preview';
    el('label').textContent = 'Purpose supplied by the agent';
    el('explain').textContent = 'Choose the file yourself. Nothing is shared until you review and approve its contents.';
    file.hidden = false;
    file.onchange = () => { allow.disabled = !file.files.length; };
    allow.textContent = 'Read once for preview';
    allow.onclick = async () => {
      const selected = file.files[0];
      if (!selected || selected.size > 65536) {
        el('error').textContent = 'Choose a text file up to 64 KiB.';
        return;
      }
      file.hidden = true;
      allow.disabled = true;
      release(await selected.text());
    };
    return;
  }
  if (action.kind === 'shell') {
    el('title').textContent = 'Run this shell command once?';
    el('explain').textContent = 'Runs /bin/sh in a temporary directory with read-only access and no network. Commands may read personal files. Review the entire command. Sharing output requires another decision.';
    el('label').textContent = 'Exact shell input (JSON)';
    allow.textContent = 'Run once';
    allow.onclick = () => approve('');
  } else if (action.kind === 'mcp' || action.kind === 'mcp-list') {
    const listing = action.kind === 'mcp-list';
    el('title').textContent = listing ? 'Inspect MCP tools once?' : 'Call this MCP tool once?';
    el('explain').textContent = listing ? 'This may start configured servers. You will review their details before sharing.' :
      'This sends the arguments to the configured server and may change external data. Denying release cannot undo the call.';
    el('label').textContent = listing ? 'Server (empty lists server names)' : 'Server, tool and exact arguments';
    allow.textContent = listing ? 'Inspect once' : 'Call once';
    allow.onclick = () => approve('');
  } else if (action.kind === 'task') {
    el('title').textContent = 'Run this local task once?';
    el('explain').textContent = 'This runs with your user privileges and can change local data. You will review its output separately.';
    el('label').textContent = 'Your configured program and exact arguments';
    allow.textContent = 'Run once';
    allow.onclick = () => approve('');
  } else if (action.kind === 'save') {
    el('title').textContent = 'Download this text file?';
    el('explain').textContent = 'The site requests a plain text download named windowllm.txt.';
    allow.textContent = 'Download once';
    allow.onclick = () => {
      const link = document.createElement('a');
      link.download = 'windowllm.txt';
      link.href = URL.createObjectURL(new Blob([action.detail], { type: 'text/plain' }));
      link.click();
      approve('Download requested');
    };
  } else return deny();
  allow.disabled = false;
});
