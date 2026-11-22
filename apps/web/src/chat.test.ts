import { randomUUID } from 'node:crypto';
import { type ChatEvent, readSSE } from '@ai-workspace/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { createApi } from './api';

afterEach(() => vi.unstubAllGlobals());
const id = randomUUID(),
  responseId = randomUUID(),
  userId = randomUUID();
const message = {
  id: responseId,
  conversationId: id,
  sequence: 2,
  role: 'assistant' as const,
  status: 'streaming' as const,
  content: '',
  thinking: '',
  tools: [],
  modelId: 'fake-model',
  errorCode: null,
  createdAt: '',
  updatedAt: '',
};
const start: ChatEvent = {
  event: 'response.started',
  responseId,
  conversation: {
    id,
    projectId: null,
    title: 'Hello',
    modelId: 'fake-model',
    activeResponseId: responseId,
    createdAt: '',
    updatedAt: '',
  },
  userMessage: {
    ...message,
    id: userId,
    sequence: 1,
    role: 'user',
    status: 'complete',
    content: 'Hi',
  },
  assistantMessage: message,
};
const terminal: ChatEvent = {
  event: 'response.completed',
  responseId,
  message: { ...message, status: 'complete', content: 'Hello 🌍' },
};
function stream(events: ChatEvent[]) {
  const text = events
    .map((event) => `event: ${event.event}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`)
    .join('');
  return new Response(text, { headers: { 'Content-Type': 'text/event-stream' } });
}
it('parses UTF8 splits, comments and multiline data, bounding incomplete frames', async () => {
  const bytes = new TextEncoder().encode(
    ': comment\r\nevent: example\r\ndata: 🌍\r\ndata: next\r\n\r\n',
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const frames = [];
  for await (const frame of readSSE(body)) frames.push(frame);
  expect(frames).toEqual([{ event: 'example', data: '🌍\nnext' }]);
  const oversized = new Response(`data: ${'x'.repeat(70000)}`).body;
  if (!oversized) throw new Error('Missing test stream');
  await expect(
    (async () => {
      for await (const _frame of readSSE(oversized)) {
      }
    })(),
  ).rejects.toThrow('limit');
});
it('validates response identity, terminal contracts and EOF without retrying', async () => {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  const bad = [
    [start],
    [start, { event: 'response.delta', responseId: randomUUID(), text: 'Stale' }],
    [start, { ...terminal, message: { ...terminal.message, conversationId: randomUUID() } }],
    [start, terminal, terminal],
    [terminal],
  ];
  for (const events of bad) {
    fetcher.mockResolvedValueOnce(stream(events as ChatEvent[]));
    await expect(
      createApi().sendChat(id, 'Hi', 'fake-model', new AbortController().signal, () => {}),
    ).rejects.toThrow();
  }
  expect(fetcher).toHaveBeenCalledTimes(bad.length);
});
it('uses a single local POST without Authorization, with bounded validated deltas and caller cancellation', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      stream([start, { event: 'response.delta', responseId, text: 'Hello 🌍' }, terminal]),
    );
  vi.stubGlobal('fetch', fetcher);
  const signal = new AbortController().signal,
    received: ChatEvent[] = [];
  await createApi().sendChat(id, 'Hi', 'fake-model', signal, (event) => received.push(event));
  expect(received).toHaveLength(3);
  expect(fetcher).toHaveBeenCalledWith(
    `/api/v1/chat/conversations/${id}/messages`,
    expect.objectContaining({
      method: 'POST',
      signal,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
    }),
  );
});

it('bounds thinking on its own budget, separate from the answer output limit', async () => {
  const thinking = (text: string): ChatEvent => ({ event: 'response.thinking', responseId, text });
  const delta = (text: string): ChatEvent => ({ event: 'response.delta', responseId, text });
  const large = 'x'.repeat(40 * 1024);
  const answered = stream([
    start,
    thinking(large),
    thinking(large),
    thinking(large),
    delta('y'.repeat(60 * 1024)),
    { ...terminal, message: { ...message, status: 'complete', content: 'y'.repeat(60 * 1024) } },
  ]);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(answered));
  const received: ChatEvent[] = [];
  await createApi().sendChat(id, 'Hi', 'fake-model', new AbortController().signal, (event) =>
    received.push(event),
  );
  expect(received.filter((event) => event.event === 'response.thinking')).toHaveLength(3);
  const overBudget = [start, ...Array.from({ length: 7 }, () => thinking(large))];
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>().mockResolvedValue(stream(overBudget as ChatEvent[])),
  );
  await expect(
    createApi().sendChat(id, 'Hi', 'fake-model', new AbortController().signal, () => {}),
  ).rejects.toThrow('Response limit');
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>().mockResolvedValue(stream([start, thinking('x'.repeat(256 * 1024 + 1))])),
  );
  await expect(
    createApi().sendChat(id, 'Hi', 'fake-model', new AbortController().signal, () => {}),
  ).rejects.toThrow();
});
it('parses a completed terminal whose escaped thinking alone exceeds the old 512 KiB frame', async () => {
  const thoughts = '\n'.repeat(256 * 1024);
  const completed: ChatEvent = {
    event: 'response.completed',
    responseId,
    message: { ...message, status: 'complete', content: 'Answer', thinking: thoughts },
  };
  expect(JSON.stringify(completed).length).toBeGreaterThan(512 * 1024);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(stream([start, completed])));
  const received: ChatEvent[] = [];
  await createApi().sendChat(id, 'Hi', 'fake-model', new AbortController().signal, (event) =>
    received.push(event),
  );
  expect(received.at(-1)).toEqual(completed);
});
it.each(['response.error', 'response.interrupted'] as const)(
  'delivers %s as a terminal status without retrying the message',
  async (event) => {
    const end: ChatEvent = {
      event,
      responseId,
      message: {
        ...message,
        status: event === 'response.error' ? 'failed' : 'interrupted',
        content: 'Saved partial reply',
        errorCode: event === 'response.error' ? 'provider_unavailable' : null,
      },
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(stream([start, end]));
    vi.stubGlobal('fetch', fetcher);
    const received: ChatEvent[] = [];
    await createApi().sendChat(id, 'Hi', 'fake-model', new AbortController().signal, (event) =>
      received.push(event),
    );
    expect(received).toEqual([start, end]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);
it('accepts tool events for the active response and rejects them for another', async () => {
  const call = {
    id: 'call_1',
    name: 'get_current_time',
    arguments: '{}',
    status: 'running' as const,
    result: '',
  };
  const received: ChatEvent[] = [];
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        stream([
          start,
          { event: 'response.tool', responseId, call },
          { event: 'response.tool', responseId, call: { ...call, status: 'ok', result: 'now' } },
          terminal,
        ]),
      ),
  );
  await createApi().sendChat(id, 'Hi', 'fake-model', new AbortController().signal, (event) =>
    received.push(event),
  );
  expect(received.filter((event) => event.event === 'response.tool')).toHaveLength(2);
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        stream([start, { event: 'response.tool', responseId: randomUUID(), call }, terminal]),
      ),
  );
  await expect(
    createApi().sendChat(id, 'Hi', 'fake-model', new AbortController().signal, () => {}),
  ).rejects.toThrow();
});
