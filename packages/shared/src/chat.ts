import { z } from 'zod';

export const CHAT_LIMITS = {
  userChars: 16_000,
  userBytes: 32 * 1024,
  historyMessages: 100,
  historyBytes: 256 * 1024,
  assistantBytes: 64 * 1024,
  thinkingBytes: 256 * 1024,
  frameBytes: 64 * 1024,
  // Provider and browser frames carry escaped JSON: 256 KiB thinking escapes to ~1.5 MiB at 6x for \u00XX, plus the 64 KiB answer and overhead.
  streamFrameBytes: 4 * 1024 * 1024,
  idleMs: 60_000,
  totalMs: 600_000,
  // Tool use within one answer. Results are untrusted text, so each is clipped before it is replayed.
  toolRounds: 8,
  toolCallsPerRound: 8,
  toolArgsBytes: 16 * 1024,
  toolResultBytes: 32 * 1024,
  // Serialized size of every call saved on one message; also bounds the terminal event frame.
  toolsBytes: 256 * 1024,
  // Serialized messages sent to the provider in one request within a tool turn.
  turnBytes: 1024 * 1024,
} as const;
const unicode = z.string().refine((s) => !/[\uD800-\uDFFF]/u.test(s), 'Invalid Unicode');
export const chatModelId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\s\p{Cc}]+$/u);
export const chatCreateInput = z.object({ modelId: chatModelId }).strict();
export const chatSendInput = z
  .object({
    content: unicode.refine(
      (s) =>
        s.trim().length > 0 &&
        s.length <= CHAT_LIMITS.userChars &&
        new TextEncoder().encode(s).length <= CHAT_LIMITS.userBytes,
    ),
    modelId: chatModelId,
  })
  .strict();
export const chatMoveInput = z.object({ projectId: z.string().uuid() }).strict();
export const chatStopInput = z.object({ responseId: z.string().uuid() }).strict();
export const chatConversationSchema = z
  .object({
    id: z.string().uuid(),
    projectId: z.string().uuid().nullable(),
    title: z.string(),
    modelId: chatModelId,
    activeResponseId: z.string().uuid().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export const chatErrorCode = z.enum([
  'provider_unavailable',
  'provider_protocol',
  'response_limit',
  'provider_timeout',
  'engine_restarted',
  'storage_unavailable',
]);
/** One tool call made while answering. `running` events are replaced by the finished call with the same id. */
export const chatToolCallSchema = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(64),
    arguments: z.string().max(CHAT_LIMITS.toolArgsBytes),
    status: z.enum(['running', 'ok', 'error']),
    result: z.string().max(CHAT_LIMITS.toolResultBytes),
  })
  .strict();
export const chatMessageSchema = z
  .object({
    id: z.string().uuid(),
    conversationId: z.string().uuid(),
    sequence: z.number().int().positive(),
    role: z.enum(['user', 'assistant']),
    status: z.enum(['complete', 'streaming', 'interrupted', 'failed']),
    content: z.string(),
    thinking: z.string(),
    tools: z.array(chatToolCallSchema),
    modelId: chatModelId,
    errorCode: chatErrorCode.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type ChatToolCall = z.infer<typeof chatToolCallSchema>;
export type ChatConversation = z.infer<typeof chatConversationSchema>;
export type ChatMessage = z.infer<typeof chatMessageSchema>;
export type ChatErrorCode = z.infer<typeof chatErrorCode>;
export type ChatTranscript = { conversation: ChatConversation; messages: ChatMessage[] };
export const chatConfigSchema = z
  .object({ available: z.boolean(), models: z.array(chatModelId) })
  .strict()
  .refine((config) => !config.available || config.models.length > 0);
export type ChatConfig = z.infer<typeof chatConfigSchema>;
/** Stored history sent into a new turn. Text only: earlier tool calls and results are never replayed. */
export type ChatHistoryMessage = { role: 'system' | 'user' | 'assistant'; content: string };
/** Messages inside one turn, after the model has asked for tools. */
export type ChatProviderMessage =
  | ChatHistoryMessage
  | {
      role: 'assistant';
      content: string;
      tool_calls: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };
export const chatEventSchema = z.discriminatedUnion('event', [
  z
    .object({
      event: z.literal('response.started'),
      responseId: z.string().uuid(),
      conversation: chatConversationSchema,
      userMessage: chatMessageSchema,
      assistantMessage: chatMessageSchema,
    })
    .strict(),
  z
    .object({
      event: z.literal('response.delta'),
      responseId: z.string().uuid(),
      text: z.string().max(CHAT_LIMITS.assistantBytes),
    })
    .strict(),
  z
    .object({
      event: z.literal('response.thinking'),
      responseId: z.string().uuid(),
      text: z.string().max(CHAT_LIMITS.thinkingBytes),
    })
    .strict(),
  z
    .object({
      event: z.literal('response.tool'),
      responseId: z.string().uuid(),
      call: chatToolCallSchema,
    })
    .strict(),
  ...(['response.completed', 'response.interrupted', 'response.error'] as const).map((event) =>
    z
      .object({
        event: z.literal(event),
        responseId: z.string().uuid(),
        message: chatMessageSchema,
      })
      .strict(),
  ),
]);
export type ChatEvent = z.infer<typeof chatEventSchema>;

// Observe late settlement without letting an uncooperative operation retain its caller.
export function withAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    // Both handlers stay attached even when abort wins; late failures are observed.
    operation.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}
// Bounded incremental SSE decoder shared by the two one-shot streams. Never reconnects.
export async function* readSSE(
  body: ReadableStream<Uint8Array>,
  maxBytes = CHAT_LIMITS.frameBytes,
  signal?: AbortSignal,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '',
    event = '',
    data: string[] = [],
    size = 0,
    hasFields = false;
  const encoder = new TextEncoder();
  try {
    while (true) {
      const chunk = await (signal ? withAbort(reader.read(), signal) : reader.read());
      buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      while (buffer.includes('\n')) {
        const end = buffer.indexOf('\n');
        const raw = buffer.slice(0, end + 1);
        buffer = buffer.slice(end + 1);
        size += encoder.encode(raw).length;
        if (size > maxBytes) throw new Error('SSE frame limit');
        const line = raw.replace(/\r?\n$/, '');
        if (!line) {
          if (data.length) yield { event: event || 'message', data: data.join('\n') };
          event = '';
          data = [];
          size = 0;
          hasFields = false;
        } else if (!line.startsWith(':')) {
          hasFields = true;
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') event = value;
          if (field === 'data') data.push(value);
        }
      }
      if (size + encoder.encode(buffer).length > maxBytes) throw new Error('SSE frame limit');
      if (chunk.done) {
        if ((buffer && !buffer.startsWith(':')) || hasFields)
          throw new Error('Incomplete SSE frame');
        break;
      }
    }
  } finally {
    // A hostile source's cancellation must not delay response finalization.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
