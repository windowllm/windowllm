import type { PersonalAction } from './native.js';

/** The decision port must originate in the exact extension window opened for this action. */
export function reviewOnce(
  api: typeof chrome, origin: string, action: PersonalAction, signal: AbortSignal, agent = 'Codex',
): Promise<string> {
  if (signal.aborted || !['read', 'save', 'task', 'release', 'shell', 'mcp', 'mcp-list'].includes(action.kind)
      || typeof action.detail !== 'string' || action.detail.length > 65536) {
    return Promise.reject(new Error('Invalid personal request.'));
  }
  const url = api.runtime.getURL('agent-review.html') + '#' + crypto.randomUUID();
  return new Promise((resolve, reject) => {
    let windowId: number | undefined;
    let connected = false;
    let closed = false;
    const finish = (result?: string) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', deny);
      api.runtime.onConnect.removeListener(onConnect);
      api.windows.onRemoved.removeListener(onRemoved);
      if (windowId !== undefined) void api.windows.remove(windowId).catch(() => {});
      if (typeof result === 'string') resolve(result);
      else reject(new Error('Personal action denied or expired.'));
    };
    const deny = () => finish();
    const onRemoved = (id: number) => { if (id === windowId) deny(); };
    const timer = setTimeout(deny, 90_000);
    const onConnect = (port: chrome.runtime.Port) => {
      if (connected || port.name !== 'review' || port.sender?.url !== url ||
          port.sender.id !== api.runtime.id || port.sender.frameId !== 0 ||
          windowId === undefined || port.sender.tab?.windowId !== windowId) return;
      connected = true;
      port.onDisconnect.addListener(deny);
      port.onMessage.addListener(msg => {
        if (msg?.approved !== true || typeof msg.result !== 'string') return deny();
        finish(msg.result);
      });
      port.postMessage({ origin, action, agent });
    };
    signal.addEventListener('abort', deny);
    api.runtime.onConnect.addListener(onConnect);
    api.windows.onRemoved.addListener(onRemoved);
    // Create a blank window first so no page can connect before its window ID is known.
    void api.windows.create({ type: 'popup', url: 'about:blank', width: 560, height: 620 }).then(async win => {
      windowId = win?.id;
      if (closed && windowId !== undefined) return void api.windows.remove(windowId);
      const tab = win?.tabs?.[0]?.id;
      if (windowId === undefined || tab === undefined) return deny();
      await api.tabs.update(tab, { url });
    }).catch(deny);
  });
}
