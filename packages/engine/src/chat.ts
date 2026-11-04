import type { Store } from '@ai-workspace/db';
import {
  CHAT_LIMITS,
  type ChatErrorCode,
  type ChatEvent,
  type ChatHistoryMessage,
  type ChatMessage,
  chatModelId,
  chatStopInput,
  readSSE,
  WorkspaceError,
  withAbort,
} from '@ai-workspace/shared';

export type ChatProvider = {
  baseUrl: string;
  apiKey: string;
  models: string[];
  fetch?: typeof fetch;
  idleMs?: number;
  totalMs?: number;
  writeMs?: number;
};
export function chatProviderFromEnv(env: NodeJS.ProcessEnv): ChatProvider | undefined {
  const values = [
    env.AI_WORKSPACE_CHAT_BASE_URL,
    env.AI_WORKSPACE_CHAT_API_KEY,
    env.AI_WORKSPACE_CHAT_MODELS,
  ];
  if (values.every((value) => value === undefined)) return undefined;
  const invalid = () => new Error('Invalid Chat provider configuration');
  if (values.some((value) => !value?.trim())) throw invalid();
  try {
    const url = new URL(values[0] ?? '');
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      )
    )
      throw invalid();
    const models = (values[2] ?? '').split(',').map((value) => chatModelId.parse(value));
    if (
      new Set(models).size !== models.length ||
      models.length > 100 ||
      /[\r\n]/.test(values[1] ?? '')
    )
      throw invalid();
    new Headers({ Authorization: `Bearer ${values[1]}` });
    return { baseUrl: url.href.replace(/\/+$/, ''), apiKey: values[1] ?? '', models };
  } catch {
    throw invalid();
  }
}
class ProviderError extends Error {
  constructor(readonly code: ChatErrorCode) {
    super(code);
  }
}
function containsToolRequest(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, child]) =>
      key === 'tool_calls' ||
      key === 'tool_call' ||
      key === 'function_call' ||
      containsToolRequest(child),
  );
}

