import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import { CHAT_LIMITS, type ChatEvent, readSSE } from '@ai-workspace/shared';
import { serve } from '@hono/node-server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  type ChatProvider,
  type ChatReplyPart,
  chatProviderFromEnv,
  createChatEngine,
  providerReply,
} from '../src/chat.js';
import { createApp } from '../src/index.js';

const secret = 'never-return-this-provider-key';
const chunk = (content: unknown, finish_reason: unknown = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: typeof content === 'string' ? { content } : content, finish_reason }] })}\r\n\r\n`;
const end = `${chunk({}, 'stop')}data: [DONE]\r\n\r\n`;
const provider = (fetcher: typeof fetch): ChatProvider => ({
  baseUrl: 'https://provider.invalid/v1',
  apiKey: secret,
  models: ['fake-model'],
  fetch: fetcher,
});
function response(text: string, fragmented = false) {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (fragmented) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        } else controller.enqueue(bytes);
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}
async function parts(config: ChatProvider) {
  const output: ChatReplyPart[] = [];
  for await (const part of providerReply(
    config,
    'fake-model',
    [{ role: 'user', content: 'Hello' }],
    new AbortController(),
  ))
    output.push(part);
  return output;
}
async function collect(config: ChatProvider) {
  return (await parts(config))
    .filter((part) => part.kind === 'text')
    .map((part) => part.text)
    .join('');
}
it('configuration is unavailable only when all unset; rejects partial/malformed and unsafe URLs without exposing values', () => {
  expect(chatProviderFromEnv({})).toBeUndefined();
  const valid = {
    AI_WORKSPACE_CHAT_BASE_URL: 'https://provider.invalid/v1/',
    AI_WORKSPACE_CHAT_API_KEY: secret,
    AI_WORKSPACE_CHAT_MODELS: 'a,b',
  };
  expect(chatProviderFromEnv(valid)).toMatchObject({
    baseUrl: 'https://provider.invalid/v1',
    models: ['a', 'b'],
  });
  for (const url of [
    'http://provider.invalid',
    'file:///tmp/model',
    'https://user:password@provider.invalid',
    'https://provider.invalid/?key=secret',
    'https://provider.invalid/#key',
  ])
    expect(() => chatProviderFromEnv({ ...valid, AI_WORKSPACE_CHAT_BASE_URL: url })).toThrow(
      'Invalid Chat provider configuration',
    );
  for (const models of ['', 'a,,b', 'a,a'])
    expect(() => chatProviderFromEnv({ ...valid, AI_WORKSPACE_CHAT_MODELS: models })).toThrow();
  expect(() => chatProviderFromEnv({ AI_WORKSPACE_CHAT_API_KEY: secret })).toThrow(
    'Invalid Chat provider configuration',
  );
  expect(
    chatProviderFromEnv({ ...valid, AI_WORKSPACE_CHAT_BASE_URL: 'http://127.0.0.1:9999/v1' }),
  ).toBeDefined();
});
it('streams fragmented UTF8/CRLF and sends only configured model, history and stream with no tool authority', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(response(`: heartbeat\r\n\r\n${chunk('Hello 🌍')}${end}`, true));
  expect(await collect(provider(fetcher))).toBe('Hello 🌍');
  const [url, init] = fetcher.mock.calls[0] ?? [];
  expect(url).toBe('https://provider.invalid/v1/chat/completions');
  expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' });
  expect(JSON.parse(String(init?.body))).toEqual({
    model: 'fake-model',
    messages: [{ role: 'user', content: 'Hello' }],
    stream: true,
  });
});
it.each(['reasoning_content', 'reasoning'])(
  'tags %s thinking deltas apart from the answer',
  async (field) => {
    const stream = `${chunk({ role: 'assistant', content: '' })}${chunk({ [field]: 'Thinking' })}${chunk('Answer')}${end}`;
    expect(
      await parts(provider(vi.fn<typeof fetch>().mockResolvedValue(response(stream)))),
    ).toEqual([
      { kind: 'thinking', text: 'Thinking' },
      { kind: 'text', text: 'Answer' },
    ]);
  },
);
it('counts one thinking field per delta when both are present, preferring reasoning_content', async () => {
  const stream = `${chunk({ reasoning_content: 'Same', reasoning: 'Same' })}${chunk({ reasoning_content: '', reasoning: 'Fallback' })}${chunk('Answer')}${end}`;
  expect(await parts(provider(vi.fn<typeof fetch>().mockResolvedValue(response(stream))))).toEqual([
    { kind: 'thinking', text: 'Same' },
    { kind: 'thinking', text: 'Fallback' },
    { kind: 'text', text: 'Answer' },
  ]);
});
it('accepts empty refusals and ignores unknown delta fields', async () => {
  const stream = `${chunk({ refusal: null, unknown_field: { deep: [1, 2] }, annotations: [] })}${chunk({ refusal: '' })}${chunk('Answer')}${end}`;
  expect(await parts(provider(vi.fn<typeof fetch>().mockResolvedValue(response(stream))))).toEqual([
    { kind: 'text', text: 'Answer' },
  ]);
});
it('ignores non-string thinking fields without failing the reply', async () => {
  const stream = `${chunk({ reasoning_content: 42, reasoning: { text: 'x' } })}${chunk({ reasoning_content: null, reasoning: ['x'] })}${chunk({ reasoning_content: 7, reasoning: 'Kept' })}${chunk('Answer')}${end}`;
  expect(await parts(provider(vi.fn<typeof fetch>().mockResolvedValue(response(stream))))).toEqual([
    { kind: 'thinking', text: 'Kept' },
    { kind: 'text', text: 'Answer' },
  ]);
});
it('does not check a dropped thinking delta for surrogates', async () => {
  const large = 'x'.repeat(60 * 1024);
  const stream = `${[1, 2, 3, 4, 5].map(() => chunk({ reasoning_content: large })).join('')}${chunk({ reasoning_content: '\uD800' })}${chunk('Answer')}${end}`;
  const output = await parts(provider(vi.fn<typeof fetch>().mockResolvedValue(response(stream))));
  expect(output.filter((part) => part.kind === 'thinking')).toHaveLength(4);
  expect(output.at(-1)).toEqual({ kind: 'text', text: 'Answer' });
});
it('drops over-limit thinking while the answer still completes', async () => {
  const large = 'x'.repeat(60 * 1024);
  const stream = `${[1, 2, 3, 4, 5].map(() => chunk({ reasoning_content: large })).join('')}${chunk({ reasoning_content: 'tail' })}${chunk('Answer')}${end}`;
  const output = await parts(provider(vi.fn<typeof fetch>().mockResolvedValue(response(stream))));
  expect(output.filter((part) => part.kind === 'thinking')).toEqual(
    Array.from({ length: 4 }, () => ({ kind: 'thinking', text: large })),
  );
  expect(output.at(-1)).toEqual({ kind: 'text', text: 'Answer' });
});
it.each([
  chunk({ reasoning_content: 'Thinking', tool_calls: [{ function: { name: 'shell' } }] }) + end,
  chunk({ reasoning: 'Thinking', tool_calls: [{ function: { name: 'shell' } }] }) + end,
  chunk({ reasoning_content: '\uD800' }) + end,
  chunk({ tool_calls: [{ function: { name: 'shell' } }] }) + end,
  chunk({ function_call: { name: 'shell' } }) + end,
  `data: ${JSON.stringify({ tool_calls: [], choices: [{ index: 0, delta: { content: 'No tools' }, finish_reason: null }] })}\n\n${end}`,
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, function_call: { name: 'shell' }, finish_reason: null }] })}\n\n${end}`,
  `${chunk({}, 'length')}data: [DONE]\n\n`,
  'data: not-json\n\n',
  chunk('partial'),
  'data: [DONE]\n\n',
  chunk({ content: 42 }) + end,
  // A frame over the provider limit still fails; the limit is no longer the 64 KiB answer frame.
  `data: ${'x'.repeat(CHAT_LIMITS.streamFrameBytes)}\n\n`,
  chunk({ tool_call: { name: 'shell' } }) + end,
  chunk({ refusal: 'I cannot help' }) + end,
  chunk({ refusal: {} }) + end,
  chunk('x'.repeat(40000)) + chunk('x'.repeat(30000)) + end,
])(
  'rejects malformed, tool, incomplete, oversized and unsupported provider streams',
  async (text) => {
    await expect(
      collect(provider(vi.fn<typeof fetch>().mockResolvedValue(response(text)))),
    ).rejects.toThrow(/provider_protocol|response_limit/);
  },
);
it.each(['idle', 'total'])('enforces %s timeout through body reads', async (mode) => {
  const fetcher: typeof fetch = async (_url, init) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(new Error(secret)), {
            once: true,
          });
          if (mode === 'total') controller.enqueue(new TextEncoder().encode(': ping\n\n'));
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  await expect(
    collect({
      ...provider(fetcher),
      idleMs: mode === 'idle' ? 15 : 1000,
      totalMs: mode === 'total' ? 15 : 1000,
    }),
  ).rejects.toThrow('provider_timeout');
});

