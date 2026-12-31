import { connectAgent } from './native-port.js';
import type { NormalizedChunk, NormalizedRequest, NormalizedResponse, ProviderAdapter } from '@windowllm/adapters';
import type { LLMModel, ToolCall, TokenUsage } from '@windowllm/types';

export interface NativeProvider {
  readonly host: string;
  readonly model: LLMModel;
}

export interface NativeAccess {
  readonly origin: string;
  readonly personal: boolean;
  readonly capabilities?: readonly ('shell' | 'mcp')[];
  readonly verify: () => Promise<void>;
  readonly review: (action: PersonalAction, signal: AbortSignal) => Promise<string>;
}

export interface PersonalAction {
  readonly kind: 'read' | 'save' | 'task' | 'release' | 'shell' | 'mcp-list' | 'mcp';
  readonly detail: string;
}

export const codex: NativeProvider = {
  host: 'org.windowllm.codex_prototype',
  model: {
    id: 'codex/default', name: 'Codex (CLI default)', provider: 'codex',
    capabilities: {
      chat: true, streaming: true, multiTurn: true, vision: true, tools: true, systemPrompt: true,
      embeddings: false, jsonMode: false, audioInput: false, audioOutput: false,
    },
    limits: { contextWindow: 0, maxOutputTokens: 0, maxImageCount: 8, maxToolCount: 64,
      supportedImageFormats: ['image/png', 'image/jpeg', 'image/webp'] },
  },
};

export const claude: NativeProvider = {
  host: 'org.windowllm.claude',
  model: { ...codex.model, id: 'claude/default', name: 'Claude Code (CLI default)', provider: 'claude' },
};

export const nativeProviders = [codex, claude];

interface NativeEvent {
  type?: 'text' | 'tool' | 'review' | 'done' | 'usage';
  usage?: TokenUsage;
  content?: string;
  call?: ToolCall;
  action?: PersonalAction;
  error?: string;
}

/** One bounded port per completion. Only the extension selects the executable and handles reviews. */
export async function* nativeStream(
  runtime: typeof chrome.runtime, provider: NativeProvider, access: NativeAccess, request: NormalizedRequest,
): AsyncGenerator<NormalizedChunk> {
  await access.verify();
  const port = await connectAgent(runtime, provider.host);
  const queue: NativeEvent[] = [];
  let wake: (() => void) | undefined;
  const push = (event: NativeEvent) => {
    queue.push(event);
    wake?.();
  };
  const reviews = new AbortController();
  const abort = () => {
    reviews.abort();
    queue.length = 0;
    push({ error: 'Native request cancelled.' });
  };
  const timeout = setTimeout(abort, 240_000);
  request.signal?.addEventListener('abort', abort);
  port.onMessage.addListener(push);
  port.onDisconnect.addListener(() => {
    reviews.abort();
    push({ error: runtime.lastError?.message || 'Native agent disconnected.' });
  });
  try {
    // A fallback frame can take time to open. Recheck before forwarding any input.
    if (typeof runtime.connectNative !== 'function') await access.verify();
    if (request.signal?.aborted) throw new Error('Native request cancelled.');
    port.postMessage({
      ...(access.capabilities?.length ? { capabilities: access.capabilities } : {}),
      type: 'complete', origin: access.origin, personal: access.personal,
      messages: request.messages, instructions: request.systemPrompt ?? '', tools: request.tools ?? [],
    });
    while (true) {
      if (!queue.length) await new Promise<void>(resolve => { wake = resolve; });
      const event = queue.shift()!;
      if (event.error) throw new Error(event.error);
      switch (event.type) {
        case 'usage':
          if (event.usage) yield { type: 'usage', usage: event.usage };
          break;
        case 'text':
          if (typeof event.content !== 'string') throw new Error('Invalid native text.');
          yield { type: 'text', content: event.content };
          break;
        case 'tool': {
          const call = event.call;
          if (!call || !request.tools?.some(t => t.name === call.name)) throw new Error('Unknown site tool.');
          yield { type: 'tool_call', toolCall: {
            id: call.id, name: call.name, arguments: JSON.stringify(call.arguments), complete: true,
          } };
          break;
        }
        case 'review': {
          if (!access.personal || !event.action) throw new Error('Personal actions disabled.');
          const kind = event.action.kind;
          if ((kind === 'shell' && !access.capabilities?.includes('shell')) ||
              ((kind === 'mcp' || kind === 'mcp-list') && !access.capabilities?.includes('mcp'))) {
            throw new Error('This action is disabled for this site.');
          }
          await access.verify();
          const result = await access.review(event.action, reviews.signal);
          await access.verify();
          port.postMessage({ type: 'approved', result });
          break;
        }
        case 'done':
          await access.verify();
          yield { type: 'done' };
          return;
        default:
          throw new Error('Unsupported native event.');
      }
    }
  } finally {
    reviews.abort();
    clearTimeout(timeout);
    request.signal?.removeEventListener('abort', abort);
    port.disconnect();
  }
}

/** Map the shared native protocol to the extension's regular provider interface. */
export function nativeAdapter(runtime: typeof chrome.runtime, provider: NativeProvider, access: NativeAccess): ProviderAdapter {
  const { model, host } = provider;
  const stream = (req: NormalizedRequest) => nativeStream(runtime, provider, access, req);
  return {
    id: model.provider, name: model.name, browserDirect: false,
    async listModels() { return [model]; },
    async getModel(id) { return id === model.id ? model : null; },
    async testConnection() {
      const result = await runtime.sendNativeMessage(host, { check: true });
      return result?.signedIn === true && result?.isolated === true;
    },
    async embed() { throw new Error('Native embeddings unavailable.'); },
    stream,
    async complete(req): Promise<NormalizedResponse> {
      const calls: ToolCall[] = [];
      let content = '';
      const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      for await (const chunk of stream(req)) {
        if (chunk.usage) Object.assign(usage, chunk.usage);
        if (chunk.type === 'text') content += chunk.content;
        if (chunk.toolCall) {
          const { id, name, arguments: args } = chunk.toolCall;
          calls.push({ id, name, arguments: JSON.parse(args) });
        }
      }
      return {
        message: { role: 'assistant', content, toolCalls: calls.length ? calls : undefined },
        finishReason: calls.length ? 'tool_use' : 'complete',
        usage,
      };
    },
  };
}
