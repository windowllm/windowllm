/**
 * WindowLLM Extension - Background Service Worker
 *
 * Handles:
 * - Provider configuration storage
 * - API key management
 * - Communication with content scripts
 * - Making LLM API calls
 * - Vault lock/unlock status
 */

import { nativeProviders, nativeAdapter, type NativeProvider } from './native.js';
import { connectAgent } from './native-port.js';
import { reviewOnce } from './native-consent.js';
import { VaultSession } from '@windowllm/protocol/vault-session';
import { createAnthropicAdapter, createOpenAIAdapter, createOpenRouterAdapter, createOllamaAdapter, createGeminiAdapter } from '@windowllm/adapters';
import type { ProviderAdapter, NormalizedRequest } from '@windowllm/adapters';
import {
  getPageToolDefinitions,
  isPageToolName,
} from '@windowllm/page-tools';
import type {
  LLMModel,
  Message,
  PageAccessOptions,
  SessionSettings,
  ToolCall,
  ToolDefinition,
} from '@windowllm/types';

declare const __WINDOWLLM_EXTENSION_E2E__: boolean;
declare const __WINDOWLLM_EXTENSION_E2E_URL__: string;
declare const browser: typeof chrome;

const extensionBrowser = typeof browser !== 'undefined' ? browser : chrome;

const STORAGE_PREFIX = 'windowllm:';
const PROVIDERS_KEY = `${STORAGE_PREFIX}providers`;
const PERMISSIONS_KEY = `${STORAGE_PREFIX}permissions`;
const SETTINGS_KEY = `${STORAGE_PREFIX}settings`;
const CRYPTO_SALT_KEY = `${STORAGE_PREFIX}crypto_salt`;
const CRYPTO_CHECK_KEY = `${STORAGE_PREFIX}crypto_check`;
const PENDING_POPUP_KEY = `${STORAGE_PREFIX}pending_popup`;

/**
 * Seed an isolated extension profile for the cross-browser E2E harness.
 * The flag is replaced at build time and is false in every production build.
 */
async function seedExtensionE2EProfile(): Promise<void> {
  if (typeof __WINDOWLLM_EXTENSION_E2E__ === 'undefined' || !__WINDOWLLM_EXTENSION_E2E__) return;

  const now = Date.now();
  await extensionBrowser.storage.local.set({
    [PROVIDERS_KEY]: JSON.stringify([{
      id: 'extension-e2e-ollama',
      type: 'ollama',
      name: 'Extension E2E Provider',
      enabled: true,
      baseUrl: __WINDOWLLM_EXTENSION_E2E_URL__,
      defaultModel: 'extension-e2e',
      createdAt: now,
      updatedAt: now,
    }]),
    [PERMISSIONS_KEY]: JSON.stringify([{
      origin: __WINDOWLLM_EXTENSION_E2E_URL__,
      capabilities: ['chat', 'streaming'],
      grantedAt: now,
    }]),
    [SETTINGS_KEY]: JSON.stringify({
      requireApproval: true,
      autoApproveOrigins: [],
    }),
  });
}

const extensionE2EProfileReady = seedExtensionE2EProfile();

/**
 * Pending popup request stored in chrome.storage.local
 */
interface PendingPopupRequest {
  type: 'consent' | 'unlock';
  origin?: string;        // For consent requests
  tabId: number;          // Tab to send response back to
  timestamp: number;      // For timeout/cleanup
}

/**
 * Site permission record
 */
interface SitePermission {
  origin: string;
  capabilities: string[];
  grantedAt: number;
}

/**
 * Get all stored permissions
 */
async function getPermissions(): Promise<SitePermission[]> {
  const result = await extensionBrowser.storage.local.get(PERMISSIONS_KEY) as Record<string, string | undefined>;
  const data = result[PERMISSIONS_KEY];
  if (!data) return [];
  try {
    return JSON.parse(data) as SitePermission[];
  } catch {
    return [];
  }
}

/**
 * Get permission for a specific origin
 */
async function getPermission(origin: string): Promise<SitePermission | null> {
  const permissions = await getPermissions();
  return permissions.find(p => p.origin === origin) || null;
}

/**
 * Check if an origin has permission
 */
async function hasPermission(origin: string): Promise<boolean> {
  const permission = await getPermission(origin);
  return permission !== null;
}

/**
 * Grant permission to an origin
 */