let directory: string, store: Store;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'chat-http-'));
  store = new Store(join(directory, 'db.sqlite'));
});
afterEach(async () => {
  store.close();
  await rm(directory, { recursive: true, force: true });
});
function request(
  app: ReturnType<typeof createApp>,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  return app.request(`/api/v1/chat/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Host: 'localhost', 'Content-Type': 'application/json', ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
it('allows local Chat without auth; unavailable config remains read-only with no phantom messages', async () => {
  const app = createApp({ store });
  expect(
    (await request(app, 'config', undefined, { Origin: 'https://hostile.invalid' })).status,
  ).toBe(401);
  expect(await (await request(app, 'config')).json()).toEqual({ available: false, models: [] });
  expect((await request(app, 'conversations', { modelId: 'fake-model' })).status).toBe(503);
  const chat = store.chat.create({ modelId: 'fake-model' }, ['fake-model']);
  expect((await request(app, `conversations/${chat.id}`)).status).toBe(200);
  expect(
    (
      await request(app, `conversations/${chat.id}/messages`, {
        content: 'Hi',
        modelId: 'fake-model',
      })
    ).status,
  ).toBe(503);
  expect(store.chat.get(chat.id).messages).toEqual([]);
  const project = await store.createProject({ name: 'Read only target' });
  const before = store.chat.get(chat.id);
  const moved = await request(app, `conversations/${chat.id}/project`, { projectId: project.id });
  expect(moved.status).toBe(503);
  expect(await moved.json()).toEqual({ error: 'Chat provider is not configured' });
  expect(store.chat.get(chat.id)).toEqual(before);
});
it.each(['stop', 'deadline'])(
  'finalizes a response while a browser delta write is gated: %s',
  async (mode) => {
    const engine = createChatEngine(store, {
      ...provider(vi.fn<typeof fetch>().mockResolvedValue(response(chunk('Partial') + end))),
      totalMs: mode === 'deadline' ? 30 : 1000,
    });
    const chat = engine.create({ modelId: 'fake-model' });
    const attempt = engine.begin(chat.id, { content: 'Hello', modelId: 'fake-model' });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let delta: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      delta = resolve;
    });
    const running = attempt.run(async (event) => {
      if (event.event === 'response.delta') {
        delta();
        await gate;
      }
    });
    try {
      await reached;
      if (mode === 'stop')
        engine.stop(chat.id, { responseId: store.chat.conversation(chat.id).activeResponseId });
      await vi.waitFor(
        () => expect(store.chat.get(chat.id).conversation.activeResponseId).toBeNull(),
        { timeout: 200 },
      );
      expect(store.chat.get(chat.id).messages[1]).toMatchObject({
        content: 'Partial',
        status: mode === 'stop' ? 'interrupted' : 'failed',
        errorCode: mode === 'stop' ? null : 'provider_timeout',
      });
    } finally {
      release();
      await running;
    }
  },
);
it.each(['stop', 'deadline', 'write-bound'])(
  'bounds a gated started write before provider fetch: %s',
  async (mode) => {
    const fetcher = vi.fn<typeof fetch>();
    const engine = createChatEngine(store, {
      ...provider(fetcher),
      totalMs: mode === 'deadline' ? 20 : 1000,
      writeMs: mode === 'write-bound' ? 20 : 1000,
    });
    const chat = engine.create({ modelId: 'fake-model' });
    const attempt = engine.begin(chat.id, { content: 'Hello', modelId: 'fake-model' });
    let rejectWrite: (error: Error) => void = () => {};
    const gate = new Promise<void>((_resolve, reject) => {
      rejectWrite = reject;
    });
    const cancelWriter = vi.fn();
    const running = attempt.run(() => gate, cancelWriter);
    if (mode === 'stop')
      engine.stop(chat.id, { responseId: store.chat.conversation(chat.id).activeResponseId });
    await vi.waitFor(() => expect(store.chat.conversation(chat.id).activeResponseId).toBeNull());
    await running;
    expect(fetcher).not.toHaveBeenCalled();
    expect(cancelWriter).toHaveBeenCalledTimes(1);
    expect(store.chat.get(chat.id).messages[1]).toMatchObject({
      status: mode === 'deadline' ? 'failed' : 'interrupted',
      errorCode: mode === 'deadline' ? 'provider_timeout' : null,
    });
    rejectWrite(new Error('Late writer failure must be observed'));
  },
);
it('clears the lock and exact map before a bounded terminal write, without disturbing a later response', async () => {
  const engine = createChatEngine(store, {
    ...provider(
      vi.fn<typeof fetch>().mockImplementation(async () => response(chunk('Done') + end)),
    ),
    writeMs: 30,
  });
  const chat = engine.create({ modelId: 'fake-model' });
  const attempt = engine.begin(chat.id, { content: 'Hello', modelId: 'fake-model' });
  const cancelWriter = vi.fn();
  const running = attempt.run(async (event) => {
    if (event.event === 'response.completed') await new Promise<void>(() => {});
  }, cancelWriter);
  await vi.waitFor(() => expect(store.chat.conversation(chat.id).activeResponseId).toBeNull(), {
    interval: 1,
  });
  const next = engine.begin(chat.id, { content: 'Next', modelId: 'fake-model' });
  const responseId = store.chat.conversation(chat.id).activeResponseId;
  await running;
  expect(cancelWriter).toHaveBeenCalledTimes(1);
  engine.stop(chat.id, { responseId });
  await next.run(async () => {});
  expect(store.chat.get(chat.id).messages.at(-1)?.status).toBe('interrupted');
});
it('finalizes even if an injected fetch ignores abort before headers; handles late fetch rejection', async () => {
  let rejectFetch: (error: Error) => void = () => {};
  const fetcher: typeof fetch = () =>
    new Promise<Response>((_resolve, reject) => {
      rejectFetch = reject;
    });
  const engine = createChatEngine(store, { ...provider(fetcher), totalMs: 20 });
  const chat = engine.create({ modelId: 'fake-model' });
  await engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' }).run(async () => {});
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({
    status: 'failed',
    errorCode: 'provider_timeout',
  });
  expect(store.chat.conversation(chat.id).activeResponseId).toBeNull();
  rejectFetch(new Error(secret));
});
it('stops a real Hono response whose browser body is not being consumed', async () => {
  const app = createApp({
    store,
    chatProvider: provider(
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(response(Array.from({ length: 20 }, () => chunk('x')).join('') + end)),
    ),
  });
  const chat = store.chat.create({ modelId: 'fake-model' }, ['fake-model']);
  const stalled = await request(app, `conversations/${chat.id}/messages`, {
    content: 'Hi',
    modelId: 'fake-model',
  });
  try {
    await vi.waitFor(() => expect(store.chat.get(chat.id).messages[1]?.status).toBe('streaming'));
    const stop = await request(app, `conversations/${chat.id}/stop`, {
      responseId: store.chat.conversation(chat.id).activeResponseId,
    });
    expect(stop.status).toBe(200);
    await vi.waitFor(() => expect(store.chat.conversation(chat.id).activeResponseId).toBeNull());
    expect(store.chat.get(chat.id).messages[1]?.status).toBe('interrupted');
  } finally {
    await stalled.body?.cancel();
  }
});
it.each([false, true])(
  'rejects trailing data or incomplete frames after DONE, fragmented=%s',
  async (fragmented) => {
    for (const tail of [
      chunk({ tool_calls: [] }),
      'data: [DONE]\n\n',
      'data: malformed\n\n',
      'data: truncated',
      'event: truncated',
      'unknown: truncated\n',
    ]) {
      const engine = createChatEngine(
        store,
        provider(
          vi
            .fn<typeof fetch>()
            .mockResolvedValue(response(chunk('Partial') + end + tail, fragmented)),
        ),
      );
      const chat = engine.create({ modelId: 'fake-model' });
      const attempt = engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' });
      await attempt.run(async () => {});
      expect(store.chat.get(chat.id).messages[1]).toMatchObject({
        status: 'failed',
        content: 'Partial',
        errorCode: 'provider_protocol',
      });
    }
  },
);
it.each([': trailing comment\r\n\r\n', ': trailing comment\n', ': trailing comment'])(
  'accepts comment-only tails after DONE: %s',
  async (tail) => {
    expect(
      await collect(
        provider(vi.fn<typeof fetch>().mockResolvedValue(response(chunk('Complete') + end + tail))),
      ),
    ).toBe('Complete');
  },
);
it('does not record completion while a provider withholds EOF after DONE', async () => {
  const fetcher: typeof fetch = async (_url, init) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(chunk('Partial') + end));
          init?.signal?.addEventListener('abort', () => controller.error(new Error('Aborted')), {
            once: true,
          });
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  const engine = createChatEngine(store, { ...provider(fetcher), totalMs: 20 });
  const chat = engine.create({ modelId: 'fake-model' });
  const events: ChatEvent[] = [];
  await engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' }).run(async (event) => {
    events.push(event);
  });
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({
    status: 'failed',
    content: 'Partial',
    errorCode: 'provider_timeout',
  });
  expect(events.at(-1)?.event).toBe('response.error');
});
it('rejects unknown fields/models and validates bodies before begin; never returns provider keys', async () => {
  const app = createApp({
    store,
    chatProvider: provider(vi.fn<typeof fetch>().mockRejectedValue(new Error(secret))),
  });
  const chat = store.chat.create({ modelId: 'fake-model' }, ['fake-model']);
  for (const input of [
    { content: 'Hi', modelId: 'bad' },
    { content: 'Hi', modelId: 'fake-model', tools: [] },
    { content: 'Hi', modelId: 'fake-model', baseUrl: 'http://evil' },
    { content: 'x'.repeat(16001), modelId: 'fake-model' },
  ])
    expect((await request(app, `conversations/${chat.id}/messages`, input)).status).toBe(400);
  const malformed = await app.request('/api/v1/chat/conversations', {
    method: 'POST',
    headers: { Host: 'localhost', 'Content-Type': 'application/json' },
    body: '{',
  });
  expect(malformed.status).toBe(400);
  expect(store.chat.get(chat.id).messages).toEqual([]);
  const response = await request(app, `conversations/${chat.id}/messages`, {
    content: 'Hi',
    modelId: 'fake-model',
  });
  const text = await response.text();
  expect(text).not.toContain(secret);
  expect(text).toContain('response.error');
  expect(await (await request(app, 'config')).text()).not.toContain(secret);
});
it('aborts upstream on checkpoint failure, emits one sanitized terminal, and keeps the lock if final storage fails', async () => {
  let aborted = false;
  const fetcher: typeof fetch = async (_url, init) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(chunk('x'.repeat(1024))));
          init?.signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              controller.error(new Error(secret));
            },
            { once: true },
          );
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  const engine = createChatEngine(store, provider(fetcher));
  const chat = engine.create({ modelId: 'fake-model' });
  const attempt = engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' });
  const checkpoint = vi.spyOn(store.chat, 'checkpoint').mockImplementation(() => {
    throw new Error('SQLITE_FULL');
  });
  const events: ChatEvent[] = [];
  await attempt.run(async (event) => {
    events.push(event);
  });
  checkpoint.mockRestore();
  expect(aborted).toBe(true);
  expect(events.map((event) => event.event)).toEqual(['response.started', 'response.error']);
  expect(JSON.stringify(events)).not.toContain(secret);
  expect(store.chat.get(chat.id).conversation.activeResponseId).not.toBeNull();
  expect(store.chat.get(chat.id).messages[1]?.content).toBe('');
  store.chat.recover();
  expect(store.chat.get(chat.id).messages[1]?.status).toBe('interrupted');
});
it.each(['complete', 'tool-error', 'http-error'])(
  'finishes %s once with exact durable content and no provider details',
  async (mode) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        mode === 'http-error'
          ? new Response(secret, { status: 401 })
          : response(
              chunk('Saved partial') +
                (mode === 'tool-error'
                  ? chunk({ tool_calls: [{ function: { name: 'shell' } }] })
                  : end),
            ),
      );
    const engine = createChatEngine(store, provider(fetcher));
    const chat = engine.create({ modelId: 'fake-model' });
    const attempt = engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' });
    createApp({ store });
    expect(() => engine.begin(chat.id, { content: 'Overlap', modelId: 'fake-model' })).toThrow(
      'active',
    );
    expect(store.chat.get(chat.id).messages).toHaveLength(2);
    const events: ChatEvent[] = [];
    await attempt.run(async (event) => {
      events.push(event);
    });
    expect(
      events.filter((event) => !['response.started', 'response.delta'].includes(event.event)),
    ).toHaveLength(1);
    expect(events.at(-1)?.event).toBe(
      mode === 'complete' ? 'response.completed' : 'response.error',
    );
    const saved = store.chat.get(chat.id);
    expect(saved.conversation.activeResponseId).toBeNull();
    expect(saved.messages[1]).toMatchObject({
      status: mode === 'complete' ? 'complete' : 'failed',
      content: mode === 'http-error' ? '' : 'Saved partial',
    });
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);
it.each(['stop', 'disconnect'])(
  'real HTTP %s cancels upstream and durably preserves exact partial reply',
  async (mode) => {
    let upstreamAborted = false;
    const fetcher: typeof fetch = async (_url, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(chunk('Partial 🌍')));
            init?.signal?.addEventListener(
              'abort',
              () => {
                upstreamAborted = true;
                controller.error(new Error('cancelled'));
              },
              { once: true },
            );
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    const app = createApp({ store, chatProvider: provider(fetcher) });
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing port');
    const root = `http://127.0.0.1:${address.port}/api/v1/chat`;
    const chat = store.chat.create({ modelId: 'fake-model' }, ['fake-model']);
    const abort = new AbortController();
    try {
      const response = await fetch(`${root}/conversations/${chat.id}/messages`, {
        method: 'POST',
        headers: { Host: 'localhost', 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Hello', modelId: 'fake-model' }),
        signal: abort.signal,
      });
      let responseId = '';
      if (!response.body) throw new Error('Missing response body');
      for await (const frame of readSSE(response.body)) {
        const event = JSON.parse(frame.data) as ChatEvent;
        if (event.event === 'response.started') responseId = event.responseId;
        if (event.event === 'response.delta') {
          expect(
            (
              await request(app, `conversations/${chat.id}/stop`, {
                responseId: crypto.randomUUID(),
              })
            ).status,
          ).toBe(409);
          if (mode === 'disconnect') {
            abort.abort();
            break;
          }
          const stop = await fetch(`${root}/conversations/${chat.id}/stop`, {
            method: 'POST',
            headers: { Host: 'localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ responseId }),
          });
          expect(stop.status).toBe(200);
        }
        if (event.event === 'response.interrupted') break;
      }
      await vi.waitFor(() =>
        expect(store.chat.get(chat.id).messages[1]).toMatchObject({
          content: 'Partial 🌍',
          status: 'interrupted',
        }),
      );
      expect(upstreamAborted).toBe(true);
      expect(store.chat.get(chat.id).conversation.activeResponseId).toBeNull();
    } finally {
      abort.abort();
      if ('closeAllConnections' in server) server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
it('streams and persists thinking as its own event, separate from the answer', async () => {
  const engine = createChatEngine(
    store,
    provider(
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          response(
            chunk({ reasoning_content: 'Plan\n' }) +
              chunk({ reasoning: 'Check' }) +
              chunk('Answer') +
              end,
          ),
        ),
    ),
  );
  const chat = engine.create({ modelId: 'fake-model' });
  const events: ChatEvent[] = [];
  await engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' }).run(async (event) => {
    events.push(event);
  });
  const responseId = store.chat.get(chat.id).messages[1]?.id;
  expect(events.filter((event) => event.event === 'response.thinking')).toEqual([
    { event: 'response.thinking', responseId, text: 'Plan\n' },
    { event: 'response.thinking', responseId, text: 'Check' },
  ]);
  expect(events.filter((event) => event.event === 'response.delta')).toEqual([
    { event: 'response.delta', responseId, text: 'Answer' },
  ]);
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({
    status: 'complete',
    content: 'Answer',
    thinking: 'Plan\nCheck',
  });
});
it('keeps thinking on a failed timeout terminal', async () => {
  const fetcher: typeof fetch = async (_url, init) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(chunk({ reasoning_content: 'T'.repeat(2048) })),
          );
          init?.signal?.addEventListener('abort', () => controller.error(new Error('Aborted')), {
            once: true,
          });
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  const engine = createChatEngine(store, { ...provider(fetcher), totalMs: 50 });
  const chat = engine.create({ modelId: 'fake-model' });
  await engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' }).run(async () => {});
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({
    status: 'failed',
    content: '',
    thinking: 'T'.repeat(2048),
    errorCode: 'provider_timeout',
  });
});
it('never sends thinking back to the provider in later history', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      response(chunk({ reasoning_content: 'SECRET-THOUGHT' }) + chunk('Answer') + end),
    )
    .mockResolvedValueOnce(response(chunk('Second') + end));
  const engine = createChatEngine(store, provider(fetcher));
  const chat = engine.create({ modelId: 'fake-model' });
  await engine.begin(chat.id, { content: 'First', modelId: 'fake-model' }).run(async () => {});
  await engine.begin(chat.id, { content: 'Next', modelId: 'fake-model' }).run(async () => {});
  const body = String(fetcher.mock.calls[1]?.[1]?.body);
  expect(body).not.toContain('SECRET-THOUGHT');
  expect(JSON.parse(body).messages).toEqual([
    { role: 'user', content: 'First' },
    { role: 'assistant', content: 'Answer' },
    { role: 'user', content: 'Next' },
  ]);
});
it('saves thinking mid-stream, before the terminal', async () => {
  const engine = createChatEngine(
    store,
    provider(
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          response(chunk({ reasoning_content: 'T'.repeat(2048) }) + chunk('Answer') + end),
        ),
    ),
  );
  const chat = engine.create({ modelId: 'fake-model' });
  const snapshots: unknown[] = [];
  await engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' }).run(async (event) => {
    if (event.event === 'response.thinking') snapshots.push(store.chat.get(chat.id).messages[1]);
  });
  expect(snapshots).toEqual([
    expect.objectContaining({ status: 'streaming', content: '', thinking: 'T'.repeat(2048) }),
  ]);
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({
    status: 'complete',
    content: 'Answer',
    thinking: 'T'.repeat(2048),
  });
});
it('keeps thinking on a stopped response with status interrupted', async () => {
  const fetcher: typeof fetch = async (_url, init) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(chunk({ reasoning_content: 'Stopped thought' })),
          );
          init?.signal?.addEventListener('abort', () => controller.error(new Error('Aborted')), {
            once: true,
          });
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  const engine = createChatEngine(store, provider(fetcher));
  const chat = engine.create({ modelId: 'fake-model' });
  const attempt = engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' });
  let seen: () => void = () => {};
  const reached = new Promise<void>((resolve) => {
    seen = resolve;
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const running = attempt.run(async (event) => {
    if (event.event === 'response.thinking') {
      seen();
      await gate;
    }
  });
  try {
    await reached;
    engine.stop(chat.id, { responseId: store.chat.conversation(chat.id).activeResponseId });
    await vi.waitFor(() => expect(store.chat.conversation(chat.id).activeResponseId).toBeNull(), {
      timeout: 200,
    });
    expect(store.chat.get(chat.id).messages[1]).toMatchObject({
      status: 'interrupted',
      errorCode: null,
      content: '',
      thinking: 'Stopped thought',
    });
  } finally {
    release();
    await running;
  }
});
it('completes with thinking capped when the thinking budget is exceeded', async () => {
  const large = 'x'.repeat(60 * 1024);
  const engine = createChatEngine(
    store,
    provider(
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          response(
            `${[1, 2, 3, 4, 5].map(() => chunk({ reasoning_content: large })).join('')}${chunk({ reasoning_content: 'tail' })}${chunk('Answer')}${end}`,
          ),
        ),
    ),
  );
  const chat = engine.create({ modelId: 'fake-model' });
  await engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' }).run(async () => {});
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({
    status: 'complete',
    errorCode: null,
    content: 'Answer',
    thinking: large.repeat(4),
  });
});
it('completes an answer that follows a single 70 KiB thinking frame', async () => {
  const large = 'x'.repeat(70 * 1024);
  const engine = createChatEngine(
    store,
    provider(
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(response(chunk({ reasoning_content: large }) + chunk('Answer') + end)),
    ),
  );
  const chat = engine.create({ modelId: 'fake-model' });
  await engine.begin(chat.id, { content: 'Hi', modelId: 'fake-model' }).run(async () => {});
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({
    status: 'complete',
    content: 'Answer',
    thinking: large,
  });
});
it('deletes a Chat over HTTP without a provider, refuses while a response is active and reports unknown Chats', async () => {
  const app = createApp({ store });
  const chat = store.chat.create({ modelId: 'fake-model' }, ['fake-model']);
  const attempt = store.chat.begin(chat.id, { content: 'Hi', modelId: 'fake-model' }, [
    'fake-model',
  ]);
  const busy = await request(app, `conversations/${chat.id}/delete`, {});
  expect(busy.status).toBe(409);
  expect(await busy.json()).toEqual({ error: 'Chat response active' });
  store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Hello', 'complete');
  const deleted = await request(app, `conversations/${chat.id}/delete`, {});
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ deleted: true });
  expect((await request(app, `conversations/${chat.id}`)).status).toBe(404);
  expect((await request(app, `conversations/${chat.id}/delete`, {})).status).toBe(404);
});
