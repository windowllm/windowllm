/**
 * WindowLLM Extension - Inject Script
 *
 * This script runs in the MAIN world (page context) and provides window.llm.
 * It communicates with the content script via CustomEvents.
 *
 * This approach works across Chrome, Firefox, and Safari.
 */

import { runPageToolLoop } from '@windowllm/page-tools';
import type {
  AgentResult,
  AgentRunOptions,
  CompletionResult,
  Message,
  SessionInput,
  SessionOptions,
  ToolDefinition,
  ToolResult,
} from '@windowllm/types';

declare const __WINDOWLLM_EXTENSION_VERSION__: string;

// Message ID counter for request/response correlation
let messageId = 0;

// Pending requests waiting for responses
const pendingRequests = new Map<number, {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}>();

// Pending consent request
let pendingConsentResolve: ((granted: boolean) => void) | null = null;

/**
 * Show consent overlay and trigger native extension popup
 */
async function requestConsent(origin: string): Promise<boolean> {
  return new Promise((resolve) => {
    pendingConsentResolve = resolve;

    // Create overlay
    const overlay = document.createElement('div');
    overlay.id = 'windowllm-consent-overlay';
    overlay.style.cssText = `
      position: fixed; top: 0; left: 0; right: 0; bottom: 0;
      background: rgba(0,0,0,0.5); z-index: 2147483646;
      display: flex; align-items: center; justify-content: center;
    `;
    overlay.innerHTML = `
      <div style="background: white; padding: 24px; border-radius: 12px; max-width: 400px; text-align: center; font-family: system-ui, sans-serif;">
        <h2 style="margin: 0 0 8px 0; font-size: 18px; color: #111;">WindowLLM Permission</h2>
        <p id="windowllm-consent-msg" style="margin: 0; font-size: 14px; color: #666;">
          Please approve or deny the permission request in the extension popup.
        </p>
      </div>
    `;
    document.body.appendChild(overlay);

    // Request popup open via background script
    sendToContentScriptRaw('open_popup', { mode: 'consent', origin }).then((result: unknown) => {
      const res = result as { success?: boolean; popupOpened?: boolean };
      if (res?.success && !res?.popupOpened) {
        // Popup didn't open automatically - update message
        const msg = document.getElementById('windowllm-consent-msg');
        if (msg) {
          msg.textContent = 'Click the WindowLLM extension icon in the toolbar to approve or deny.';
        }
      }
    });
  });
}

/**
 * Handle consent response from popup
 */
function handleConsentResponse(granted: boolean) {
  // Remove overlay
  document.getElementById('windowllm-consent-overlay')?.remove();

  // Resolve pending promise
  if (pendingConsentResolve) {
    pendingConsentResolve(granted);
    pendingConsentResolve = null;
  }
}

// Pending vault unlock request
let pendingUnlockResolve: ((unlocked: boolean) => void) | null = null;

/**
 * Show vault unlock overlay and trigger native extension popup
 */
async function requestVaultUnlock(): Promise<boolean> {
  return new Promise((resolve) => {
    pendingUnlockResolve = resolve;

    // Create overlay
    const overlay = document.createElement('div');
    overlay.id = 'windowllm-unlock-overlay';
    overlay.style.cssText = `
      position: fixed; top: 0; left: 0; right: 0; bottom: 0;
      background: rgba(0,0,0,0.5); z-index: 2147483646;
      display: flex; align-items: center; justify-content: center;
    `;
    overlay.innerHTML = `
      <div style="background: white; padding: 24px; border-radius: 12px; max-width: 400px; text-align: center; font-family: system-ui, sans-serif;">
        <h2 style="margin: 0 0 8px 0; font-size: 18px; color: #111;">WindowLLM Vault Locked</h2>
        <p id="windowllm-unlock-msg" style="margin: 0; font-size: 14px; color: #666;">
          Please enter your passphrase in the extension popup to unlock the vault.
        </p>
      </div>
    `;
    document.body.appendChild(overlay);

    // Request popup open via background script
    sendToContentScriptRaw('open_popup', { mode: 'unlock' }).then((result: unknown) => {
      const res = result as { success?: boolean; popupOpened?: boolean };
      if (res?.success && !res?.popupOpened) {
        // Popup didn't open automatically - update message
        const msg = document.getElementById('windowllm-unlock-msg');
        if (msg) {
          msg.textContent = 'Click the WindowLLM extension icon in the toolbar to unlock.';
        }
      }
    });
  });
}

/**
 * Handle vault unlock response from popup
 */