async function grantPermission(origin: string): Promise<void> {
  const permissions = await getPermissions();
  const existing = permissions.findIndex(p => p.origin === origin);

  const newPermission: SitePermission = {
    origin,
    capabilities: ['chat', 'streaming'],
    grantedAt: Date.now(),
  };

  if (existing >= 0) {
    permissions[existing] = newPermission;
  } else {
    permissions.push(newPermission);
  }

  await extensionBrowser.storage.local.set({ [PERMISSIONS_KEY]: JSON.stringify(permissions) });
}

/**
 * Revoke permission from an origin
 */
async function revokePermission(origin: string): Promise<void> {
  const permissions = await getPermissions();
  const filtered = permissions.filter(p => p.origin !== origin);
  await extensionBrowser.storage.local.set({ [PERMISSIONS_KEY]: JSON.stringify(filtered) });
}

/**
 * Check if require approval is enabled (default: true)
 */
async function getRequireApproval(): Promise<boolean> {
  const result = await extensionBrowser.storage.local.get(SETTINGS_KEY) as Record<string, string | undefined>;
  const data = result[SETTINGS_KEY];
  if (!data) return true;
  try {
    const settings = JSON.parse(data);
    return settings.requireApproval !== false;
  } catch {
    return true;
  }
}

/**
 * Check if secure encryption is set up (passphrase was created)
 */
async function isSecureEncryptionSetUp(): Promise<boolean> {
  const result = await extensionBrowser.storage.local.get([CRYPTO_SALT_KEY, CRYPTO_CHECK_KEY]);
  return result[CRYPTO_SALT_KEY] != null && result[CRYPTO_CHECK_KEY] != null;
}

const vaultSession = new VaultSession();
vaultSession.subscribe(() => {
  adapters.clear();
  cachedModels = null;
  cancelNative();
  sessions.clear();
});

async function isVaultLocked(renew = false): Promise<boolean> {
  return await isSecureEncryptionSetUp() && !(await vaultSession.read(renew));
}