export type ChatReplyPart = { kind: 'text' | 'thinking'; text: string };
export async function* providerReply(
  provider: ChatProvider,
  modelId: string,
  history: ChatHistoryMessage[],
  controller: AbortController,
): AsyncGenerator<ChatReplyPart> {
  let timeout = false;
  const expire = () => {
    timeout = true;
    controller.abort();
  };
  const total = setTimeout(expire, provider.totalMs ?? CHAT_LIMITS.totalMs);
  let idle = setTimeout(expire, provider.idleMs ?? CHAT_LIMITS.idleMs);
  const resetIdle = () => {
    if (controller.signal.aborted) return;
    clearTimeout(idle);
    idle = setTimeout(expire, provider.idleMs ?? CHAT_LIMITS.idleMs);
  };
  try {
    const fetching = (provider.fetch ?? fetch)(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages: history, stream: true }),
      signal: controller.signal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    });
    void fetching.then(
      (response) => {
        if (controller.signal.aborted) void response.body?.cancel().catch(() => {});
      },
      () => {},
    );
    const response = await withAbort(fetching, controller.signal);
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new ProviderError('provider_unavailable');
    }
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
      void response.body.cancel().catch(() => {});
      throw new ProviderError('provider_protocol');
    }
    let finished = false,
      done = false,
      bytes = 0,
      thinkingBytes = 0,
      thinkingFull = false;
    // Reset idle on bytes, including provider keepalive comments.
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, sink) {
          resetIdle();
          sink.enqueue(chunk);
        },
      }),
    );
    for await (const frame of readSSE(body, CHAT_LIMITS.streamFrameBytes, controller.signal)) {
      if (controller.signal.aborted) throw new Error('Aborted');
      if (frame.data === '[DONE]') {
        if (!finished || done) throw new ProviderError('provider_protocol');
        done = true;
        continue;
      }
      if (finished) throw new ProviderError('provider_protocol');
      let chunk: {
        choices?: {
          index?: number;
          delta?: {
            role?: unknown;
            content?: unknown;
            tool_calls?: unknown;
            function_call?: unknown;
            [key: string]: unknown;
          };
          finish_reason?: unknown;
        }[];
        error?: unknown;
      };
      try {
        chunk = JSON.parse(frame.data);
      } catch {
        throw new ProviderError('provider_protocol');
      }
      if (
        !chunk ||
        chunk.error ||
        containsToolRequest(chunk) ||
        !Array.isArray(chunk.choices) ||
        chunk.choices.length !== 1
      )
        throw new ProviderError('provider_protocol');
      const choice = chunk.choices[0],
        delta = choice?.delta;
      if (
        !choice ||
        choice.index !== 0 ||
        !delta ||
        typeof delta !== 'object' ||
        Array.isArray(delta) ||
        (delta.role !== undefined && delta.role !== 'assistant')
      )
        throw new ProviderError('provider_protocol');
      if (
        delta.content !== undefined &&
        delta.content !== null &&
        typeof delta.content !== 'string'
      )
        throw new ProviderError('provider_protocol');
      // A refusal would otherwise be dropped silently; null and '' are common and harmless.
      if (delta.refusal !== undefined && delta.refusal !== null && delta.refusal !== '')
        throw new ProviderError('provider_protocol');
      if (choice.finish_reason != null && choice.finish_reason !== 'stop')
        throw new ProviderError('provider_protocol');
      const text = typeof delta.content === 'string' ? delta.content : '';
      // Non-string or empty reasoning fields are ignored; one field per delta is counted.
      const thinking = [delta.reasoning_content, delta.reasoning].find(
        (value): value is string => typeof value === 'string' && value !== '',
      );
      if (/[\uD800-\uDFFF]/u.test(text)) throw new ProviderError('provider_protocol');
      bytes += Buffer.byteLength(text);
      if (bytes > CHAT_LIMITS.assistantBytes) throw new ProviderError('response_limit');
      // Over-limit thinking is dropped without failing the answer, along with all later thinking.
      if (thinking && !thinkingFull) {
        if (/[\uD800-\uDFFF]/u.test(thinking)) throw new ProviderError('provider_protocol');
        const size = Buffer.byteLength(thinking);
        if (thinkingBytes + size > CHAT_LIMITS.thinkingBytes) thinkingFull = true;
        else {
          thinkingBytes += size;
          yield { kind: 'thinking', text: thinking };
        }
      }
      if (text) yield { kind: 'text', text };
      if (choice.finish_reason === 'stop') finished = true;
    }
    if (!done) throw new ProviderError('provider_protocol');
  } catch (error) {
    if (timeout) throw new ProviderError('provider_timeout');
    if (controller.signal.aborted) throw error;
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('provider_protocol');
  } finally {
    clearTimeout(idle);
    clearTimeout(total);
    controller.abort();
  }
}

