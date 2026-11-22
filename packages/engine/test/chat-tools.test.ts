import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import { CHAT_LIMITS, type ChatEvent, chatEventSchema } from '@ai-workspace/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type ChatProvider, chatProviderFromEnv, createChatEngine } from '../src/chat.js';
import {
  type ChatToolDeps,
  createChatTools,
  htmlToText,
  isBlockedAddress,
  webFetch,
} from '../src/chat-tools.js';

const sse = (...chunks: unknown[]) =>
  new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
const delta = (value: unknown, finish: string | null = null) => ({
  choices: [{ index: 0, delta: value, finish_reason: finish }],
});
const call = (index: number, extra: Record<string, unknown>) => ({
  tool_calls: [{ index, ...extra }],
});
const answer = (text: string) => sse(delta({ content: text }), delta({}, 'stop'));
const toolTurn = (...calls: { id: string; name: string; args: string }[]) =>
  sse(
    ...calls.flatMap(({ id, name, args }, index) => {
      const half = Math.ceil(args.length / 2);
      return [
        delta(call(index, { id, type: 'function', function: { name, arguments: '' } })),
        delta(call(index, { function: { arguments: args.slice(0, half) } })),
        delta(call(index, { function: { arguments: args.slice(half) } })),
      ];
    }),
    delta({}, 'tool_calls'),
  );
const provider = (fetcher: typeof fetch, extra: Partial<ChatProvider> = {}): ChatProvider => ({
  baseUrl: 'https://provider.invalid/v1',
  apiKey: 'key',
  models: ['m'],
  fetch: fetcher,
  ...extra,
});
const bodies = (fetcher: ReturnType<typeof vi.fn<typeof fetch>>) =>
  fetcher.mock.calls
    .filter(([url]) => String(url).endsWith('/chat/completions'))
    .map(([, init]) => JSON.parse(String(init?.body)));

let directory: string, store: Store;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'chat-tools-'));
  store = new Store(join(directory, 'db.sqlite'));
});
afterEach(async () => {
  store.close();
  await rm(directory, { recursive: true, force: true });
});
async function turn(config: ChatProvider, setup?: (chatId: string) => void) {
  const engine = createChatEngine(store, config);
  const chat = engine.create({ modelId: 'm' });
  setup?.(chat.id);
  const events: ChatEvent[] = [];
  await engine.begin(chat.id, { content: 'Hi', modelId: 'm' }).run(async (event) => {
    events.push(event);
  });
  return { events, saved: store.chat.get(chat.id).messages[1], chatId: chat.id };
}

