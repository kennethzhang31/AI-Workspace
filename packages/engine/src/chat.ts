import type { Store } from '@ai-workspace/db';
import {
  CHAT_LIMITS,
  type ChatErrorCode,
  type ChatEvent,
  type ChatMessage,
  type ChatProviderMessage,
  type ChatToolCall,
  chatModelId,
  chatStopInput,
  readSSE,
  WorkspaceError,
  withAbort,
} from '@ai-workspace/shared';
import {
  type ChatTool,
  type ChatToolDeps,
  clipBytes,
  createChatTools,
  SEARCH_TOOL_NAME,
  ToolError,
} from './chat-tools.js';

export type ChatProvider = {
  baseUrl: string;
  apiKey: string;
  models: string[];
  fetch?: typeof fetch;
  idleMs?: number;
  totalMs?: number;
  writeMs?: number;
  /** Read-only tools offered to the model. On unless AI_WORKSPACE_CHAT_TOOLS=off. */
  toolsEnabled?: boolean;
  /** LiteLLM `search_tool_name`; offers `web_search` when set. */
  searchTool?: string;
  toolDeps?: ChatToolDeps;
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
    const { AI_WORKSPACE_CHAT_TOOLS: toolsMode, AI_WORKSPACE_CHAT_SEARCH_TOOL: searchTool } = env;
    if (toolsMode !== undefined && toolsMode !== 'on' && toolsMode !== 'off') throw invalid();
    if (searchTool !== undefined && !SEARCH_TOOL_NAME.test(searchTool)) throw invalid();
    return {
      baseUrl: url.href.replace(/\/+$/, ''),
      apiKey: values[1] ?? '',
      models,
      ...(toolsMode === 'off' ? { toolsEnabled: false } : {}),
      ...(searchTool ? { searchTool } : {}),
    };
  } catch {
    throw invalid();
  }
}
class ProviderError extends Error {
  constructor(readonly code: ChatErrorCode) {
    super(code);
  }
}
// The legacy single-call forms are never accepted; `tool_calls` only inside a choice delta.
function containsLegacyToolRequest(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, child]) =>
      key === 'tool_call' || key === 'function_call' || containsLegacyToolRequest(child),
  );
}

export type ProviderToolCall = { id: string; name: string; arguments: string };
const TOOL_MS = 30_000;
const OMITTED = 'Result omitted: the request size limit for this turn was reached.';
export type ChatReplyPart =
  | { kind: 'text' | 'thinking'; text: string }
  /** Once, at the end of a reply that asked for tools. */
  | { kind: 'tool_calls'; calls: ProviderToolCall[] };
