/**
 * Security tests for the background message listener.
 *
 * The critical property under test: privileged vault operations
 * (grant_permission, get_config, lock_vault, ...) must be reachable ONLY from
 * the extension's own pages, never from a content script forwarding a message
 * on behalf of an arbitrary web page.
 */
import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';

const EXTENSION_ID = 'testextensionid';
const EXTENSION_BASE = `chrome-extension://${EXTENSION_ID}/`;

const PERMISSIONS_KEY = 'windowllm:permissions';
const PENDING_POPUP_KEY = 'windowllm:pending_popup';

type Listener = (
  message: any,
  sender: any,
  sendResponse: (response: unknown) => void
) => boolean | void;

let messageListener: Listener;
// Backing store for chrome.storage.local
let store: Record<string, unknown>;

/** Invoke the captured listener and resolve with the async response. */
function send(message: unknown, sender: unknown): Promise<any> {
  return new Promise((resolve) => {
    messageListener(message, sender, resolve);
  });
}

const pageSender = (origin: string) => ({
  url: `${origin}/page.html`,
  tab: { id: 7 },
  frameId: 0,
});

const extensionSender = () => ({
  url: `${EXTENSION_BASE}popup.html`,
  // popup has no tab
});

beforeAll(async () => {
  store = {};
  const chromeMock = {
    runtime: {
      onMessage: { addListener: (fn: Listener) => { messageListener = fn; } },
      onInstalled: { addListener: vi.fn() },
      getURL: (path: string) => `${EXTENSION_BASE}${path}`,
      openOptionsPage: vi.fn(),
    },
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) if (k in store) out[k] = store[k];
          return out;
        },
        set: async (obj: Record<string, unknown>) => { Object.assign(store, obj); },
        remove: async (key: string) => { delete store[key]; },
      },
      onChanged: { addListener: vi.fn() },
    },
    tabs: { sendMessage: vi.fn() },
    action: { openPopup: vi.fn().mockResolvedValue(undefined) },
  };
  (globalThis as any).chrome = chromeMock;

  await import('./background.js');
  expect(messageListener).toBeTypeOf('function');
});

beforeEach(() => {
  // Reset persisted state between tests.
  for (const k of Object.keys(store)) delete store[k];
});

function storedPermissions(): Array<{ origin: string }> {
  const raw = store[PERMISSIONS_KEY];
  return raw ? JSON.parse(raw as string) : [];
}

describe('privileged messages from a web page are rejected', () => {
  for (const type of ['grant_permission', 'get_config', 'revoke_permission', 'get_permissions', 'lock_vault', 'popup_result', 'get_pending_popup']) {
    it(`rejects ${type} from a page sender`, async () => {
      const res = await send(
        { type, payload: { origin: 'https://evil.com' } },
        pageSender('https://evil.com')
      );
      expect(res).toEqual({ error: 'Unauthorized' });
    });
  }

  it('a page cannot grant itself permission', async () => {
    await send(
      { type: 'grant_permission', payload: { origin: 'https://evil.com' } },
      pageSender('https://evil.com')
    );
    expect(storedPermissions()).toHaveLength(0);
  });

  it('a page cannot read the provider config', async () => {
    store['windowllm:providers'] = JSON.stringify([{ id: '1', apiKey: 'secret' }]);
    const res = await send({ type: 'get_config' }, pageSender('https://evil.com'));
    expect(res).toEqual({ error: 'Unauthorized' });
  });
});

describe('the legitimate popup flow works', () => {
  it('grants to the pending consent origin, ignoring a spoofed payload origin', async () => {
    // Background stored a pending consent for good.com (from a real page request).
    store[PENDING_POPUP_KEY] = JSON.stringify({ type: 'consent', origin: 'https://good.com', tabId: 7, timestamp: Date.now() });

    // The popup approves. Even if the payload names a different origin, the
    // grant must bind to the pending request's origin.
    const res = await send(
      { type: 'grant_permission', payload: { origin: 'https://evil.com' } },
      extensionSender()
    );
    expect(res).toEqual({ success: true });

    const perms = storedPermissions();
    expect(perms.map((p) => p.origin)).toEqual(['https://good.com']);
  });

  it('exposes the pending popup to the extension page', async () => {
    store[PENDING_POPUP_KEY] = JSON.stringify({ type: 'consent', origin: 'https://good.com', tabId: 7, timestamp: Date.now() });
    const res = await send({ type: 'get_pending_popup' }, extensionSender());
    expect(res.pending?.origin).toBe('https://good.com');
  });
});