it('advertises tools, assembles fragmented calls, runs them and returns the final answer', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(toolTurn({ id: 'call_a', name: 'get_current_time', args: '{}' }))
    .mockResolvedValueOnce(answer('It is now.'));
  const { events, saved } = await turn(provider(fetcher));
  const [first, second] = bodies(fetcher);
  expect(first.tool_choice).toBe('auto');
  expect(first.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual([
    'get_current_time',
    'web_fetch',
  ]);
  expect(second.messages.slice(-2)).toMatchObject([
    {
      role: 'assistant',
      tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'get_current_time', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_a' },
  ]);
  expect(JSON.parse(second.messages.at(-1).content)).toHaveProperty('iso');
  const toolEvents = events.filter((event) => event.event === 'response.tool');
  expect(toolEvents.map((event) => event.call.status)).toEqual(['running', 'ok']);
  for (const event of events) expect(() => chatEventSchema.parse(event)).not.toThrow();
  expect(events.at(-1)?.event).toBe('response.completed');
  expect(saved).toMatchObject({ status: 'complete', content: 'It is now.' });
  expect(saved?.tools).toMatchObject([{ id: 'call_a', name: 'get_current_time', status: 'ok' }]);
});
it('treats a stop finish carrying tool calls as a tool request and joins text across rounds', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      sse(
        delta({ content: 'Checking.' }),
        delta(call(0, { id: 'c', function: { name: 'get_current_time', arguments: '' } })),
        delta({}, 'stop'),
      ),
    )
    .mockResolvedValueOnce(answer('Done.'));
  const { saved } = await turn(provider(fetcher));
  expect(saved?.content).toBe('Checking.\n\nDone.');
  expect(saved?.tools).toHaveLength(1);
  expect(bodies(fetcher)[1].messages.at(-2)).toMatchObject({
    role: 'assistant',
    content: 'Checking.',
  });
});
it('returns an unknown tool and bad arguments to the model as error results', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      toolTurn(
        { id: 'a', name: 'rm_rf', args: '{}' },
        { id: 'b', name: 'web_fetch', args: '{not json' },
      ),
    )
    .mockResolvedValueOnce(answer('Sorry.'));
  const { saved } = await turn(provider(fetcher));
  expect(saved).toMatchObject({ status: 'complete', content: 'Sorry.' });
  expect(saved?.tools).toMatchObject([
    { id: 'a', status: 'error', result: 'Unknown tool: rm_rf' },
    { id: 'b', status: 'error', result: 'Arguments are not valid JSON' },
  ]);
  expect(
    bodies(fetcher)[1].messages.filter((m: { role: string }) => m.role === 'tool'),
  ).toHaveLength(2);
});
it('caps rounds and sends no tools on the final call', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    return body.tool_choice === 'auto'
      ? toolTurn({ id: `c${body.messages.length}`, name: 'get_current_time', args: '{}' })
      : answer('Final.');
  });
  const { saved } = await turn(provider(fetcher));
  const sent = bodies(fetcher);
  expect(sent).toHaveLength(CHAT_LIMITS.toolRounds);
  expect(sent.slice(0, -1).every((body) => body.tool_choice === 'auto')).toBe(true);
  // The final call still lists the tools but forbids calling them.
  expect(sent.at(-1).tools.length).toBeGreaterThan(0);
  expect(sent.at(-1).tool_choice).toBe('none');
  expect(sent[0].tool_choice).toBe('auto');
  expect(saved).toMatchObject({ status: 'complete', content: 'Final.' });
  expect(saved?.tools).toHaveLength(CHAT_LIMITS.toolRounds - 1);
});
it('fails a tool call made on the final, tool_choice none round', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    return toolTurn({ id: `c${body.messages.length}`, name: 'get_current_time', args: '{}' });
  });
  const { saved } = await turn(provider(fetcher));
  expect(bodies(fetcher)).toHaveLength(CHAT_LIMITS.toolRounds);
  expect(saved).toMatchObject({ status: 'failed', errorCode: 'provider_protocol' });
});
it('keeps tool-call ids unique across rounds, including repeated and missing provider ids', async () => {
  const noId = () =>
    sse(
      delta(call(0, { function: { name: 'get_current_time', arguments: '{}' } })),
      delta({}, 'tool_calls'),
    );
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(async () => noId())
    .mockImplementationOnce(async () => noId())
    .mockImplementationOnce(async () =>
      toolTurn({ id: 'call_0', name: 'get_current_time', args: '{}' }),
    )
    .mockImplementationOnce(async () =>
      toolTurn({ id: 'call_0', name: 'get_current_time', args: '{}' }),
    )
    .mockImplementationOnce(async () => answer('Done'));
  const { saved } = await turn(provider(fetcher));
  const ids = saved?.tools.map((tool) => tool.id) ?? [];
  expect(ids).toHaveLength(4);
  expect(new Set(ids).size).toBe(4);
  expect(saved?.status).toBe('complete');
});
it('starts a new call when a different id arrives at the same index', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      sse(
        delta(call(0, { id: 'a', function: { name: 'get_current_time', arguments: '{}' } })),
        delta(call(0, { id: 'b', function: { name: 'get_current_time', arguments: '{}' } })),
        delta({}, 'tool_calls'),
      ),
    )
    .mockResolvedValueOnce(answer('ok'));
  const { saved } = await turn(provider(fetcher));
  expect(saved?.tools.map((tool) => tool.id)).toEqual(['a', 'b']);
  expect(saved?.tools.map((tool) => tool.arguments)).toEqual(['{}', '{}']);
});
it('tolerates a usage-only chunk and a finish chunk without a delta', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      sse(
        delta({ content: 'Hi' }),
        { choices: [{ index: 0, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 1 } },
      ),
    );
  const { saved } = await turn(provider(fetcher));
  expect(saved).toMatchObject({ status: 'complete', content: 'Hi' });
  // Other trailing chunks and a usage chunk with an error are still protocol failures.
  for (const tail of [
    { choices: [] },
    delta({ content: 'late' }),
    { choices: [], usage: {}, error: 'x' },
  ]) {
    const stream = sse(delta({ content: 'Hi' }, 'stop'), tail);
    const result = await turn(provider(vi.fn<typeof fetch>().mockResolvedValue(stream)));
    expect(result.saved).toMatchObject({ status: 'failed', errorCode: 'provider_protocol' });
  }
});
it('shrinks old tool results, then forces a final answer, when the turn budget is exceeded', async () => {
  const limits = CHAT_LIMITS as { turnBytes: number };
  const original = limits.turnBytes;
  const deps: ChatToolDeps = {
    lookup: async () => ['93.184.216.34'],
    request: async () => page('r'.repeat(20_000), 'text/plain'),
  };
  try {
    limits.turnBytes = 30_000;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return body.tool_choice === 'auto'
        ? toolTurn({
            id: `c${body.messages.length}`,
            name: 'web_fetch',
            args: '{"url":"http://a.example/"}',
          })
        : answer('Final.');
    });
    const { saved } = await turn(provider(fetcher, { toolDeps: deps }));
    const sent = bodies(fetcher);
    expect(saved).toMatchObject({ status: 'complete', content: 'Final.' });
    // Two 20 KB results cannot both stay: the older one is replaced by a short note.
    const tools = (sent.at(-1).messages as { role: string; content: string }[]).filter(
      (m) => m.role === 'tool',
    );
    expect(tools[0]?.content).toContain('Result omitted');
    expect(sent.at(-1).tool_choice).toBe('none');
    // When even omitted results cannot fit, the next call is forced to be the final answer.
    limits.turnBytes = 200;
    const forced = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return body.tool_choice === 'auto'
        ? toolTurn({ id: 'c1', name: 'web_fetch', args: '{"url":"http://a.example/"}' })
        : answer('Forced.');
    });
    const second = await turn(provider(forced, { toolDeps: deps }));
    expect(bodies(forced).map((body) => body.tool_choice)).toEqual(['auto', 'none']);
    expect(second.saved).toMatchObject({ status: 'complete', content: 'Forced.' });
  } finally {
    limits.turnBytes = original;
  }
});
it('fails a tool request when no tools were offered', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(toolTurn({ id: 'a', name: 'get_current_time', args: '{}' }));
  const { saved } = await turn(provider(fetcher, { toolsEnabled: false }));
  expect(bodies(fetcher)[0].tools).toBeUndefined();
  expect(saved).toMatchObject({ status: 'failed', errorCode: 'provider_protocol' });
});
it('rejects a tool_calls finish with no calls and legacy function_call', async () => {
  for (const stream of [
    sse(delta({}, 'tool_calls')),
    sse(delta({ function_call: { name: 'x' } }), delta({}, 'stop')),
    sse(
      delta(call(0, { id: 'a', function: { name: 'bad name!', arguments: '{}' } })),
      delta({}, 'tool_calls'),
    ),
  ]) {
    const { saved } = await turn(provider(vi.fn<typeof fetch>().mockResolvedValue(stream)));
    expect(saved).toMatchObject({ status: 'failed', errorCode: 'provider_protocol' });
  }
});
it('offers read_project_memory only inside a project and returns approved notes', async () => {
  const project = await store.createProject({ name: 'P', path: directory });
  const insert = store.sqlite.prepare(
    "INSERT INTO project_memories (id, project_id, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'x', 'x')",
  );
  insert.run('m1', project.id, 'Use pnpm', 'approved');
  insert.run('m2', project.id, 'Secret pending', 'pending');
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(toolTurn({ id: 'm', name: 'read_project_memory', args: '{}' }))
    .mockResolvedValueOnce(answer('ok'));
  const { saved } = await turn(provider(fetcher), (id) =>
    store.chat.move(id, { projectId: project.id }),
  );
  expect(
    bodies(fetcher)[0].tools.map((t: { function: { name: string } }) => t.function.name),
  ).toContain('read_project_memory');
  expect(saved?.tools[0]?.result).toContain('Use pnpm');
  expect(saved?.tools[0]?.result).not.toContain('Secret pending');
  expect(saved?.tools[0]?.result).toContain('untrusted');
  const plain = vi.fn<typeof fetch>().mockResolvedValue(answer('ok'));
  await turn(provider(plain));
  expect(JSON.stringify(bodies(plain)[0].tools)).not.toContain('read_project_memory');
});
it('stop aborts a running tool and saves it as failed, not running', async () => {
  let started: () => void = () => {};
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const deps: ChatToolDeps = {
    lookup: async () => ['93.184.216.34'],
    request: (_target, signal) =>
      new Promise<Response>((_resolve, reject) => {
        started();
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      toolTurn({ id: 'w', name: 'web_fetch', args: '{"url":"https://example.com"}' }),
    );
  const engine = createChatEngine(store, provider(fetcher, { toolDeps: deps }));
  const chat = engine.create({ modelId: 'm' });
  const attempt = engine.begin(chat.id, { content: 'Hi', modelId: 'm' });
  const events: ChatEvent[] = [];
  const done = attempt.run(async (event) => {
    events.push(event);
  });
  await running;
  attempt.abort();
  await done;
  expect(events.at(-1)?.event).toBe('response.interrupted');
  expect(store.chat.get(chat.id).messages[1]?.tools).toMatchObject([
    { id: 'w', status: 'error', result: 'Stopped before it finished.' },
  ]);
});

const env = {
  AI_WORKSPACE_CHAT_BASE_URL: 'https://provider.invalid/v1',
  AI_WORKSPACE_CHAT_API_KEY: 'key',
  AI_WORKSPACE_CHAT_MODELS: 'm',
};
it('reads AI_WORKSPACE_CHAT_TOOLS and AI_WORKSPACE_CHAT_SEARCH_TOOL, failing on invalid values', () => {
  expect(chatProviderFromEnv(env)?.toolsEnabled).toBeUndefined();
  expect(
    chatProviderFromEnv({ ...env, AI_WORKSPACE_CHAT_TOOLS: 'on' })?.toolsEnabled,
  ).toBeUndefined();
  expect(chatProviderFromEnv({ ...env, AI_WORKSPACE_CHAT_TOOLS: 'off' })?.toolsEnabled).toBe(false);
  expect(
    chatProviderFromEnv({ ...env, AI_WORKSPACE_CHAT_SEARCH_TOOL: 'my-search_1' })?.searchTool,
  ).toBe('my-search_1');
  for (const bad of [
    { AI_WORKSPACE_CHAT_TOOLS: 'maybe' },
    { AI_WORKSPACE_CHAT_TOOLS: '' },
    { AI_WORKSPACE_CHAT_SEARCH_TOOL: '../admin' },
    { AI_WORKSPACE_CHAT_SEARCH_TOOL: '' },
    { AI_WORKSPACE_CHAT_SEARCH_TOOL: 'a b' },
  ])
    expect(() => chatProviderFromEnv({ ...env, ...bad })).toThrow(
      'Invalid Chat provider configuration',
    );
});

it.each([
  '127.0.0.1',
  '10.1.2.3',
  '172.16.0.1',
  '172.31.255.255',
  '192.168.1.1',
  '169.254.169.254',
  '100.64.0.1',
  '0.0.0.0',
  '224.0.0.1',
  '255.255.255.255',
  '::',
  '::1',
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '::127.0.0.1',
  'fe80::1',
  'fc00::1',
  'fd12:3456::1',
  'ff02::1',
  '64:ff9b::7f00:1',
  '2002:7f00:1::',
  'not-an-ip',
])('blocks %s', (address) => expect(isBlockedAddress(address)).toBe(true));
it.each([
  '93.184.216.34',
  '8.8.8.8',
  '172.32.0.1',
  '2606:2800:220:1:248:1893:25c8:1946',
  '::ffff:8.8.8.8',
])('allows public %s', (address) => expect(isBlockedAddress(address)).toBe(false));

const page = (body: string, type = 'text/html; charset=utf-8', init: ResponseInit = {}) =>
  new Response(body, { ...init, headers: { 'Content-Type': type, ...(init.headers ?? {}) } });
const signal = () => new AbortController().signal;
it('web_fetch rejects bad URLs and private, loopback or credentialed targets without connecting', async () => {
  const request = vi.fn();
  const lookup = vi.fn(async (host: string) =>
    host === 'internal.example' ? ['10.0.0.5'] : ['93.184.216.34'],
  );
  const deps: ChatToolDeps = { lookup, request };
  for (const url of [
    'ftp://example.com/x',
    'file:///etc/passwd',
    'http://user:pw@example.com/',
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://169.254.169.254/latest/meta-data',
    'http://internal.example/',
    'not a url',
  ])
    await expect(webFetch(url, deps, signal())).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  // One private address among public ones is enough to refuse the host.
  await expect(
    webFetch(
      'http://mixed.example/',
      { ...deps, lookup: async () => ['93.184.216.34', '10.0.0.1'] },
      signal(),
    ),
  ).rejects.toThrow('public');
});
it('web_fetch re-checks every redirect hop and caps redirects at three', async () => {
  const lookup = async (host: string) =>
    host === 'evil.example' ? ['192.168.0.9'] : ['93.184.216.34'];
  const request = vi.fn(async ({ url }: { url: URL }) =>
    url.hostname === 'start.example'
      ? new Response(null, { status: 302, headers: { Location: 'http://evil.example/admin' } })
      : page('secret'),
  );
  await expect(webFetch('http://start.example/', { lookup, request }, signal())).rejects.toThrow(
    'public',
  );
  expect(request).toHaveBeenCalledTimes(1);
  const loop = vi.fn(
    async () => new Response(null, { status: 301, headers: { Location: '/again' } }),
  );
  await expect(
    webFetch('http://start.example/', { lookup, request: loop }, signal()),
  ).rejects.toThrow('redirects');
  expect(loop).toHaveBeenCalledTimes(4);
  const hops = vi.fn(async ({ url }: { url: URL }) =>
    url.pathname === '/'
      ? new Response(null, { status: 307, headers: { Location: '/final' } })
      : page('<p>Arrived</p>'),
  );
  await expect(
    webFetch('http://start.example/', { lookup, request: hops }, signal()),
  ).resolves.toBe('Arrived');
  // The connection goes to the address that was checked.
  expect(hops.mock.calls[0]?.[0]).toMatchObject({ address: '93.184.216.34' });
});
it('web_fetch strips HTML, limits content types and download size', async () => {
  const lookup = async () => ['93.184.216.34'];
  const html =
    '<html><head><title>T</title><style>p{}</style></head><body><script>alert(1)</script><h1>Hello</h1><p>A &amp; B<br>line</p></body></html>';
  await expect(
    webFetch('http://a.example/', { lookup, request: async () => page(html) }, signal()),
  ).resolves.toBe('Hello\nA & B\nline');
  await expect(
    webFetch(
      'http://a.example/',
      { lookup, request: async () => page('{"a":1}', 'application/json') },
      signal(),
    ),
  ).resolves.toBe('{"a":1}');
  await expect(
    webFetch(
      'http://a.example/',
      { lookup, request: async () => page('x', 'image/png') },
      signal(),
    ),
  ).rejects.toThrow('Unsupported');
  await expect(
    webFetch(
      'http://a.example/',
      { lookup, request: async () => page('no', 'text/plain', { status: 404 }) },
      signal(),
    ),
  ).rejects.toThrow('404');
  const big = await webFetch(
    'http://a.example/',
    { lookup, request: async () => page('y'.repeat(3 * 1024 * 1024), 'text/plain') },
    signal(),
  );
  expect(big.length).toBe(1024 * 1024);
});
it('web_fetch tool results are labelled external and clipped to the result limit', async () => {
  const [, , fetchTool] = createChatTools({
    baseUrl: 'https://provider.invalid/v1',
    apiKey: 'key',
    deps: {
      lookup: async () => ['93.184.216.34'],
      request: async () => page('z'.repeat(200_000), 'text/plain'),
    },
  });
  const result = await fetchTool?.run(
    { url: 'http://a.example/' },
    { projectId: null, approvedMemories: () => [] },
    signal(),
  );
  expect(result).toContain('untrusted');
  expect(Buffer.byteLength(result ?? '')).toBeLessThanOrEqual(CHAT_LIMITS.toolResultBytes);
});

it('web_search posts to the LiteLLM search tool with the provider key and formats results', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({
      object: 'search',
      results: [
        { title: 'One', url: 'https://one.example/', snippet: 'First hit', date: '2026-01-02' },
        { title: 'Two', url: 'https://two.example/', snippet: '' },
        { title: 'No url' },
      ],
    }),
  );
  const tools = createChatTools({
    baseUrl: 'https://provider.invalid/v1',
    apiKey: 'key',
    searchTool: 'my search/1',
    deps: { fetch: fetcher },
  });
  const search = tools.find((tool) => tool.name === 'web_search');
  const result = await search?.run(
    { query: 'cats', max_results: 50 },
    { projectId: null, approvedMemories: () => [] },
    signal(),
  );
  const [url, init] = fetcher.mock.calls[0] ?? [];
  expect(url).toBe('https://provider.invalid/v1/search/my%20search%2F1');
  expect(init?.method).toBe('POST');
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer key');
  expect(JSON.parse(String(init?.body))).toEqual({ query: 'cats', max_results: 10 });
  expect(result).toContain('1. One\n   https://one.example/ (2026-01-02)\n   First hit');
  expect(result).toContain('2. Two');
  expect(result).not.toContain('No url');
  expect(tools.map((tool) => tool.name)).toContain('web_search');
  expect(
    createChatTools({ baseUrl: 'https://provider.invalid/v1', apiKey: 'key' }).map(
      (tool) => tool.name,
    ),
  ).not.toContain('web_search');
  await search?.run({ query: 'cats' }, { projectId: null, approvedMemories: () => [] }, signal());
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).max_results).toBe(5);
});
it('web_search failures become tool errors', async () => {
  const tools = createChatTools({
    baseUrl: 'https://provider.invalid/v1',
    apiKey: 'key',
    searchTool: 's',
    deps: { fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response('no', { status: 500 })) },
  });
  await expect(
    tools
      .find((tool) => tool.name === 'web_search')
      ?.run({ query: 'x' }, { projectId: null, approvedMemories: () => [] }, signal()),
  ).rejects.toThrow('status 500');
});