const toolName = /^[A-Za-z0-9_.-]{1,64}$/;
const surrogate = /[\uD800-\uDFFF]/u;
export async function* providerReply(
  provider: ChatProvider,
  modelId: string,
  history: ChatProviderMessage[],
  controller: AbortController,
  tools: ChatTool[] = [],
  options: {
    /** `none` keeps the tools in the request but forbids calling them (the final round). */
    toolChoice?: 'auto' | 'none';
    round?: number;
    /** Tool-call ids already used this turn; new ids are made unique against it. */
    usedIds?: Set<string>;
  } = {},
): AsyncGenerator<ChatReplyPart> {
  const toolChoice = options.toolChoice ?? 'auto';
  const callsAllowed = tools.length > 0 && toolChoice === 'auto';
  const usedIds = options.usedIds ?? new Set<string>();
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
      body: JSON.stringify({
        model: modelId,
        messages: history,
        stream: true,
        ...(tools.length
          ? {
              tools: tools.map((tool) => ({
                type: 'function',
                function: {
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                },
              })),
              tool_choice: toolChoice,
            }
          : {}),
      }),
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
    // Streamed tool calls arrive by index: id and name first, then argument fragments.
    const calls: { id: string; name: string; arguments: string }[] = [];
    const slots = new Map<number, { id: string; name: string; arguments: string }>();
    let lastKey = -1;
    let sawToolFinish = false;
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
          [key: string]: unknown;
        }[];
        [key: string]: unknown;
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
        containsLegacyToolRequest(chunk) ||
        'tool_calls' in chunk ||
        !Array.isArray(chunk.choices)
      )
        throw new ProviderError('provider_protocol');
      // A trailing usage report has no choices; it may follow the finish chunk.
      if (chunk.choices.length === 0 && 'usage' in chunk) continue;
      if (finished || chunk.choices.length !== 1) throw new ProviderError('provider_protocol');
      const choice = chunk.choices[0],
        // A finish chunk may omit its delta entirely.
        delta = choice?.delta ?? (choice?.finish_reason != null ? {} : undefined);
      if (
        !choice ||
        'tool_calls' in choice ||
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
      if (
        choice.finish_reason != null &&
        choice.finish_reason !== 'stop' &&
        !(choice.finish_reason === 'tool_calls' && callsAllowed)
      )
        throw new ProviderError('provider_protocol');
      if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
        if (!Array.isArray(delta.tool_calls) || (delta.tool_calls.length && !callsAllowed))
          throw new ProviderError('provider_protocol');
        for (const item of delta.tool_calls as unknown[]) {
          const fragment = item as {
            index?: unknown;
            id?: unknown;
            type?: unknown;
            function?: { name?: unknown; arguments?: unknown };
          } | null;
          const fn = fragment?.function;
          if (
            !fragment ||
            typeof fragment !== 'object' ||
            !fn ||
            typeof fn !== 'object' ||
            (fragment.type !== undefined && fragment.type !== 'function') ||
            (fragment.id !== undefined && typeof fragment.id !== 'string') ||
            (fn.name !== undefined && typeof fn.name !== 'string') ||
            (fn.arguments !== undefined &&
              fn.arguments !== null &&
              typeof fn.arguments !== 'string')
          )
            throw new ProviderError('provider_protocol');
          // Some backends omit the index: a new id starts a call, otherwise extend the last one.
          const key =
            typeof fragment.index === 'number'
              ? fragment.index
              : fragment.id
                ? lastKey + 1
                : lastKey;
          if (!Number.isInteger(key) || key < 0 || key > 1000)
            throw new ProviderError('provider_protocol');
          lastKey = key;
          let call = slots.get(key);
          // Some backends send parallel calls all at one index; a different id means a new call.
          if (!call || (fragment.id && call.id && fragment.id !== call.id)) {
            if (calls.length >= CHAT_LIMITS.toolCallsPerRound)
              throw new ProviderError('provider_protocol');
            call = { id: '', name: '', arguments: '' };
            slots.set(key, call);
            calls.push(call);
          }
          const fragmentText = `${fragment.id ?? ''}${fn.name ?? ''}${fn.arguments ?? ''}`;
          if (surrogate.test(fragmentText)) throw new ProviderError('provider_protocol');
          if (fragment.id && !call.id) call.id = fragment.id;
          if (fn.name && !call.name) call.name = fn.name;
          call.arguments += fn.arguments ?? '';
          if (call.id.length > 200 || Buffer.byteLength(call.arguments) > CHAT_LIMITS.toolArgsBytes)
            throw new ProviderError('response_limit');
        }
      }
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
      if (choice.finish_reason === 'tool_calls') sawToolFinish = true;
      if (choice.finish_reason != null) finished = true;
    }
    if (!done) throw new ProviderError('provider_protocol');
    // A tool_calls finish with no calls is a broken stream.
    if (sawToolFinish && !calls.length) throw new ProviderError('provider_protocol');
    if (calls.length) {
      yield {
        kind: 'tool_calls',
        calls: calls.map((call, index) => {
          if (!toolName.test(call.name)) throw new ProviderError('provider_protocol');
          // Unique across the whole turn: providers often repeat ids like call_0 every round.
          const base = call.id || `call_${options.round ?? 1}_${index}`;
          let id = base;
          for (let n = 2; usedIds.has(id); n++) id = `${base}_${n}`;
          usedIds.add(id);
          return { id, name: call.name, arguments: call.arguments.trim() ? call.arguments : '{}' };
        }),
      };
    }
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
  const allTools =
    provider && provider.toolsEnabled !== false
      ? createChatTools({
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          searchTool: provider.searchTool,
          deps: { fetch: provider.fetch, ...provider.toolDeps },
        })
      : [];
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
          const projectId = started.conversation.projectId;
          const tools = allTools.filter((tool) => !tool.needsProject || projectId);
          const toolContext = {
            projectId,
            approvedMemories: () =>
              projectId
                ? store.orchestration
                    .memories(projectId)
                    .filter((note) => note.status === 'approved')
                    .map((note) => note.body)
                : [],
          };
          let content = '',
            thinking = '',
            unsaved = 0,
            storageFailed = false,
            thinkingBytes = 0;
          let calls: ChatToolCall[] = [];
          // Keep what is saved and sent to the browser inside the stored-tools budget.
          const fit = (call: ChatToolCall): ChatToolCall => {
            const fits = (candidate: ChatToolCall) =>
              Buffer.byteLength(
                JSON.stringify([...calls.filter((c) => c.id !== call.id), candidate]),
              ) <= CHAT_LIMITS.toolsBytes;
            if (fits(call)) return call;
            const trimmed = {
              ...call,
              status: 'error' as const,
              result: 'Result omitted: saved tool history limit reached.',
            };
            return fits(trimmed) ? trimmed : { ...trimmed, arguments: '' };
          };
          const settle = (call: ChatToolCall) => {
            const next = fit(call);
            calls = calls.some((c) => c.id === next.id)
              ? calls.map((c) => (c.id === next.id ? next : c))
              : [...calls, next];
            return next;
          };
          const save = () => {
            try {
              store.chat.checkpoint(id, responseId, content, 'streaming', null, thinking, calls);
              unsaved = 0;
            } catch {
              storageFailed = true;
              controller.abort();
              throw new Error('Storage');
            }
          };
          const execute = async (call: ProviderToolCall): Promise<ChatToolCall> => {
            const signal = AbortSignal.any([upstream.signal, AbortSignal.timeout(TOOL_MS)]);
            let status: 'ok' | 'error' = 'ok',
              result: string;
            try {
              const tool = tools.find((item) => item.name === call.name);
              if (!tool) throw new ToolError(`Unknown tool: ${call.name}`);
              let args: unknown;
              try {
                args = JSON.parse(call.arguments);
              } catch {
                throw new ToolError('Arguments are not valid JSON');
              }
              if (!args || typeof args !== 'object' || Array.isArray(args))
                throw new ToolError('Arguments must be a JSON object');
              result = await withAbort(
                Promise.resolve().then(() =>
                  tool.run(args as Record<string, unknown>, toolContext, signal),
                ),
                signal,
              );
            } catch (error) {
              // Stop, the turn deadline or a closed browser end the whole turn, not just the tool.
              if (upstream.signal.aborted) throw error;
              status = 'error';
              result =
                error instanceof ToolError
                  ? error.message
                  : signal.aborted
                    ? 'Tool timed out'
                    : 'Tool failed';
            }
            return {
              id: call.id,
              name: call.name,
              arguments: call.arguments,
              status,
              result: clipBytes(result, CHAT_LIMITS.toolResultBytes),
            };
          };
          const messages: ChatProviderMessage[] = [...started.history];
          const usedIds = new Set<string>();
          // Keep the next request inside the per-turn budget: shrink the oldest tool results
          // first, and report whether it fits so the caller can force a final answer.
          const fitRequest = () => {
            const size = () => Buffer.byteLength(JSON.stringify(messages));
            for (let i = 0; i < messages.length && size() > CHAT_LIMITS.turnBytes; i++) {
              const item = messages[i];
              if (item?.role === 'tool' && item.content !== OMITTED)
                messages[i] = { ...item, content: OMITTED };
            }
            return size() <= CHAT_LIMITS.turnBytes;
          };
          let forceFinal = false;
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
            for (let round = 1; ; round++) {
              // The last round keeps the tools listed but forbids calling them, so the model has to answer.
              if (round > 1 && !fitRequest()) forceFinal = true;
              const final = forceFinal || round >= CHAT_LIMITS.toolRounds;
              const roundController = new AbortController();
              const relay = () => roundController.abort(upstream.signal.reason);
              upstream.signal.addEventListener('abort', relay, { once: true });
              if (upstream.signal.aborted) relay();
              let roundText = '',
                requested: ProviderToolCall[] = [];
              try {
                for await (const part of providerReply(
                  provider,
                  started.assistantMessage.modelId,
                  messages,
                  roundController,
                  tools,
                  { toolChoice: final ? 'none' : 'auto', round, usedIds },
                )) {
                  if (part.kind === 'tool_calls') {
                    requested = part.calls;
                    continue;
                  }
                  let text = part.text;
                  if (part.kind === 'text') {
                    // Text from a later round continues the same message after a paragraph break.
                    if (round > 1 && !roundText && content && !content.endsWith('\n'))
                      text = `\n\n${text}`;
                    if (
                      Buffer.byteLength(content) + Buffer.byteLength(text) >
                      CHAT_LIMITS.assistantBytes
                    )
                      throw new ProviderError('response_limit');
                    roundText += part.text;
                    content += text;
                  } else {
                    // Thinking over its budget is dropped, as within a single round.
                    const size = Buffer.byteLength(text);
                    if (thinkingBytes + size > CHAT_LIMITS.thinkingBytes) continue;
                    thinkingBytes += size;
                    thinking += text;
                  }
                  unsaved += Buffer.byteLength(text);
                  if (unsaved >= 1024) save();
                  await write(
                    part.kind === 'text'
                      ? { event: 'response.delta', responseId, text }
                      : { event: 'response.thinking', responseId, text },
                  );
                }
              } finally {
                upstream.signal.removeEventListener('abort', relay);
              }
              if (!requested.length) break;
              messages.push({
                role: 'assistant',
                content: roundText,
                tool_calls: requested.map((call) => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: call.arguments },
                })),
              });
              for (const call of requested) {
                const running = settle({
                  id: call.id,
                  name: call.name,
                  arguments: call.arguments,
                  status: 'running',
                  result: '',
                });
                await write({ event: 'response.tool', responseId, call: running });
                const finished = await execute(call);
                const settled = settle(finished);
                save();
                await write({ event: 'response.tool', responseId, call: settled });
                // The model sees the full result; only the saved and displayed copy may be trimmed.
                messages.push({ role: 'tool', tool_call_id: call.id, content: finished.result });
              }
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
                // A call cut short by Stop or a failure is not left looking as if it were running.
                calls = calls.map((call) =>
                  call.status === 'running'
                    ? { ...call, status: 'error', result: 'Stopped before it finished.' }
                    : call,
                );
                message = store.chat.checkpoint(
                  id,
                  responseId,
                  content,
                  status,
                  code,
                  thinking,
                  calls,
                );
              } catch {
                // Keep the durable lock closed if storage cannot commit the terminal state.
                status = 'failed';
                message = {
                  ...started.assistantMessage,
                  content,
                  thinking,
                  tools: calls,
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
