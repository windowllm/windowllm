// Chromium may leave an already-running worker without native bindings after
// an optional grant. Keep consent in the worker and delegate only the port.
export async function connectAgent(runtime: typeof chrome.runtime, host: string): Promise<chrome.runtime.Port> {
  if (typeof runtime.connectNative === 'function') return runtime.connectNative(host);

  const url = runtime.getURL('native-context.html') + '#' + crypto.randomUUID();
  return new Promise((resolve, reject) => {
    let tabId: number | undefined;
    let finished = false;
    const cleanup = () => {
      finished = true;
      clearTimeout(timer);
      runtime.onConnect.removeListener(accept);
    };
    const accept = (port: chrome.runtime.Port) => {
      const sender = port.sender;
      if (port.name !== 'native-context' || sender?.id !== runtime.id || sender.url !== url ||
          sender.tab?.id !== tabId || tabId === undefined) return;
      cleanup();
      try {
        port.postMessage({ host });
        resolve(port);
      } catch (error) {
        reject(error);
      }
    };
    const fail = () => {
      cleanup();
      reject(new Error('Unable to open the native messaging connection.'));
    };
    const timer = setTimeout(fail, 10000);
    runtime.onConnect.addListener(accept);
    // Prefer a fresh hidden frame in an existing extension settings tab.
    // If Settings is closed, an inactive extension tab closes on disconnect.
    void (async () => {
      const contexts = await runtime.getContexts({ contextTypes: [runtime.ContextType.TAB] });
      const pages = [runtime.getURL('options.html'), runtime.getURL('codex.html')];
      const settings = contexts.find(c => c.frameId === 0 &&
        pages.includes(c.documentUrl?.split(/[?#]/)[0] ?? ''));
      if (settings && !finished) {
        tabId = settings.tabId;
        const received = await runtime.sendMessage({ type: 'native_frame', tabId, url }).catch(() => false);
        if (received || finished) return;
      }
      if (finished) return;
      const tab = await chrome.tabs.create({ active: false, url: 'about:blank' });
      if (tab.id === undefined) return fail();
      if (finished) return void chrome.tabs.remove(tab.id);
      tabId = tab.id;
      await chrome.tabs.update(tabId, { url });
    })().catch(fail);
  });
}
