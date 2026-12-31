import { expect, it, vi } from 'vitest';
import { reviewOnce } from './native-consent.js';
import { claude, codex, nativeAdapter, type NativeAccess } from './native.js';

function channel<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    addListener: (fn: (value: T) => void) => listeners.add(fn),
    removeListener: (fn: (value: T) => void) => listeners.delete(fn),
    send: (value: T) => { for (const fn of listeners) fn(value); },
  };
}

const origin = 'https://sheet.test';
const action = { kind: 'task', detail: 'stamp' } as const;
const req = { model: 'default', messages: [{ role: 'user' as const, content: 'Hi' }] };

function fixture(overrides: Partial<NativeAccess> = {}, provider = codex) {
  const onMessage = channel<unknown>();
  const port = { onMessage, onDisconnect: channel(), disconnect: vi.fn(), postMessage: vi.fn() };
  const runtime = { connectNative: vi.fn(() => port) };
  const access = { origin, personal: false, verify: vi.fn(async () => {}),
    review: vi.fn(async () => 'approved value'), ...overrides };
  const adapter = nativeAdapter(runtime as unknown as typeof chrome.runtime, provider, access);
  return { adapter, runtime, port, access };
}

it('selects the host in the extension and forwards only normalized fields', async () => {
  const { adapter, port, runtime } = fixture();
  const request = { ...req, origin: 'https://other.test', personal: true, method: 'other', host: 'other' };
  const response = adapter.complete(request);
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalled());
  expect(runtime.connectNative).toHaveBeenCalledWith(codex.host);
  expect(port.postMessage).toHaveBeenCalledWith({
    type: 'complete', origin, personal: false, messages: req.messages, instructions: '', tools: [],
  });
  port.onMessage.send({ type: 'text', content: 'abc' });
  port.onMessage.send({ type: 'text', content: 'def' });
  port.onMessage.send({ type: 'done' });
  expect((await response).message.content).toBe('abcdef');
  expect(port.disconnect).toHaveBeenCalledOnce();
});

it('does not open a review for a chat-only grant', async () => {
  const { adapter, port, access } = fixture();
  const response = adapter.complete(req);
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalled());
  port.onMessage.send({ type: 'review', action });
  await expect(response).rejects.toThrow('disabled');
  expect(access.review).not.toHaveBeenCalled();
  expect(port.postMessage).toHaveBeenCalledOnce();
});

it('rechecks grants after review and before releasing a result', async () => {
  let valid = true;
  const { adapter, port } = fixture({
    personal: true,
    verify: async () => { if (!valid) throw new Error('revoked'); },
    review: async () => { valid = false; return 'private'; },
  });
  const response = adapter.complete(req);
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalled());
  port.onMessage.send({ type: 'review', action });
  await expect(response).rejects.toThrow('revoked');
  expect(port.postMessage).toHaveBeenCalledOnce();
});

it('rejects undeclared calls and closes on cancellation', async () => {
  for (const abort of [false, true]) {
    const { adapter, port } = fixture();
    const controller = new AbortController();
    const response = adapter.complete({ ...req, signal: controller.signal });
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalled());
    if (abort) controller.abort();
    else port.onMessage.send({ type: 'tool', call: { name: 'not_declared' } });
    await expect(response).rejects.toThrow(abort ? 'cancelled' : 'Unknown site tool');
    expect(port.disconnect).toHaveBeenCalledOnce();
  }
});

it('only accepts a single decision in the exact extension review window', async () => {
  const onConnect = channel<unknown>();
  const update = vi.fn();
  const api = {
    runtime: { id: 'ours', getURL: (file: string) => 'chrome-extension://ours/' + file, onConnect },
    windows: { create: async () => ({ id: 3, tabs: [{ id: 5 }] }), onRemoved: channel(), remove: vi.fn(async () => {}) },
    tabs: { update },
  };
  const review = reviewOnce(api as unknown as typeof chrome, origin, action, new AbortController().signal);
  await vi.waitFor(() => expect(update).toHaveBeenCalled());
  const url = update.mock.calls[0]![1].url;
  const port = { name: 'review', onMessage: channel(), onDisconnect: channel(), postMessage: vi.fn() };
  const sender = { url, id: 'ours', tab: { windowId: 3 }, frameId: 0 };
  for (const wrong of [{ url: origin }, { url: url + 'x' }, { id: 'other' }, { frameId: 1 }, { tab: { windowId: 4 } }]) {
    onConnect.send({ ...port, sender: { ...sender, ...wrong } });
  }
  expect(port.postMessage).not.toHaveBeenCalled();
  onConnect.send({ ...port, sender });
  expect(port.postMessage).toHaveBeenCalledWith({ origin, action, agent: 'Codex' });
  port.onMessage.send({ approved: true, result: 'once' });
  port.onMessage.send({ approved: true, result: 'twice' });
  await expect(review).resolves.toBe('once');
  expect(api.windows.remove).toHaveBeenCalledOnce();
});

it.each([codex, claude])('uses site consent for ordinary inference through $host', async provider => {
  const { adapter, port, access } = fixture({}, provider);
  for (let turn = 1; turn <= 2; turn++) {
    const response = adapter.complete(req);
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledTimes(turn));
    port.onMessage.send({ type: 'text', content: 'Hi' });
    port.onMessage.send({ type: 'done' });
    expect((await response).message.content).toBe('Hi');
  }
  expect(access.review).not.toHaveBeenCalled();
});

it.each(['shell', 'mcp-list', 'mcp'])('requires an additional site grant for %s', async kind => {
  const { adapter, port, access } = fixture({ personal: true });
  const response = adapter.complete(req);
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalled());
  port.onMessage.send({ type: 'review', action: { kind, detail: '{}' } });
  await expect(response).rejects.toThrow('disabled');
  expect(access.review).not.toHaveBeenCalled();
});

it('when native bindings are stale only the requested extension frame receives the host', async () => {
  const { connectAgent } = await import('./native-port.js');
  const onConnect = channel<unknown>();
  const base = 'chrome-extension://ours/';
  const sendMessage = vi.fn(async (_message: { url: string }) => true);
  const runtime = {
    id: 'ours', getURL: (path: string) => base + path, ContextType: { TAB: 'TAB' },
    getContexts: async () => [{ tabId: 4, frameId: 0, documentUrl: base + 'codex.html?agent=claude' }],
    sendMessage, onConnect,
  };
  const result = connectAgent(runtime as unknown as typeof chrome.runtime, claude.host);
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
  const { url } = sendMessage.mock.calls[0]![0];
  expect(url).toMatch(/^chrome-extension:\/\/ours\/native-context\.html#/);
  const sender = { id: 'ours', url, tab: { id: 4 } };
  const port = { name: 'native-context', postMessage: vi.fn(), sender };
  for (const wrong of [{ id: 'someone' }, { url: origin }, { url: url + 'x' }, { tab: { id: 7 } }]) {
    onConnect.send({ ...port, sender: { ...sender, ...wrong } });
  }
  expect(port.postMessage).not.toHaveBeenCalled();
  onConnect.send(port);
  expect(await result).toBe(port);
  expect(port.postMessage).toHaveBeenCalledWith({ host: claude.host });
});