function handleUnlockResponse(unlocked: boolean) {
  // Remove overlay
  document.getElementById('windowllm-unlock-overlay')?.remove();

  // Resolve pending promise
  if (pendingUnlockResolve) {
    pendingUnlockResolve(unlocked);
    pendingUnlockResolve = null;
  }
}

// Listen for popup results from content script (forwarded from background)
window.addEventListener('windowllm:popup_result', ((event: CustomEvent) => {
  const { mode, result } = JSON.parse(event.detail as string) as { mode: string; result: boolean };
  if (mode === 'consent') {
    handleConsentResponse(result === true);
  } else if (mode === 'unlock') {
    handleUnlockResponse(result === true);
  }
}) as EventListener);

/**
 * Send a message to the content script and wait for response
 * Handles vault unlock and consent flows if required
 */
/** Default request timeout. Streaming completions pass null and report failure through chunks. */
const REQUEST_TIMEOUT_MS = 30000;

async function sendToContentScript(
  type: string,
  payload: unknown,
  timeoutMs: number | null = REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  const result = await sendToContentScriptRaw(type, payload, timeoutMs);

  // Check if vault is locked
  if (result && typeof result === 'object' && 'vaultLocked' in result) {
    const unlocked = await requestVaultUnlock();

    if (!unlocked) {
      throw new Error('Vault is locked. Please unlock it to continue.');
    }

    // Retry the request after vault unlocked
    return sendToContentScriptRaw(type, payload, timeoutMs);
  }

  // Check if consent is required
  if (result && typeof result === 'object' && 'requiresConsent' in result) {
    const { origin } = result as { requiresConsent: boolean; origin: string };
    const granted = await requestConsent(origin);

    if (!granted) {
      throw new Error('Permission denied by user');
    }

    // Retry the request after consent granted
    return sendToContentScriptRaw(type, payload, timeoutMs);
  }

  return result;
}

/**
 * Raw send without consent handling
 */
function sendToContentScriptRaw(
  type: string,
  payload: unknown,
  timeoutMs: number | null = REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    pendingRequests.set(id, { resolve, reject });

    window.dispatchEvent(new CustomEvent('windowllm:request', {
      detail: JSON.stringify({ id, type, payload })
    }));

    if (timeoutMs !== null) {
      setTimeout(() => {
        if (pendingRequests.has(id)) {
          pendingRequests.delete(id);
          reject(new Error('Request timeout'));
        }
      }, timeoutMs);
    }
  });
}

// Listen for responses from content script
window.addEventListener('windowllm:response', ((event: CustomEvent) => {
  const { id, success, data, error } = JSON.parse(event.detail as string) as {
    id: number;
    success: boolean;
    data?: unknown;
    error?: string;
  };
  const pending = pendingRequests.get(id);
  if (pending) {
    pendingRequests.delete(id);
    if (success) {
      pending.resolve(data);
    } else {
      pending.reject(new Error(error || 'Unknown error'));
    }
  }
}) as EventListener);

/**
 * LLM Session implementation
 */
class ExtensionSession {
  readonly id: string;
  private _messages: Message[] = [];
  private _tools: ToolDefinition[] = [];
  private options?: SessionOptions;
  private _model: unknown = null;

  constructor(options?: SessionOptions) {
    this.id = crypto.randomUUID();
    this.options = options;
  }

  async initialize(): Promise<void> {
    const result = await sendToContentScript('session_init', {
      sessionId: this.id,
      options: this.options,
    }) as { model?: unknown; tools?: ToolDefinition[]; error?: string };

    if (result.error) {
      throw new Error(result.error);
    }
    this._model = result.model;
    this._tools = result.tools || [];
  }

  get model() {
    return this._model || {
      id: 'unknown',
      name: 'Unknown Model',
      provider: 'extension',
      capabilities: {
        chat: true,
        streaming: true,
        vision: false,
        tools: false,
        embeddings: false,
        jsonMode: false,
        systemPrompt: true,
      },
      limits: {
        contextWindow: 4096,
        maxOutputTokens: 4096,
      },
    };
  }

  get messages() {
    return this._messages;
  }

  get tools() {
    return this._tools;
  }

  get capabilities() {
    return (this.model as { capabilities: unknown }).capabilities;
  }

  async complete(input: SessionInput): Promise<CompletionResult> {
    return this.completeTurn(input, false);
  }

  private async completeTurn(input: SessionInput, pageRun: boolean): Promise<CompletionResult> {
    const result = await this.requestTurn(this.buildMessages(input), pageRun);

    this.appendInput(input);
    this._messages.push(result.message);
    return result;
  }