it('web_fetch tries each checked address in turn and still refuses a host with any private one', async () => {
  const request = vi.fn(async ({ address }: { address: string }) => {
    if (address === '93.184.216.34') throw new Error('connect refused');
    return page('ok', 'text/plain');
  });
  const lookup = async () => ['93.184.216.34', '93.184.216.35'];
  await expect(webFetch('http://a.example/', { lookup, request }, signal())).resolves.toBe('ok');
  expect(request.mock.calls.map(([target]) => target.address)).toEqual([
    '93.184.216.34',
    '93.184.216.35',
  ]);
  await expect(
    webFetch(
      'http://a.example/',
      {
        lookup,
        request: async () => {
          throw new Error('x');
        },
      },
      signal(),
    ),
  ).rejects.toThrow('Fetch failed');
});
it('web_fetch returns an error for a content encoding it did not ask for', async () => {
  const request = async () =>
    page('garbage', 'text/plain', { headers: { 'Content-Encoding': 'gzip' } });
  await expect(
    webFetch('http://a.example/', { lookup: async () => ['93.184.216.34'], request }, signal()),
  ).rejects.toThrow('content encoding');
  await expect(
    webFetch(
      'http://a.example/',
      {
        lookup: async () => ['93.184.216.34'],
        request: async () =>
          page('fine', 'text/plain', { headers: { 'Content-Encoding': 'identity' } }),
      },
      signal(),
    ),
  ).resolves.toBe('fine');
});
it.each([
  '64:ff9b:1::1',
  '64:ff9b:1:ffff::1',
  '192.88.99.1',
  '::ffff:0:7f00:1',
  '::ffff:0:127.0.0.1',
  '::ffff:0:10.0.0.1',
])('blocks translated and anycast form %s', (address) =>
  expect(isBlockedAddress(address)).toBe(true),
);
it('allows a public IPv4-translated address', () =>
  expect(isBlockedAddress('::ffff:0:8.8.8.8')).toBe(false));
it.each([
  '<script '.repeat(131_072),
  '<!--'.repeat(262_144),
  '<'.repeat(1024 * 1024),
  '<a'.repeat(524_288),
  '<script>'.repeat(131_072),
  '<p '.repeat(349_525),
  '<!-- -->'.repeat(131_072),
])('htmlToText stays linear on 1 MiB adversarial input', (input) => {
  const started = performance.now();
  htmlToText(input);
  expect(performance.now() - started).toBeLessThan(200);
});
it('htmlToText keeps visible text around dropped blocks and unclosed openers', () => {
  expect(htmlToText('a <b>b</b> < c <!-- x --> d <script>x</script>e')).toBe('a b < c d e');
  expect(htmlToText('keep<script>never closed')).toBe('keep');
  expect(htmlToText('keep<!-- never closed')).toBe('keep');
  expect(htmlToText('<STYLE>p{}</STYLE><P>Up</P>Two')).toBe('Up\nTwo');
});
