import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import type {
  LiveAgent,
  LiveModelList,
  LiveRuntimeStatus,
  LiveTurnOptions,
  LiveTurnResult,
} from '@ai-workspace/runtimes';
import type { AgentEvent } from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentHost } from '../src/agent.js';
import { createApp } from '../src/index.js';

type Script = (options: LiveTurnOptions) => Promise<LiveTurnResult>;
const available: LiveRuntimeStatus[] = [
  { runtime: 'codex', available: true, version: '1', detail: 'Signed in' },
  { runtime: 'claude', available: false, version: '2', detail: 'Run `claude` and log in first' },
];

describe('live session agents', () => {
  let directory: string;
  let store: Store;
  let script: Script;
  let turns: LiveTurnOptions[];
  let closed: number;
  let listModels: (runtime: string) => Promise<LiveModelList>;
  let listed: string[];
  let host: ReturnType<typeof createAgentHost>;
  let app: ReturnType<typeof createApp>;
  const request = (path: string, body?: unknown) =>
    app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Host: 'localhost',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(check()).toBe(true);
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-agent-'));
    store = new Store(join(directory, 'db.sqlite'));
    turns = [];
    closed = 0;
    listed = [];
    listModels = async () => ({ defaultModel: null, models: [] });
    script = async () => ({ status: 'completed', error: null });
    const fake = (): LiveAgent => ({
      turn: (options) => {
        turns.push(options);
        return script(options);
      },
      close: async () => {
        closed++;
      },
    });
    host = createAgentHost({
      store,
      scratchRoot: join(directory, 'scratch'),
      createAgent: fake,
      probe: async () => available,
      listModels: (runtime) => {
        listed.push(runtime);
        return listModels(runtime);
      },
      flushMs: 10,
    });
    app = createApp({ store, agentHost: host });
  });
  afterEach(async () => {
    await host.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function session(path: string | null = null, title = 'New session') {
    const project = await store.createProject({
      name: 'Lab',
      path,
      instructions: 'Prefer small diffs.',
    });
    return store.createSession({ projectId: project.id, title });
  }

  it('streams a turn, waits for an exact inline decision, and closes it durably', async () => {
    const owned = await session();
    const events: AgentEvent[] = [];
    host.subscribe(owned.id, (event) => events.push(event));
    let decision: string | undefined;
    script = async ({ handlers, signal }) => {
      handlers.thread('thread-1', 'model-a');
      handlers.item({ key: 'm1', kind: 'assistant', status: 'running', text: '' });
      handlers.delta('m1', 'assistant', 'Hello ');
      handlers.delta('m1', 'assistant', 'there');
      handlers.item({ key: 'c1', kind: 'command', status: 'running', text: 'touch a.txt' });
      decision = await handlers.approval(
        { key: 'c1', action: 'command', title: 'Run a command', detail: 'touch a.txt' },
        signal,
      );
      handlers.delta('c1', 'command', 'ok\n');
      handlers.item({
        key: 'c1',
        kind: 'command',
        status: 'complete',
        text: 'touch a.txt',
        data: { exitCode: 0 },
      });
      handlers.item({ key: 'm1', kind: 'assistant', status: 'complete', text: '' });
      handlers.item({ key: 'r1', kind: 'reasoning', status: 'complete', text: '' });
      return { status: 'completed', error: null };
    };
    const sent = await request(`/api/v1/sessions/${owned.id}/agent/messages`, {
      text: 'Create a.txt in the root\nand report back',
      runtime: 'codex',
    });
    expect(sent.status).toBe(202);
    expect(await sent.json()).toMatchObject({
      title: 'Create a.txt in the root',
      session: { status: 'running' },
    });
    await until(() => store.agent.session(owned.id).status === 'awaiting');
    const approval = store.agent.items(owned.id).find((item) => item.kind === 'approval');
    expect(approval).toMatchObject({
      status: 'pending',
      text: 'Run a command',
      detail: 'touch a.txt',
    });
    expect(store.state().agents).toEqual([
      expect.objectContaining({
        sessionId: owned.id,
        status: 'awaiting',
        pendingApprovals: 1,
        turns: 1,
      }),
    ]);
    const decided = await request(`/api/v1/sessions/${owned.id}/agent/approvals/${approval?.id}`, {
      decision: 'approve',
    });
    expect(decided.status).toBe(200);
    await until(() => store.agent.session(owned.id).status === 'idle');
    expect(decision).toBe('approve');
    const items = store.agent.items(owned.id);
    expect(items.map((item) => [item.kind, item.status, item.text, item.detail])).toEqual([
      ['user', 'complete', 'Create a.txt in the root\nand report back', null],
      ['assistant', 'complete', 'Hello there', null],
      ['command', 'complete', 'touch a.txt', 'ok\n'],
      ['approval', 'approved', 'Run a command', 'touch a.txt'],
    ]);
    expect(store.agent.session(owned.id)).toMatchObject({
      threadId: 'thread-1',
      model: 'model-a',
      runtime: 'codex',
    });
    expect(store.state().sessions[0]?.title).toBe('Create a.txt in the root');
    expect(events.some((event) => event.type === 'delta' && event.text === 'there')).toBe(true);
    expect(events.at(-1)?.type).toBe('snapshot');
    expect(store.state().activity.map((item) => item.type)).toEqual(
      expect.arrayContaining([
        'agent.turn.started',
        'agent.approval.requested',
        'agent.turn.completed',
      ]),
    );
    // A decided request cannot be decided again.
    expect(
      (
        await request(`/api/v1/sessions/${owned.id}/agent/approvals/${approval?.id}`, {
          decision: 'deny',
        })
      ).status,
    ).toBe(409);
  });

  it('runs in the project directory with saved instructions and resumes the native thread', async () => {
    const owned = await session(directory, 'Named');
    script = async ({ handlers }) => {
      handlers.thread('thread-9', null);
      return { status: 'completed', error: null };
    };
    await host.send(owned.id, { text: 'one', runtime: 'codex', permission: 'auto' });
    await until(() => store.agent.session(owned.id).status === 'idle');
    await host.send(owned.id, { text: 'two' });
    await until(() => turns.length === 2 && store.agent.session(owned.id).status === 'idle');
    expect(
      turns.map((turn) => [turn.cwd, turn.threadId, turn.permission, turn.instructions]),
    ).toEqual([
      [directory, null, 'auto', 'Prefer small diffs.'],
      [directory, 'thread-9', 'auto', 'Prefer small diffs.'],
    ]);
    expect(store.state().sessions[0]?.title).toBe('Named');
    // A native thread is bound to the runtime that created it.
    expect(() =>
      store.agent.beginTurn(owned.id, { text: 'three', runtime: 'claude', permission: 'ask' }),
    ).toThrow(expect.objectContaining({ status: 409 }));
  });

  it('gives directory-free projects a private scratch folder', async () => {
    const owned = await session();
    await host.send(owned.id, { text: 'hi', runtime: 'codex' });
    await until(() => store.agent.session(owned.id).status === 'idle');
    expect(turns[0]?.cwd).toBe(join(directory, 'scratch', owned.id));
    expect((await stat(turns[0]?.cwd ?? '')).isDirectory()).toBe(true);
  });

  it('Stop expires a pending decision and interrupts the turn', async () => {
    const owned = await session();
    let resolved: string | undefined;
    script = async ({ handlers, signal }) => {
      handlers.item({ key: 'w', kind: 'fileChange', status: 'running', text: 'a.txt' });
      resolved = await handlers.approval(
        { key: 'w', action: 'fileChange', title: 'Apply file changes', detail: '+a' },
        signal,
      );
      return { status: signal.aborted ? 'interrupted' : 'completed', error: null };
    };
    await host.send(owned.id, { text: 'edit', runtime: 'codex' });
    await until(() => store.agent.session(owned.id).status === 'awaiting');
    expect(
      (await request(`/api/v1/sessions/${owned.id}/agent/messages`, { text: 'again' })).status,
    ).toBe(409);
    expect((await request(`/api/v1/sessions/${owned.id}/agent/stop`, {})).status).toBe(200);
    await until(() => store.agent.session(owned.id).status === 'idle');
    expect(resolved).toBe('deny');
    expect(store.agent.items(owned.id).map((item) => [item.kind, item.status])).toEqual([
      ['user', 'complete'],
      ['fileChange', 'interrupted'],
      ['approval', 'expired'],
    ]);
    expect((await request(`/api/v1/sessions/${owned.id}/agent/stop`, {})).status).toBe(409);
  });

  it('records runtime failures as a visible notice and an idle session', async () => {
    const owned = await session();
    script = async () => ({ status: 'failed', error: 'Codex exited unexpectedly' });
    await host.send(owned.id, { text: 'hi', runtime: 'codex' });
    await until(() => store.agent.session(owned.id).status === 'idle');
    expect(store.agent.session(owned.id).lastError).toBe('Codex exited unexpectedly');
    expect(store.agent.items(owned.id).at(-1)).toMatchObject({
      kind: 'notice',
      status: 'failed',
      text: 'Codex exited unexpectedly',
    });
  });

  it('rejects unavailable runtimes, invalid input and unknown sessions', async () => {
    const owned = await session();
    const unavailable = await request(`/api/v1/sessions/${owned.id}/agent/messages`, {
      text: 'hi',
      runtime: 'claude',
    });
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json()).error).toContain('log in');
    expect(
      (await request(`/api/v1/sessions/${owned.id}/agent/messages`, { text: '   ' })).status,
    ).toBe(400);
    expect(
      (await request(`/api/v1/sessions/${owned.id}/agent/messages`, { text: 'hi', tools: true }))
        .status,
    ).toBe(400);
    expect(
      (await request('/api/v1/sessions/00000000-0000-4000-8000-000000000000/agent')).status,
    ).toBe(404);
    expect(
      (await request('/api/v1/sessions/00000000-0000-4000-8000-000000000000/agent/events')).status,
    ).toBe(404);
    expect(store.agent.items(owned.id)).toEqual([]);
    expect(await (await request('/api/v1/agent/runtimes')).json()).toEqual({ runtimes: available });
  });

  it('lists runtime models, caches them, refreshes on request and falls back without caching', async () => {
    listModels = async () => ({
      defaultModel: 'gpt-x',
      models: [
        {
          id: 'gpt-x',
          label: 'GPT X',
          description: 'Workhorse',
          resolves: null,
          efforts: ['low', 'ultra'],
          defaultEffort: 'ultra',
        },
      ],
    });
    const first = await (await request('/api/v1/agent/runtimes/codex/models')).json();
    expect(first).toMatchObject({
      runtime: 'codex',
      source: 'runtime',
      defaultModel: 'gpt-x',
      error: null,
      // Effort levels an agent file cannot store are never offered.
      models: [{ id: 'gpt-x', efforts: ['low'], defaultEffort: null }],
    });
    await request('/api/v1/agent/runtimes/codex/models');
    expect(listed).toEqual(['codex']);
    await request('/api/v1/agent/runtimes/codex/models?refresh=1');
    expect(listed).toEqual(['codex', 'codex']);

    listModels = async () => {
      throw new Error('Claude Code not found');
    };
    const fallback = await (await request('/api/v1/agent/runtimes/claude/models')).json();
    expect(fallback).toMatchObject({
      runtime: 'claude',
      source: 'fallback',
      error: 'Claude Code not found',
    });
    expect(fallback.models.map((model: { id: string }) => model.id)).toContain('claude-opus-5-5');
    await request('/api/v1/agent/runtimes/claude/models');
    expect(listed).toEqual(['codex', 'codex', 'claude', 'claude']);

    expect((await request('/api/v1/agent/runtimes/unknown/models')).status).toBe(404);
    const opencode = await (await request('/api/v1/agent/runtimes/opencode/models')).json();
    expect(opencode).toMatchObject({ runtime: 'opencode', source: 'fallback' });
    expect(opencode.models).toEqual([]);
  });

  it('streams a snapshot first over SSE', async () => {
    const owned = await session();
    const controller = new AbortController();
    const response = await app.request(`/api/v1/sessions/${owned.id}/agent/events`, {
      headers: { Host: 'localhost' },
      signal: controller.signal,
    });
    const reader = response.body?.getReader();
    const first = new TextDecoder().decode((await reader?.read())?.value);
    expect(first).toContain('event: agent');
    expect(JSON.parse(first.split('data: ')[1] ?? '')).toMatchObject({
      type: 'snapshot',
      items: [],
    });
    controller.abort();
    await reader?.cancel().catch(() => {});
    await settle();
  });

  it('closes idle runtimes and restarted engines leave nothing looking live', async () => {
    const owned = await session();
    let release!: () => void;
    script = ({ handlers }) =>
      new Promise((resolve) => {
        handlers.item({ key: 'm', kind: 'assistant', status: 'running', text: 'partial' });
        void handlers.approval(
          { key: 'x', action: 'tool', title: 'Use WebFetch', detail: null },
          new AbortController().signal,
        );
        release = () => resolve({ status: 'completed', error: null });
      });
    await host.send(owned.id, { text: 'hi', runtime: 'codex' });
    await until(() => store.agent.session(owned.id).status === 'awaiting');
    // Simulate an engine restart: the store is recovered without the live host.
    store.agent.recover();
    expect(store.agent.session(owned.id)).toMatchObject({
      status: 'idle',
      lastError: expect.stringContaining('restarted'),
    });
    expect(store.agent.items(owned.id).map((item) => item.status)).toEqual([
      'complete',
      'interrupted',
      'expired',
    ]);
    release();
    await settle();
    await host.close();
    expect(closed).toBe(1);
  });

  it('records Codex thread totals as per-turn deltas, a Claude turn as is, and nothing without usage', async () => {
    const owned = await session();
    const total = (input: number, output: number) =>
      ({ scope: 'thread', input, output, cacheRead: 0, cacheWrite: 0 }) as const;
    const queue: LiveTurnResult[] = [
      { status: 'completed', error: null, usage: total(100, 10) },
      { status: 'completed', error: null, usage: total(250, 40) },
      { status: 'interrupted', error: null },
    ];
    script = async ({ handlers }) => {
      handlers.thread('thread-1', null);
      return queue.shift() ?? { status: 'completed', error: null };
    };
    for (const text of ['one', 'two', 'three']) {
      await host.send(owned.id, { text, runtime: 'codex' });
      await until(() => store.agent.session(owned.id).status === 'idle');
      await settle();
    }
    const rows = store.state().tokenUsage ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: owned.id,
      runtime: 'codex',
      input: 250,
      output: 40,
    });
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM agent_token_usage').get()).toEqual({
      n: 2,
    });
  });
});