export function createChatEngine(store: Store, provider?: ChatProvider) {
  const active = new Map<string, { responseId: string; controller: AbortController }>();
  const models = provider?.models ?? [];
  return {
    config: { available: !!provider, models },
    create: (input: unknown) => store.chat.create(input, models),
    move: (id: string, input: unknown) => {
      if (!provider) throw new WorkspaceError(503, 'Chat provider is not configured');
      return store.chat.move(id, input);
    },
    /** Works without a provider, so existing Chats can still be removed. */
    delete: (id: string) => store.chat.delete(id),
    begin: (id: string, input: unknown) => {
      if (!provider) throw new WorkspaceError(503, 'Chat provider is not configured');
      const started = store.chat.begin(id, input, models);
      const controller = new AbortController();
      const responseId = started.assistantMessage.id;
      const identity = { responseId, controller };
      active.set(id, identity);
      return {
        abort: () => controller.abort(),
        async run(emit: (event: ChatEvent) => Promise<void>, cancelWriter: () => void = () => {}) {
          const upstream = new AbortController();
          const cancelUpstream = () => upstream.abort(controller.signal.reason);
          controller.signal.addEventListener('abort', cancelUpstream, { once: true });
          if (controller.signal.aborted) cancelUpstream();
          const deadline = setTimeout(
            () => controller.abort(new ProviderError('provider_timeout')),
            provider.totalMs ?? CHAT_LIMITS.totalMs,
          );
          let deliveryFailed = false;
          const cancelBrowser = () => {
            deliveryFailed = true;
            try {
              void Promise.resolve(cancelWriter()).catch(() => {});
            } catch {}
          };
          const write = async (event: ChatEvent, terminal = false) => {
            const timeout = new AbortController();
            const timer = setTimeout(
              () => timeout.abort(),
              terminal
                ? Math.min(provider.writeMs ?? CHAT_LIMITS.idleMs, 1000)
                : (provider.writeMs ?? CHAT_LIMITS.idleMs),
            );
            try {
              await withAbort(
                Promise.resolve().then(() => emit(event)),
                terminal ? timeout.signal : AbortSignal.any([controller.signal, timeout.signal]),
              );
            } catch (error) {
              cancelBrowser();
              controller.abort();
              if (!terminal) throw error;
            } finally {
              clearTimeout(timer);
            }
          };
          let content = '',
            thinking = '',
            unsaved = 0,
            storageFailed = false;
          let status: 'complete' | 'interrupted' | 'failed' = 'complete';
          let code: ChatErrorCode | null = null;
          try {
            await write({
              event: 'response.started',
              responseId,
              conversation: started.conversation,
              userMessage: started.userMessage,
              assistantMessage: started.assistantMessage,
            });
            for await (const part of providerReply(
              provider,
              started.assistantMessage.modelId,
              started.history,
              upstream,
            )) {
              if (part.kind === 'text') content += part.text;
              else thinking += part.text;
              unsaved += Buffer.byteLength(part.text);
              if (unsaved >= 1024) {
                try {
                  store.chat.checkpoint(id, responseId, content, 'streaming', null, thinking);
                  unsaved = 0;
                } catch {
                  storageFailed = true;
                  controller.abort();
                  throw new Error('Storage');
                }
              }
              await write(
                part.kind === 'text'
                  ? { event: 'response.delta', responseId, text: part.text }
                  : { event: 'response.thinking', responseId, text: part.text },
              );
            }
          } catch (error) {
            const failure = controller.signal.aborted ? controller.signal.reason : error;
            status = failure instanceof ProviderError || storageFailed ? 'failed' : 'interrupted';
            code = storageFailed
              ? 'storage_unavailable'
              : failure instanceof ProviderError
                ? failure.code
                : null;
          } finally {
            clearTimeout(deadline);
            controller.signal.removeEventListener('abort', cancelUpstream);
            upstream.abort();
            try {
              let message: ChatMessage;
              try {
                message = store.chat.checkpoint(id, responseId, content, status, code, thinking);
              } catch {
                // Keep the durable lock closed if storage cannot commit the terminal state.
                status = 'failed';
                message = {
                  ...started.assistantMessage,
                  content,
                  thinking,
                  status,
                  errorCode: 'storage_unavailable' as const,
                };
              }
              // Durable finalization and exact map cleanup precede any terminal delivery.
              if (active.get(id) === identity) active.delete(id);
              if (!deliveryFailed)
                await write(
                  {
                    event:
                      status === 'complete'
                        ? 'response.completed'
                        : status === 'interrupted'
                          ? 'response.interrupted'
                          : 'response.error',
                    responseId,
                    message,
                  },
                  true,
                );
            } finally {
              if (active.get(id) === identity) active.delete(id);
            }
          }
        },
      };
    },
    stop(id: string, input: unknown) {
      const { responseId } = chatStopInput.parse(input);
      if (store.chat.conversation(id).activeResponseId !== responseId)
        throw new WorkspaceError(409, 'Stale response');
      const running = active.get(id);
      if (running?.responseId !== responseId)
        throw new WorkspaceError(409, 'Response not owned by this engine');
      running.controller.abort();
      return { responseId };
    },
  };
}