describe('protected messages are gated by the sender origin', () => {
  it('session_init from an unpermitted page requires consent for the sender origin', async () => {
    const res = await send(
      { type: 'session_init', payload: { sessionId: 'abc', origin: 'https://good.com' } },
      pageSender('https://real-site.com')
    );
    // Consent is required, and the origin is the browser-verified sender origin,
    // NOT the value smuggled into the payload.
    expect(res).toEqual({ requiresConsent: true, origin: 'https://real-site.com' });
  });

  it('check_permission reports the sender origin only, ignoring payload', async () => {
    store[PERMISSIONS_KEY] = JSON.stringify([{ origin: 'https://real-site.com', capabilities: [], grantedAt: 1 }]);
    const res = await send(
      { type: 'check_permission', payload: { origin: 'https://good.com' } },
      pageSender('https://real-site.com')
    );
    expect(res).toEqual({ hasPermission: true });
  });
});

describe('streaming completions', () => {
  it('sends an error chunk to the requesting frame when the provider stream fails', async () => {
    const origin = 'https://real-site.com';
    store['windowllm:providers'] = JSON.stringify([{
      id: 'local',
      type: 'ollama',
      name: 'Local',
      enabled: true,
      baseUrl: 'http://127.0.0.1:11434',
      createdAt: 1,
      updatedAt: 1,
    }]);
    store[PERMISSIONS_KEY] = JSON.stringify([{ origin, capabilities: [], grantedAt: 1 }]);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'stub', model: 'stub', size: 1, details: {} }] }));
      }
      return new Response('provider exploded', { status: 500, statusText: 'Internal Server Error' });
    }));
    // Reload adapters from the providers written above.
    const changed = (globalThis as any).chrome.storage.onChanged.addListener.mock.calls[0][0];
    changed({ 'windowllm:providers': { newValue: store['windowllm:providers'] } }, 'local');
    const sendMessage = (globalThis as any).chrome.tabs.sendMessage as ReturnType<typeof vi.fn>;
    sendMessage.mockClear();

    try {
      const init = await send(
        { type: 'session_init', payload: { sessionId: 'stream-fail' } },
        pageSender(origin),
      );
      expect(init.model?.id).toBe('ollama/stub');

      const response = await send(
        {
          type: 'completion',
          payload: { sessionId: 'stream-fail', messages: [{ role: 'user', content: 'hi' }], stream: true },
        },
        pageSender(origin),
      );

      expect(response.error).toBeTruthy();
      const errorChunks = sendMessage.mock.calls.filter(([, message]) => message.chunk?.type === 'error');
      expect(errorChunks).toHaveLength(1);
      expect(errorChunks[0]![0]).toBe(7);
      expect(errorChunks[0]![1]).toMatchObject({
        type: 'stream_chunk',
        sessionId: 'stream-fail',
        chunk: { type: 'error', error: { code: 'stream_error', message: response.error } },
      });
      expect(errorChunks[0]![2]).toEqual({ frameId: 0 });
      expect(sendMessage.mock.calls.some(([, message]) => message.chunk?.type === 'done')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('provider credential storage', () => {
  it('ignores a raw key instead of passing it to a cloud adapter', async () => {
    const origin = 'https://test.localhost';
    store[PERMISSIONS_KEY] = JSON.stringify([{ origin, capabilities: ['chat'], grantedAt: 1 }]);
    store['windowllm:providers'] = JSON.stringify([{
      id: 'cloud', type: 'openai', name: 'Cloud', enabled: true, apiKey: 'fixture',
    }]);
    const changed = (globalThis as any).chrome.storage.onChanged.addListener.mock.calls[0][0];
    changed({ 'windowllm:providers': { newValue: store['windowllm:providers'] } }, 'local');
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      expect(await send({ type: 'models_list' }, pageSender(origin))).toEqual({ models: [] });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('native agent onboarding', () => {
  it('rejects checks from websites before contacting a host', async () => {
    const reply = await send({ type: 'native_check', agent: 'codex' }, pageSender('https://sheet.test'));
    expect(reply).toEqual({ error: 'Unauthorized' });
  });

  it('checks only a known host after the optional grant', async () => {
    const contains = vi.fn().mockResolvedValue(false);
    const sendNativeMessage = vi.fn().mockResolvedValue({ signedIn: true });
    Object.assign(chrome, { permissions: { contains } });
    Object.assign(chrome.runtime, { sendNativeMessage });
    const check = (agent: string) => send({ type: 'native_check', agent }, extensionSender());
    expect(await check('codex')).toHaveProperty('error');
    contains.mockResolvedValue(true);
    expect(await check('unknown')).toHaveProperty('error');
    expect(sendNativeMessage).not.toHaveBeenCalled();
    expect(await check('claude')).toEqual({ signedIn: true });
    expect(sendNativeMessage).toHaveBeenCalledWith('org.windowllm.claude', { check: true });
  });
});
