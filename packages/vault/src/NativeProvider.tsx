import { useEffect, useState } from 'react';
import { Button } from './components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from './components/ui/card';
import { ProviderLogo } from './ProviderLogo';

export const agents = {
  codex: { name: 'Codex', host: 'org.windowllm.codex_prototype' },
  claude: { name: 'Claude Code', host: 'org.windowllm.claude' },
};
export type Agent = keyof typeof agents;
const browser = () => (globalThis as typeof globalThis & { browser?: typeof chrome }).browser ?? chrome;
const enabledKey = (id: Agent) => 'windowllm:' + id + 'Enabled';

export function useNativeProviders(extension: boolean) {
  const [connected, setConnected] = useState<Agent[]>([]);
  useEffect(() => {
    if (!extension) return;
    const api = browser();
    const keys = Object.keys(agents) as Agent[];
    async function refresh() {
      const values = await api.storage.local.get(keys.map(enabledKey));
      setConnected(keys.filter(key => values[enabledKey(key)] === true));
    }
    void refresh();
    const changed = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && keys.some(id => enabledKey(id) in changes)) void refresh();
    };
    api.storage.onChanged.addListener(changed);
    return () => api.storage.onChanged.removeListener(changed);
  }, [extension]);
  return connected;
}

function Caution() {
  return <p className="text-amber-400">
    Sites receive answers without seeing your Claude credentials. They can originate requests that use your plan.
    Anthropic prohibits third-party developers from routing requests through users’ Free, Pro, Max or Ultra
    credentials on their behalf. Only use an authorized configuration. Allowed sites can send requests without further prompts. Follow{' '}
    <a className="underline" href="https://code.claude.com/docs/en/legal-and-compliance" target="_blank" rel="noreferrer">
      Anthropic’s terms and authentication rules
    </a>.
  </p>;
}

function Instructions({ id }: { readonly id: Agent }) {
  const [copyStatus, setCopyStatus] = useState('');
  const install = id === 'codex' ? 'add' : 'install';
  const command = `${id} plugin marketplace add windowllm/agent-plugins && ${id} plugin ${install} windowllm@windowllm`;
  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command);
      setCopyStatus('Copied');
    } catch {
      setCopyStatus('Select and copy the command above.');
    }
  }
  return <div className="text-sm space-y-3">
    <p>Install the WindowLLM plugin first. It includes the guard skill and browser connector. A standalone skill cannot register the connector.</p>
    <ol className="list-decimal pl-5 space-y-3">
      <li>Install {agents[id].name} CLI and sign in locally. You need macOS or Linux with <code>/usr/bin/python3</code>.</li>
      <li>Run this in your terminal. {agents[id].name} will fetch the plugin from{' '}
        <a href="https://github.com/windowllm/agent-plugins" target="_blank" rel="noreferrer" className="text-amber-400 underline">GitHub</a>.
        <pre className="my-2 p-3 rounded bg-muted whitespace-pre-wrap break-all select-all">{command}</pre>
        <Button type="button" variant="outline" onClick={copyCommand}>Copy command</Button>
        <span className="ml-2" aria-live="polite">{copyStatus}</span>
      </li>
      <li>{id === 'codex' ? 'In Codex, review and trust the WindowLLM SessionStart hook in /hooks. ' : 'Enable the plugin in /plugin. '}
        Start a fresh local session to register the connector. Then return here.</li>
      <li>Check the installation and allow native messaging. This checks the guard and login without sending a prompt.</li>
    </ol>
    {id === 'claude' && <Caution />}
  </div>;
}

interface Props {
  readonly id: Agent;
  readonly onCancel?: () => void;
}

export function NativeProvider({ id, onCancel }: Props) {
  const api = browser();
  const { name, host } = agents[id];
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [setup, setSetup] = useState(!!onCancel);
  async function check() {
    if (busy) return;
    setBusy(true);
    setReady(false);
    setStatus('Checking local installation…');
    try {
      if (!await api.permissions.request({ permissions: ['nativeMessaging'] })) throw Error('Allow native messaging to continue.');
      const info = await api.runtime.sendNativeMessage(host, { check: true });
      if (info?.error) throw Error(info.error);
      if (info?.protocol !== (id === 'claude' ? 3 : 2) || !info.version || !info.guard || !info.isolated) throw Error('Update the WindowLLM plugin and start a new session.');
      if (!info.signedIn) throw Error('Plugin found. Sign in to ' + name + ' and check again.');
      setStatus(name + ' connected. WindowLLM ' + info.version + ' and the guard skill are ready.');
      setReady(true);
    } catch (err) {
      setStatus((err instanceof Error ? err.message : 'Connection failed.') + ' Check the installation steps below.');
      setSetup(true);
    } finally {
      setBusy(false);
    }
  }
  async function add() {
    if (!ready || busy) return;
    await api.storage.local.set({ [enabledKey(id)]: true });
    onCancel?.();
  }
  async function remove() {
    if (!confirm('Disconnect ' + name + ' and remove its site permissions?')) return;
    const keys = [enabledKey(id), 'windowllm:' + id + 'Sites'];
    if (id === 'claude') keys.push('windowllm:claudeSitesV2');
    await api.storage.local.remove(keys);
  }
  const settings = 'codex.html?agent=' + id;
  const controls = <div className="space-y-3">
    {setup && <Instructions id={id} />}
    {!setup && id === 'claude' && <Caution />}
    <p role="status" className="text-sm">{status}</p>
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" disabled={busy} onClick={check}>Check installation</Button>
      {onCancel ? <>
        <Button disabled={!ready || busy} onClick={add}>Add {name}</Button>
        <Button variant="outline" onClick={onCancel}>Cancel</Button>
      </> : <>
        <a className="text-amber-400 underline" href={settings} target="_blank" rel="noreferrer">Manage site access</a>
        <Button variant="outline" onClick={() => setSetup(!setup)}>{setup ? 'Hide setup' : 'Setup'}</Button>
        <Button variant="destructive" onClick={remove}>Disconnect</Button>
      </>}
    </div>
  </div>;
  if (onCancel) return controls;
  return <Card><CardHeader><CardTitle className="flex gap-2"><ProviderLogo type={id} />{name}</CardTitle></CardHeader>
    <CardContent>{controls}</CardContent></Card>;
}