  private async continuePageTurn(): Promise<CompletionResult> {
    const result = await this.requestTurn([...this._messages], true);
    this._messages.push(result.message);
    return result;
  }

  private async requestTurn(messages: Message[], pageRun: boolean): Promise<CompletionResult> {
    const result = await sendToContentScript('completion', {
      sessionId: this.id,
      messages,
      stream: false,
      pageRun,
      options: this.options,
    }, /^(codex|claude)\//.test((this.model as { id?: string }).id ?? '') ? 250_000 : REQUEST_TIMEOUT_MS) as CompletionResult & { error?: string };

    if (result.error) {
      throw new Error(result.error);
    }

    if (!result.message) throw new Error('Completion returned an invalid response.');
    return result;
  }

  async run(
    input: SessionInput,
    options?: AgentRunOptions,
  ): Promise<AgentResult> {
    if (!this.options?.page) {
      throw new Error('session.run() requires page access in requestSession().');
    }

    let firstTurn = true;
    return runPageToolLoop({
      maxSteps: options?.maxSteps,
      signal: options?.signal,
      complete: async _toolMessages => {
        if (firstTurn) {
          firstTurn = false;
          return this.completeTurn(input, true);
        }
        return this.continuePageTurn();
      },
      execute: async call => sendToContentScript('page_tool_execute', {
        sessionId: this.id,
        call,
      }) as Promise<ToolResult>,
      recordToolMessages: messages => this._messages.push(...messages),
    });
  }

  async *stream(input: SessionInput): AsyncIterable<unknown> {
    const messages = this.buildMessages(input);

    // Set up streaming listener
    const chunks: unknown[] = [];
    let resolveNext: (() => void) | null = null;

    const streamHandler = ((event: CustomEvent) => {
      const detail = JSON.parse(event.detail as string) as { sessionId: string; chunk: { type: string } };
      if (detail.sessionId === this.id) {
        chunks.push(detail.chunk);
        if (resolveNext) {
          resolveNext();
          resolveNext = null;
        }
      }
    }) as EventListener;

    window.addEventListener('windowllm:stream', streamHandler);

    // The completion request settles when the background stream ends. A
    // failure before or during streaming must end iteration, not leave it
    // waiting for a done chunk that will never arrive.
    let failure: Error | null = null;
    const fail = (error: unknown) => {
      failure ??= error instanceof Error ? error : new Error(String(error));
      if (resolveNext) {
        resolveNext();
        resolveNext = null;
      }
    };

    try {
      // Start the stream
      sendToContentScript('completion', {
        sessionId: this.id,
        messages,
        stream: true,
        options: this.options,
      }, null).then(result => {
        const error = result && typeof result === 'object' ? (result as { error?: unknown }).error : undefined;
        if (error) fail(new Error(String(error)));
      }, fail);

      // Yield chunks as they arrive
      let accumulated = '';
      while (true) {
        if (chunks.length > 0) {
          const chunk = chunks.shift() as {
            type: string;
            text?: string;
            accumulated?: string;
            result?: unknown;
            error?: { message?: string };
          };
          if (chunk.type === 'error') {
            throw new Error(chunk.error?.message || 'Stream failed');
          } else if (chunk.type === 'text') {
            accumulated = chunk.accumulated || (accumulated + (chunk.text || ''));
            yield { type: 'text', text: chunk.text, accumulated };
          } else if (chunk.type === 'done') {
            // Commit before yielding so a consumer can stop on done without losing tool calls.
            this.appendInput(input);
            const finalMessage = (chunk.result as CompletionResult | undefined)?.message;
            this._messages.push(finalMessage ?? { role: 'assistant', content: accumulated });
            yield { type: 'done', result: chunk.result };
            break;
          }
        } else if (failure) {
          throw failure;
        } else {
          await new Promise<void>(resolve => { resolveNext = resolve; });
        }
      }

    } finally {
      window.removeEventListener('windowllm:stream', streamHandler);
    }
  }

  async clone(): Promise<ExtensionSession> {
    const cloned = new ExtensionSession(this.options);
    await cloned.initialize();
    cloned._messages = [...this._messages];
    return cloned;
  }

  reset(): void {
    this._messages = [];
    void sendToContentScriptRaw('session_reset', { sessionId: this.id });
  }

  destroy(): void {
    sendToContentScript('session_destroy', { sessionId: this.id });
  }

  private buildMessages(input: SessionInput): Message[] {
    const messages = [...this._messages];
    if (typeof input === 'string') {
      messages.push({ role: 'user', content: input });
    } else if (Array.isArray(input)) {
      messages.push(...input);
    } else {
      messages.push(input);
    }
    return messages;
  }

  private appendInput(input: SessionInput): void {
    if (typeof input === 'string') {
      this._messages.push({ role: 'user', content: input });
    } else if (Array.isArray(input)) {
      this._messages.push(...input);
    } else {
      this._messages.push(input);
    }
  }
}

/**
 * Embedding Session implementation
 */
class ExtensionEmbeddingSession {
  readonly id: string;
  readonly dimensions: number;