/** Decrypt an AES-256-GCM key blob produced by VaultEncryption in crypto.ts. */
async function decryptApiKeyAES(encryptedJson: string, key: CryptoKey): Promise<string | null> {
  try {
    const data = JSON.parse(encryptedJson) as { version: number; iv: string; ciphertext: string };
    if (data.version !== 1) return null;
    const iv = Uint8Array.from(atob(data.iv), c => c.charCodeAt(0));
    const ciphertext = Uint8Array.from(atob(data.ciphertext), c => c.charCodeAt(0));
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
}

interface StoredProviderConfig {
  id: string;
  type: 'openai' | 'anthropic' | 'ollama' | 'openrouter' | 'gemini' | 'custom';
  name: string;
  enabled: boolean;
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
}

interface Session {
  id: string;
  origin: string;
  model: LLMModel;
  adapter: ProviderAdapter;
  native?: AbortController;
  systemPrompt?: string;
  tools: ToolDefinition[];
  page?: PageAccessOptions;
  settings?: SessionSettings;
}

// Active sessions
const sessions = new Map<string, Session>();

function cancelNative() {
  for (const [id, session] of sessions) {
    if (session.native) {
      session.native.abort();
      sessions.delete(id);
    }
  }
}

// Native access is an additional local grant. Never import it from a provider bundle.
async function nativeGrant(origin: string, provider: NativeProvider) {
  if ((!extensionBrowser.runtime.connectNative && !extensionBrowser.runtime.getContexts) || !/^https?:\/\//.test(origin)) return;
  const key = STORAGE_PREFIX + provider.model.provider;
  // Old Claude grants only permitted requests after individual review.
  const sitesKey = key + (provider.model.provider === 'claude' ? 'SitesV2' : 'Sites');
  const stored = await extensionBrowser.storage.local.get([sitesKey, key + 'Enabled']);
  if (stored[key + 'Enabled'] !== true) return;
  const mode = (stored[sitesKey] as Record<string, unknown> | undefined)?.[origin];
  if (typeof mode !== 'string' || !/^(chat|personal(\+shell)?(\+mcp)?)$/.test(mode)) return;
  if (!await extensionBrowser.permissions.contains({ permissions: ['nativeMessaging'] })) return;
  if (await getRequireApproval() && !await hasPermission(origin)) return;
  return mode;
}

async function modelsFor(origin: string) {
  const models = [...await getModels()];
  for (const provider of nativeProviders) {
    if (await nativeGrant(origin, provider)) models.push(provider.model);
  }
  return models;
}

function nativeFor(modelId: string) {
  return nativeProviders.find(provider => provider.model.id === modelId);
}

async function bindNative(origin: string, controller: AbortController, provider: NativeProvider): Promise<ProviderAdapter> {
  const grant = await nativeGrant(origin, provider);
  if (!grant) throw new Error('Enable the native agent for this site in extension settings.');
  const verify = async () => {
    if (await isVaultLocked() || await nativeGrant(origin, provider) !== grant || controller.signal.aborted) {
      throw new Error('Native agent access expired.');
    }
  };
  return nativeAdapter(extensionBrowser.runtime, provider, {
    origin, verify, personal: grant !== 'chat',
    capabilities: (['shell', 'mcp'] as const).filter(cap => grant.split('+').includes(cap)),
    review: (action, signal) => reviewOnce(extensionBrowser, origin, action, signal, provider.model.name),
  });
}

// Cached adapters
let adapters: Map<string, ProviderAdapter> = new Map();
let cachedModels: LLMModel[] | null = null;

const SESSION_STORE_PREFIX = 'session:';

/** Serializable session metadata; the adapter is rebuilt from modelId on restore. */
interface StoredSession {
  id: string;
  origin: string;
  modelId: string;
  systemPrompt?: string;
  tools: ToolDefinition[];
  page?: PageAccessOptions;
  settings?: SessionSettings;
}

/**
 * Persist session metadata to chrome.storage.session so an MV3 service worker
 * that suspends between requests can rebuild the session instead of failing
 * with "Session not found". (chrome.storage.session is MV3-only; guard it.)
 */
async function persistSession(session: Session): Promise<void> {
  if (!extensionBrowser.storage.session) return;
  const stored: StoredSession = {
    id: session.id,
    origin: session.origin,
    modelId: session.model.id,
    systemPrompt: session.systemPrompt,
    tools: session.tools,
    page: session.page,
    settings: session.settings,
  };
  await extensionBrowser.storage.session.set({ [SESSION_STORE_PREFIX + session.id]: stored });
}

/** Rebuild an in-memory session (with a live adapter) from persisted metadata. */
async function restoreSession(sessionId: string, origin: string): Promise<Session | null> {
  if (!extensionBrowser.storage.session) return null;
  const key = SESSION_STORE_PREFIX + sessionId;
  const stored = (await extensionBrowser.storage.session.get(key))[key] as StoredSession | undefined;
  if (!stored || stored.origin !== origin) return null;

  const models = await modelsFor(origin);
  const model = models.find(m => m.id === stored.modelId);
  if (!model) return null;
  const provider = nativeFor(model.id);
  const native = provider ? new AbortController() : undefined;
  const adapter = native && provider ? await bindNative(origin, native, provider) : getAdapterForModel(model.id);
  if (!adapter) return null;

  const session: Session = {
    id: stored.id,
    origin: stored.origin,
    model,
    adapter,
    native,
    systemPrompt: stored.systemPrompt,
    tools: stored.tools || [],
    page: stored.page,
    settings: stored.settings,
  };
  sessions.set(sessionId, session);
  return session;
}

/**
 * Load providers from storage and decrypt API keys
 */
async function loadProviders(): Promise<StoredProviderConfig[]> {
  const result = await extensionBrowser.storage.local.get(PROVIDERS_KEY) as Record<string, string | undefined>;
  const providersJson = result[PROVIDERS_KEY];
  if (!providersJson) {
    return [];
  }

  try {
    const providers = JSON.parse(providersJson) as StoredProviderConfig[];
    const masterKey = providers.some(p => p.apiKey) ? await vaultSession.read() : null;
    return await Promise.all(providers.map(async p => ({
      ...p,
      apiKey: p.apiKey && masterKey
        ? (await decryptApiKeyAES(p.apiKey, masterKey)) ?? undefined
        : undefined,
    })));
  } catch (error) {
    console.error('[WindowLLM] Failed to parse providers:', error);
    return [];
  }
}

/**
 * Initialize adapters from stored providers
 */
async function initializeAdapters(): Promise<void> {
  adapters.clear();
  cachedModels = null;

  const providers = await loadProviders();
  const enabledProviders = providers.filter(p => p.enabled);

  for (const provider of enabledProviders) {
    try {
      let adapter: ProviderAdapter | null = null;

      switch (provider.type) {
        case 'anthropic':
          if (provider.apiKey) {
            adapter = createAnthropicAdapter({ apiKey: provider.apiKey, baseUrl: provider.baseUrl });
          }
          break;
        case 'openai':
          if (provider.apiKey) {
            adapter = createOpenAIAdapter({ apiKey: provider.apiKey, baseUrl: provider.baseUrl });
          }
          break;
        case 'openrouter':
          if (provider.apiKey) {
            adapter = createOpenRouterAdapter({ apiKey: provider.apiKey });
          }
          break;
        case 'gemini':
          if (provider.apiKey) {
            adapter = createGeminiAdapter({ apiKey: provider.apiKey, baseUrl: provider.baseUrl });
          }
          break;
        case 'ollama':
          adapter = createOllamaAdapter({ baseUrl: provider.baseUrl || 'http://localhost:11434' });
          break;
      }

      if (adapter) {
        adapters.set(provider.type, adapter);
      }
    } catch (error) {
      console.warn(`[WindowLLM] Failed to initialize ${provider.type}:`, error);
    }
  }
}

/**
 * Get all available models from all adapters
 */
async function getModels(): Promise<LLMModel[]> {
  if (cachedModels) return cachedModels;

  await initializeAdapters();

  const allModels: LLMModel[] = [];

  for (const [type, adapter] of adapters) {
    try {
      const models = await adapter.listModels();
      // Prefix model IDs with provider type for routing
      const prefixedModels = models.map(m => ({
        ...m,
        id: m.id.startsWith(`${type}/`) ? m.id : `${type}/${m.id}`,
      }));
      allModels.push(...prefixedModels);
    } catch (error) {
      console.warn(`[WindowLLM] Failed to list models for ${type}:`, error);
    }
  }

  cachedModels = allModels;
  return allModels;
}

/**
 * Get adapter for a model ID
 */
function getAdapterForModel(modelId: string): ProviderAdapter | null {
  const firstSlash = modelId.indexOf('/');
  if (firstSlash > 0) {
    const prefix = modelId.substring(0, firstSlash);
    const adapter = adapters.get(prefix);
    if (adapter) return adapter;
  }

  // Fallback to first adapter
  const firstAdapter = adapters.values().next().value;
  return firstAdapter || null;
}

/**
 * Handle session initialization
 */
async function handleSessionInit(
  payload: {
    sessionId: string;
    options?: {
      model?: string;
      systemPrompt?: string;
      tools?: ToolDefinition[];
      page?: PageAccessOptions;
      settings?: SessionSettings;
    };
  },
  origin: string
): Promise<{ model: LLMModel; tools: ToolDefinition[] }> {
  const models = await modelsFor(origin);

  if (models.length === 0) {
    throw new Error('No models available. Please configure a provider in the extension settings.');
  }

  // models is non-empty here (guarded above), so models[0] is defined.
  let model: LLMModel = models[0]!;

  if (payload.options?.model) {
    const found = models.find(m => m.id === payload.options!.model);
    if (!found && (/^(codex|claude)\//.test(payload.options.model) || nativeFor(model.id))) {
      throw new Error('Requested model unavailable for this site.');
    }
    if (found) {
      model = found;
    }
  }

  if (payload.options?.page && !model.capabilities.tools) {
    throw new Error(`Model ${model.id} does not support tools required for page access.`);
  }

  const siteTools = payload.options?.tools || [];
  if (payload.options?.page && siteTools.length > 0) {
    throw new Error('Site-defined tools and page access cannot be combined in the same session.');
  }
  if (nativeFor(model.id) && siteTools.some(tool => /^personal_/i.test(tool.name))) {
    throw new Error('The personal_ prefix is reserved for local actions.');
  }
  const reservedTool = siteTools.find(tool => isPageToolName(tool.name));
  if (reservedTool) {
    throw new Error(`Tool name ${reservedTool.name} is reserved for WindowLLM page tools.`);
  }
  const pageTools = payload.options?.page ? getPageToolDefinitions(payload.options.page) : [];

  const provider = nativeFor(model.id);
  const native = provider ? new AbortController() : undefined;
  const adapter = native && provider ? await bindNative(origin, native, provider) : getAdapterForModel(model.id);
  if (!adapter) {
    throw new Error(`No adapter available for model ${model.id}`);
  }

  const session: Session = {
    id: payload.sessionId,
    origin,
    model,
    adapter,
    native,
    systemPrompt: payload.options?.systemPrompt,
    tools: siteTools,
    page: payload.options?.page,
    settings: payload.options?.settings,
  };

  if (sessions.has(payload.sessionId)) throw new Error('Session already exists.');
  sessions.set(payload.sessionId, session);
  await persistSession(session);

  return { model, tools: [...siteTools, ...pageTools] };
}

/** Parse streamed tool-call arguments, rejecting anything but a JSON object. */
function parseToolArguments(toolCall: { name?: string; arguments?: string }): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(toolCall.arguments || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Reported below with the tool name.
  }
  throw new Error(`Provider returned malformed arguments for tool call ${toolCall.name || 'unknown'}.`);
}

/**
 * Handle completion request
 */
async function handleCompletion(
  payload: {
    sessionId: string;
    messages: Message[];
    stream?: boolean;
    pageRun?: boolean;
    options?: { model?: string };
  },
  sender: chrome.runtime.MessageSender,
  origin: string
): Promise<unknown> {
  // Fall back to persisted metadata if the service worker was suspended and
  // dropped the in-memory session (restoreSession also verifies the origin).
  const session = sessions.get(payload.sessionId) ?? await restoreSession(payload.sessionId, origin);
  if (!session) {
    throw new Error('Session not found. Please initialize a session first.');
  }

  // A session is bound to the origin that created it. Reject cross-origin reuse
  // of a session id (which is otherwise guessable only by the owning page).
  if (session.origin !== origin) {
    throw new Error('Session does not belong to this origin.');
  }
  if (payload.pageRun && !session.page) {
    throw new Error('Page tools require page access in requestSession().');
  }

  // Get the model ID from options or use session model
  const modelId = payload.options?.model || session.model.id;

  // Extract the actual model ID (remove provider prefix)
  const firstSlash = modelId.indexOf('/');
  const actualModelId = firstSlash > 0 ? modelId.substring(firstSlash + 1) : modelId;

  const request: NormalizedRequest = {
    model: actualModelId,
    messages: payload.messages as Message[],
    systemPrompt: session.systemPrompt,
    tools: payload.pageRun
      ? getPageToolDefinitions(session.page!)
      : (session.tools.length > 0 ? session.tools : undefined),
    temperature: session.settings?.temperature,
    maxTokens: session.settings?.maxTokens,
    stopSequences: session.settings?.stopSequences,
    stream: payload.stream,
    signal: session.native?.signal,
  };

  if (payload.stream) {
    // Handle streaming
    let accumulated = '';
    let usage: { inputTokens: number; outputTokens: number; totalTokens: number } | undefined;
    const toolCalls: ToolCall[] = [];
    const tabId = sender.tab?.id;
    // Route chunks back to the exact frame that made the request, so a sibling
    // (e.g. a cross-origin ad iframe) in the same tab cannot observe them.
    const sendOptions = sender.documentId && session.native
      ? { documentId: sender.documentId }
      : sender.frameId != null ? { frameId: sender.frameId } : undefined;

    try {
      for await (const chunk of session.adapter.stream(request)) {
        if (chunk.type === 'text' && chunk.content) {
          accumulated += chunk.content;

          if (tabId != null) {
            extensionBrowser.tabs.sendMessage(tabId, {
              type: 'stream_chunk',
              sessionId: payload.sessionId,
              chunk: {
                type: 'text',
                text: chunk.content,
                accumulated,
              },
            }, sendOptions);
          }
        } else if (chunk.type === 'usage' && chunk.usage) {
          usage = {
            inputTokens: chunk.usage.inputTokens ?? 0,
            outputTokens: chunk.usage.outputTokens ?? 0,
            totalTokens: chunk.usage.totalTokens ?? 0,
          };
        } else if (chunk.type === 'tool_call' && chunk.toolCall?.complete) {
          toolCalls.push({
            id: chunk.toolCall.id,
            name: chunk.toolCall.name,
            arguments: parseToolArguments(chunk.toolCall),
          });
        }
        // 'done' chunk from adapter is ignored - we send our own below
      }
    } catch (error) {
      // Tell the waiting stream consumer; the thrown error also becomes the
      // request's { error } response.
      if (tabId != null) {
        extensionBrowser.tabs.sendMessage(tabId, {
          type: 'stream_chunk',
          sessionId: payload.sessionId,
          chunk: {
            type: 'error',
            error: {
              code: 'stream_error',
              message: error instanceof Error ? error.message : String(error),
            },
          },
        }, sendOptions);
      }
      throw error;
    }

    // Send done with usage
    if (tabId != null) {
      const finishReason = toolCalls.length > 0 ? 'tool_use' : 'complete';
      extensionBrowser.tabs.sendMessage(tabId, {
        type: 'stream_chunk',
        sessionId: payload.sessionId,
        chunk: {
          type: 'done',
          finishReason,
          result: {
            message: {
              role: 'assistant',
              content: accumulated,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            },
            usage,
            finishReason,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          },
        },
      }, sendOptions);
    }

    return { streaming: true };
  } else {
    // Non-streaming
    const result = await session.adapter.complete(request);
    return {
      message: result.message,
      usage: result.usage,
      finishReason: result.finishReason,
      toolCalls: result.message.toolCalls,
    };
  }
}

/**
 * Handle models list request
 */
async function handleModelsList(origin: string): Promise<{ models: LLMModel[] }> {
  const models = await modelsFor(origin);
  return { models };
}

async function handleModelsGet(origin: string, payload: { id?: string }): Promise<{ model: LLMModel | null }> {
  const models = await modelsFor(origin);
  return { model: models.find(model => model.id === payload.id) ?? null };
}

async function handleModelsMatch(
  origin: string,
  payload: { requirements?: { capabilities?: { required?: string[] } } },
): Promise<{ models: LLMModel[] }> {
  const requiredCapabilities = payload.requirements?.capabilities?.required ?? [];
  const models = await modelsFor(origin);
  return {
    models: models.filter(model => requiredCapabilities.every(capability =>
      Boolean(model.capabilities[capability as keyof typeof model.capabilities])
    )),
  };
}

/**
 * Message types that expose privileged vault operations. These must ONLY be
 * accepted from the extension's own pages (popup / options) — never from a
 * content script running in a web page, which forwards page-supplied messages
 * verbatim. Without this gate any page could grant itself permission, read the
 * provider config, or lock the vault.
 */
const EXTENSION_ONLY_MESSAGES = new Set([
  'native_check',
  'get_config',
  'grant_permission',
  'revoke_permission',
  'get_permissions',
  'lock_vault',
  'popup_result',
  'get_pending_popup',
]);

/** Messages that require an unlocked vault and per-origin consent. */
const PROTECTED_MESSAGES = new Set(['session_init', 'completion', 'models_list', 'models_get', 'models_match']);

/**
 * True when a message originates from one of the extension's own pages (popup,
 * options) rather than a content script injected into a web page. The
 * extension pages load from `chrome-extension://<our-id>/...`, which no web
 * page can spoof — the URL is set by the browser, not the message payload.
 */
function isExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  const extensionBase = extensionBrowser.runtime.getURL('');
  return typeof sender.url === 'string' && sender.url.startsWith(extensionBase);
}

/** Read the current pending popup request, if any. */
async function readPendingPopup(): Promise<PendingPopupRequest | null> {
  const json = (await extensionBrowser.storage.local.get(PENDING_POPUP_KEY) as Record<string, string | undefined>)[PENDING_POPUP_KEY];
  if (!json) return null;
  try {
    return JSON.parse(json) as PendingPopupRequest;
  } catch {
    return null;
  }
}

// Listen for messages from content scripts
extensionBrowser.runtime.onMessage.addListener((message, sender, sendResponse) => {

  const handleAsync = async () => {
    try {
      await extensionE2EProfileReady;
      const fromExtensionPage = isExtensionPageSender(sender);

      // Reject privileged operations that do not come from our own UI pages.
      if (EXTENSION_ONLY_MESSAGES.has(message.type) && !fromExtensionPage) {
        console.warn('[WindowLLM] Rejected privileged message from untrusted sender:', message.type, sender.url);
        return { error: 'Unauthorized' };
      }

      // Origin is ALWAYS the browser-verified sender origin, never a value
      // taken from the message payload (which a page fully controls).
      const origin = sender.origin ?? (sender.url ? new URL(sender.url).origin : null);

      if (PROTECTED_MESSAGES.has(message.type)) {
        // Fail closed: a protected operation from a web page must carry a
        // resolvable origin to gate consent against.
        if (!origin || origin === 'null') {
          return { error: 'Unable to determine request origin' };
        }

        // Check if vault is locked
        const locked = await isVaultLocked();
        if (locked) {
          return { vaultLocked: true };
        }

        // Check site permissions
        const requireApproval = await getRequireApproval();
        if (requireApproval) {
          const permitted = await hasPermission(origin);
          if (!permitted) {
            return { requiresConsent: true, origin };
          }
        }

        // Only consented requests count as activity. Recheck after awaiting consent.
        if (await isVaultLocked(true)) return { vaultLocked: true };
      }

      switch (message.type) {
        case 'ping':
          return { type: 'pong', timestamp: Date.now() };

        case 'native_check': {
          const provider = nativeProviders.find(p => p.model.provider === message.agent);
          if (!provider || !await extensionBrowser.permissions.contains({ permissions: ['nativeMessaging'] })) {
            return { error: 'Native messaging permission is required.' };
          }
          const runtime = extensionBrowser.runtime;
          if (typeof runtime.sendNativeMessage === 'function') {
            return await runtime.sendNativeMessage(provider.host, { check: true });
          }
          const port = await connectAgent(runtime, provider.host);
          try {
            return await new Promise(resolve => {
              port.onMessage.addListener(resolve);
              port.onDisconnect.addListener(() => resolve({ error: runtime.lastError?.message || 'Agent disconnected.' }));
              port.postMessage({ check: true });
            });
          } finally {
            port.disconnect();
          }
        }

        case 'get_config': {
          const result = await extensionBrowser.storage.local.get([PROVIDERS_KEY]);
          return { type: 'config', data: result };
        }

        case 'session_init':
          return await handleSessionInit(message.payload, origin!);

        case 'models_list':
          return await handleModelsList(origin!);

        case 'models_get':
          return await handleModelsGet(origin!, message.payload ?? {});

        case 'models_match':
          return await handleModelsMatch(origin!, message.payload ?? {});

        case 'completion':
          return await handleCompletion(message.payload, sender, origin!);

        case 'session_destroy': {
          // Only allow destroying a session owned by the requesting origin.
          const sessionId = message.payload?.sessionId;
          if (sessionId && origin) {
            const session = sessions.get(sessionId) ?? await restoreSession(sessionId, origin);
            if (session && session.origin === origin) {
              session.native?.abort();
              sessions.delete(sessionId);
              if (extensionBrowser.storage.session) {
                await extensionBrowser.storage.session.remove(SESSION_STORE_PREFIX + sessionId);
              }
            }
          }
          return { success: true };
        }

        case 'grant_permission': {
          // Bind the grant to the origin the user actually saw in the pending
          // consent prompt. Fall back to an explicit payload origin only for
          // our own UI (e.g. the legacy URL-based consent page).
          const pending = await readPendingPopup();
          const grantOrigin = pending?.type === 'consent' && pending.origin
            ? pending.origin
            : message.payload?.origin;
          if (grantOrigin) {
            await grantPermission(grantOrigin);
            return { success: true };
          }
          return { error: 'No origin provided' };
        }

        case 'revoke_permission':
          if (message.payload?.origin) {
            await revokePermission(message.payload.origin);
            return { success: true };
          }
          return { error: 'No origin provided' };

        case 'get_permissions': {
          const permissions = await getPermissions();
          return { permissions };
        }

        case 'check_permission': {
          // A page may only ask about its OWN origin, never probe others.
          if (origin) {
            const hasPerm = await hasPermission(origin);
            return { hasPermission: hasPerm };
          }
          return { error: 'Unable to determine request origin' };
        }

        case 'permission_query': {
          // window.llm.permissions.query(name) — report whether the sender's
          // origin has been granted the capability. Returns a boolean to match
          // the iframe (vault) behavior. Was previously unhandled (timed out).
          const cap = typeof message.payload === 'string'
            ? message.payload
            : message.payload?.name;
          if (!origin || !cap) return false;
          const perm = await getPermission(origin);
          return perm?.capabilities?.includes(cap) ?? false;
        }

        case 'permission_request': {
          if (!origin) return { error: 'Unable to determine request origin' };
          if (await hasPermission(origin)) return { granted: true };
          return { requiresConsent: true, origin };
        }

        case 'permission_revoke': {
          if (!origin) return { error: 'Unable to determine request origin' };
          await revokePermission(origin);
          return { granted: false };
        }

        case 'vault_status': {
          const isSetUp = await isSecureEncryptionSetUp();
          const isLocked = await isVaultLocked();
          return { isSetUp, isLocked };
        }

        case 'lock_vault':
          // Clear the master key from IndexedDB
          try {
            await vaultSession.lock();
            return { success: true };
          } catch (error) {
            return { error: error instanceof Error ? error.message : 'Failed to lock vault' };
          }

        case 'open_popup':
          // Store pending request and open the extension popup
          try {
            const tabId = sender.tab?.id;
            if (!tabId) {
              return { error: 'No tab ID available' };
            }

            // The consent request is bound to the browser-verified sender
            // origin, not a value the page put in the payload.
            const pendingRequest: PendingPopupRequest = {
              type: message.payload?.mode === 'unlock' ? 'unlock' : 'consent',
              origin: origin ?? undefined,
              tabId,
              timestamp: Date.now(),
            };

            await extensionBrowser.storage.local.set({ [PENDING_POPUP_KEY]: JSON.stringify(pendingRequest) });

            // Try to open the extension popup
            let popupOpened = false;
            if (typeof extensionBrowser.action?.openPopup === 'function') {
              try {
                await extensionBrowser.action.openPopup();
                popupOpened = true;
              } catch (popupError) {
                console.warn('[WindowLLM] action.openPopup() failed:', popupError);
                // Popup failed to open - user will need to click the extension icon
              }
            }

            return { success: true, popupOpened };
          } catch (error) {
            console.error('[WindowLLM] Failed to open popup:', error);
            return { error: error instanceof Error ? error.message : 'Failed to open popup' };
          }

        case 'popup_result':
          // Handle result from popup and notify the originating tab
          try {
            const pendingJson = (await extensionBrowser.storage.local.get(PENDING_POPUP_KEY) as Record<string, string | undefined>)[PENDING_POPUP_KEY];
            if (!pendingJson) {
              return { error: 'No pending popup request' };
            }

            const pending = JSON.parse(pendingJson) as PendingPopupRequest;

            // Clear the pending request
            await extensionBrowser.storage.local.remove(PENDING_POPUP_KEY);

            // Send result to the originating tab's content script
            if (pending.tabId) {
              extensionBrowser.tabs.sendMessage(pending.tabId, {
                type: 'popup_result',
                mode: pending.type,
                result: message.payload?.result,
                origin: pending.origin,
              });
            }

            return { success: true };
          } catch (error) {
            console.error('[WindowLLM] Failed to handle popup result:', error);
            return { error: error instanceof Error ? error.message : 'Failed to handle popup result' };
          }

        case 'get_pending_popup':
          // Get pending popup request (called by popup on load)
          try {
            const pendingJson = (await extensionBrowser.storage.local.get(PENDING_POPUP_KEY) as Record<string, string | undefined>)[PENDING_POPUP_KEY];
            if (!pendingJson) {
              return { pending: null };
            }

            const pending = JSON.parse(pendingJson) as PendingPopupRequest;

            // Check if request is stale (older than 5 minutes)
            if (Date.now() - pending.timestamp > 5 * 60 * 1000) {
              await extensionBrowser.storage.local.remove(PENDING_POPUP_KEY);
              return { pending: null };
            }

            return { pending };
          } catch (error) {
            return { pending: null };
          }

        default:
          console.warn('[WindowLLM] Unknown message type:', message.type);
          return { error: 'Unknown message type' };
      }
    } catch (error) {
      console.error('[WindowLLM] Error handling message:', error);
      return { error: error instanceof Error ? error.message : 'Unknown error' };
    }
  };

  handleAsync().then(sendResponse);
  return true; // Will respond asynchronously
});

// Listen for storage changes to reload adapters
extensionBrowser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && (Object.keys(changes).some(key => /^windowllm:(codex|claude)(Sites(?:V2)?|Enabled)$/.test(key)) || changes[PERMISSIONS_KEY] || changes[SETTINGS_KEY])) {
    cancelNative();
  }
  if (areaName === 'local' && changes[PROVIDERS_KEY]) {
    cachedModels = null;
    initializeAdapters();
  }
});

extensionBrowser.permissions?.onRemoved?.addListener(removed => {
  if (removed.permissions?.includes('nativeMessaging')) cancelNative();
});

// Initialize on install
extensionBrowser.runtime.onInstalled.addListener((details) => {
  console.log('[WindowLLM] Extension installed:', details.reason);

  if (details.reason === 'install') {
    extensionBrowser.runtime.openOptionsPage();
  }
});

// Initialize adapters on startup
initializeAdapters();