  constructor(options?: { dimensions?: number }) {
    this.id = crypto.randomUUID();
    this.dimensions = options?.dimensions || 1536;
  }

  async embed(text: string): Promise<unknown> {
    return sendToContentScript('embedding', {
      sessionId: this.id,
      texts: [text],
    }).then((result: unknown) => ((result as { embeddings: unknown[] }).embeddings[0]));
  }

  async embedBatch(texts: string[]): Promise<unknown[]> {
    return sendToContentScript('embedding', {
      sessionId: this.id,
      texts,
    }).then((result: unknown) => (result as { embeddings: unknown[] }).embeddings);
  }

  destroy(): void {
    // No-op for now
  }
}

type ExtensionPermissionState = 'granted' | 'prompt';

class ExtensionPermissionStatus extends EventTarget {
  readonly state: ExtensionPermissionState;
  onchange: ((this: ExtensionPermissionStatus, event: Event) => void) | null = null;

  constructor(state: ExtensionPermissionState) {
    super();
    this.state = state;
  }
}

/**
 * WindowLLM API implementation
 */
const windowLLM = {
  version: __WINDOWLLM_EXTENSION_VERSION__,
  available: true,
  provider: 'extension' as const,

  permissions: {
    async query(descriptor: { name: string }) {
      const granted = await sendToContentScript('permission_query', descriptor);
      return new ExtensionPermissionStatus(granted === true ? 'granted' : 'prompt');
    },
    async request(descriptor: { name: string }) {
      const result = await sendToContentScript('permission_request', descriptor) as {
        granted?: boolean;
        error?: string;
      };
      if (result.error) throw new Error(result.error);
      return new ExtensionPermissionStatus(result.granted ? 'granted' : 'prompt');
    },
    async revoke(descriptor: { name: string }) {
      const result = await sendToContentScript('permission_revoke', descriptor) as {
        error?: string;
      };
      if (result.error) throw new Error(result.error);
      return new ExtensionPermissionStatus('prompt');
    },
  },

  /**
   * Wait for the extension to be ready with configured providers
   */
  async waitForReady(): Promise<void> {
    // Check if we have any models available (which means providers are configured)
    const models = await this.models.list();
    if (!models || models.length === 0) {
      throw new Error('No models available. Please configure a provider in the WindowLLM extension.');
    }
  },

  capabilities: {
    has(name: string) {
      return ['chat', 'streaming', 'tools', 'vision', 'embeddings', 'jsonMode', 'systemPrompt', 'multiTurn'].includes(name);
    },
    chat: true,
    streaming: true,
    vision: true,
    tools: true,
    embeddings: true,
    jsonMode: true,
    systemPrompt: true,
  },

  models: {
    async list() {
      const result = await sendToContentScript('models_list', {}) as { models?: unknown[]; error?: string };
      if (result.error) {
        console.error('WindowLLM: Failed to list models:', result.error);
        return [];
      }
      return result.models || [];
    },
    async get(id: string) {
      const result = await sendToContentScript('models_get', { id }) as { model?: unknown; error?: string };
      if (result.error) {
        console.error('WindowLLM: Failed to get model:', result.error);
        return null;
      }
      return result.model;
    },
    async match(requirements: unknown) {
      const result = await sendToContentScript('models_match', { requirements }) as { models?: unknown[]; error?: string };
      if (result.error) {
        console.error('WindowLLM: Failed to match models:', result.error);
        return [];
      }
      return result.models || [];
    },
  },

  async requestSession(options?: SessionOptions) {
    const session = new ExtensionSession(options);
    await session.initialize();
    return session;
  },

  async requestEmbedding(options?: { dimensions?: number }) {
    return new ExtensionEmbeddingSession(options);
  },
};

// Install on window
Object.defineProperty(window, 'llm', {
  value: windowLLM,
  writable: false,
  enumerable: true,
  configurable: false,
});

console.log('WindowLLM: Extension loaded (inject script)');
