import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CLAUDE_DELEGATION_TOOLS,
  claudeModelList,
  claudeSessionOptions,
  claudeTokenUsage,
  codexDynamicTools,
  codexTokenUsage,
  createCodexLiveAgent,
  type LiveItemUpdate,
  type LiveTool,
  type LiveTurnOptions,
  listCodexModels,
} from '../src/index.js';

const fake = new URL('./fake-codex-live.mjs', import.meta.url).pathname;
const report: LiveTool = {
  name: 'task_report',
  description: 'Report.',
  input: z.object({ kind: z.enum(['status', 'finding']), body: z.string().min(1) }),
  call: async (args) => ({ text: `got ${String(args.kind)}:${String(args.body)}` }),
};

describe('workspace tools on live sessions', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-live-'));
  });
  afterEach(async () => {
    delete process.env.FAKE_CODEX_TOOL;
    delete process.env.FAKE_CODEX_ARGS;
    delete process.env.FAKE_CODEX_LOG;
    delete process.env.FAKE_CODEX_USAGE;
    delete process.env.FAKE_CODEX_MCP;
    await rm(directory, { recursive: true, force: true });
  });
  let turns = 0;
  async function turn(options: Partial<LiveTurnOptions>) {
    const logFile = join(directory, `log-${++turns}.jsonl`);
    process.env.FAKE_CODEX_LOG = logFile;
    const agent = createCodexLiveAgent(fake);
    const items: LiveItemUpdate[] = [];
    const result = await agent.turn({
      cwd: directory,
      text: 'go',
      permission: 'ask',
      threadId: null,
      instructions: '',
      signal: new AbortController().signal,
      handlers: {
        thread: () => {},
        item: (item) => items.push(item),
        delta: () => {},
        approval: async () => 'deny',
      },
      ...options,
    });
    await agent.close();
    const log = (await readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            method?: string;
            params?: Record<string, unknown>;
            result?: unknown;
          },
      );
    return { result, items, log };
  }

  it('offers Codex dynamic tools on a non-ephemeral thread with subagents disabled', async () => {
    const { result, items, log } = await turn({
      tools: [report],
      restrictions: { readOnly: false },
      model: 'gpt-x',
      effort: 'low',
    });
    expect(result).toEqual({ status: 'completed', error: null });
    expect(log.find((m) => m.method === 'initialize')?.params).toMatchObject({
      capabilities: { experimentalApi: true },
    });
    const start = log.find((m) => m.method === 'thread/start')?.params;
    expect(start).toMatchObject({
      model: 'gpt-x',
      config: { agents: { enabled: false } },
      approvalPolicy: 'on-request',
      dynamicTools: [
        {
          type: 'function',
          name: 'task_report',
          inputSchema: { type: 'object', required: ['kind', 'body'] },
        },
      ],
    });
    expect(start).not.toHaveProperty('ephemeral');
    expect(log.find((m) => m.method === 'turn/start')?.params).toMatchObject({
      model: 'gpt-x',
      effort: 'low',
    });
    expect(log.find((m) => m.method === undefined && m.result)?.result).toEqual({
      contentItems: [{ type: 'inputText', text: 'got finding:x' }],
      success: true,
    });
    expect(items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'tool said got finding:x (true)',
    });
  });

  it('reports Codex thread totals, keeping an update that arrives after the turn ended', async () => {
    const total = (input: number, cached: number, output: number) => ({
      inputTokens: input,
      cachedInputTokens: cached,
      outputTokens: output,
      reasoningOutputTokens: 5,
      totalTokens: input + output,
    });
    process.env.FAKE_CODEX_USAGE = JSON.stringify([
      { before: total(100, 40, 10), child: total(9000, 0, 9000), after: total(130, 50, 12) },
      { before: total(200, 80, 30) },
    ]);
    process.env.FAKE_CODEX_LOG = join(directory, 'usage.jsonl');
    const agent = createCodexLiveAgent(fake);
    const run = () =>
      agent.turn({
        cwd: directory,
        text: 'go',
        permission: 'ask',
        threadId: null,
        instructions: '',
        tools: [report],
        signal: new AbortController().signal,
        handlers: {
          thread: () => {},
          item: () => {},
          delta: () => {},
          approval: async () => 'deny',
        },
      });
    const first = await run();
    const second = await run();
    await agent.close();
    // A child thread's update (9000) never replaces the session thread's total. The late update
    // (130/50/12) is not in the first result; the second turn's total includes it.
    expect(first.usage).toEqual({
      scope: 'thread',
      input: 60,
      output: 10,
      cacheRead: 40,
      cacheWrite: 0,
    });
    expect(second.usage).toEqual({
      scope: 'thread',
      input: 120,
      output: 30,
      cacheRead: 80,
      cacheWrite: 0,
    });
  });

  it('normalizes usage: cached tokens sit inside Codex input, reasoning inside output', () => {
    expect(
      codexTokenUsage({
        inputTokens: 1000,
        cachedInputTokens: 600,
        cacheWriteInputTokens: 100,
        outputTokens: 50,
        reasoningOutputTokens: 30,
        totalTokens: 1050,
      }),
    ).toEqual({ scope: 'thread', input: 300, output: 50, cacheRead: 600, cacheWrite: 100 });
    // Cached larger than input never goes negative; junk counts become 0.
    expect(codexTokenUsage({ inputTokens: 10, cachedInputTokens: 50, outputTokens: 'x' })).toEqual({
      scope: 'thread',
      input: 0,
      output: 0,
      cacheRead: 50,
      cacheWrite: 0,
    });
    expect(codexTokenUsage(undefined)).toBeUndefined();
    expect(
      claudeTokenUsage({
        input_tokens: 7,
        output_tokens: 9,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 3,
      }),
    ).toEqual({ scope: 'turn', input: 7, output: 9, cacheRead: 100, cacheWrite: 3 });
  });

  it('rejects invalid arguments and unknown tools without calling them, and keeps a coordinator read-only', async () => {
    process.env.FAKE_CODEX_ARGS = '{"kind":"nope"}';
    const invalid = await turn({ tools: [report], restrictions: { readOnly: true } });
    expect(invalid.items.at(-1)?.text).toContain('Invalid arguments');
    expect(invalid.items.at(-1)?.text).toContain('(false)');
    const start = invalid.log.find((m) => m.method === 'thread/start')?.params;
    expect(start).toMatchObject({ approvalPolicy: 'never', sandbox: 'read-only' });
    process.env.FAKE_CODEX_TOOL = 'task_delegate';
    const unknown = await turn({ tools: [report], permission: 'auto' });
    expect(unknown.items.at(-1)?.text).toContain('not available');
    // Ordinary sessions keep the stable API and native settings.
    delete process.env.FAKE_CODEX_TOOL;
    const plain = await turn({});
    expect(plain.log.find((m) => m.method === 'initialize')?.params).not.toHaveProperty(
      'capabilities',
    );
    expect(plain.log.find((m) => m.method === 'thread/start')?.params).not.toHaveProperty(
      'dynamicTools',
    );
    expect(plain.log.find((m) => m.method === 'thread/start')?.params).toMatchObject({
      config: { agents: { enabled: false } },
    });
  });

  it('turns off MCP servers, connectors and web search for Codex review agents', async () => {
    process.env.FAKE_CODEX_MCP = JSON.stringify({ mine: { command: 'x' }, other: { url: 'y' } });
    const isolated = await turn({ restrictions: { readOnly: true, noNativeTools: true } });
    expect(isolated.log.find((m) => m.method === 'thread/start')?.params).toMatchObject({
      approvalPolicy: 'never',
      config: {
        agents: { enabled: false },
        web_search: 'disabled',
        features: { apps: false, plugins: false },
        mcp_servers: { mine: { enabled: false }, other: { enabled: false } },
      },
    });
    const plain = await turn({ restrictions: { readOnly: true } });
    expect(plain.log.find((m) => m.method === 'thread/start')?.params).toMatchObject({
      config: { agents: { enabled: false } },
    });
    expect(plain.log.find((m) => m.method === 'thread/start')?.params?.config).not.toHaveProperty(
      'web_search',
    );
  });

  it('builds Claude options: an in-process tool server, no delegation, no repository settings', () => {
    const coordinator = claudeSessionOptions(
      {
        tools: [report],
        restrictions: { readOnly: true },
        model: 'claude-opus-5-5',
        effort: 'high',
      },
      new AbortController().signal,
    );
    expect(coordinator).toMatchObject({
      model: 'claude-opus-5-5',
      effort: 'high',
      allowedTools: ['mcp__workspace__task_report'],
      settingSources: ['user'],
      mcpServers: { workspace: { type: 'sdk', name: 'workspace' } },
    });
    expect(coordinator.disallowedTools).toEqual([
      ...CLAUDE_DELEGATION_TOOLS,
      'Bash',
      'Edit',
      'MultiEdit',
      'Write',
      'NotebookEdit',
    ]);
    const worker = claudeSessionOptions(
      { tools: [report], restrictions: { readOnly: false }, effort: 'minimal' },
      new AbortController().signal,
    );
    expect(worker.disallowedTools).toEqual(CLAUDE_DELEGATION_TOOLS);
    expect(worker).not.toHaveProperty('effort');
    // A single-agent session keeps its native settings but cannot delegate.
    expect(claudeSessionOptions({}, new AbortController().signal)).toEqual({
      disallowedTools: CLAUDE_DELEGATION_TOOLS,
    });
    expect(codexDynamicTools([report])[0]).not.toHaveProperty('inputSchema.$schema');
  });
});

describe('runtime model lists', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-models-'));
    process.env.FAKE_CODEX_LOG = join(directory, 'log.jsonl');
  });
  afterEach(async () => {
    delete process.env.FAKE_CODEX_LOG;
    await rm(directory, { recursive: true, force: true });
  });

  it('lists Codex models across pages, keeping only storable effort levels', async () => {
    expect(await listCodexModels({ cwd: directory, executable: fake })).toEqual({
      defaultModel: 'fake-sol',
      models: [
        {
          id: 'fake-sol',
          label: 'Fake Sol',
          description: 'Workhorse',
          resolves: null,
          efforts: ['low'],
          defaultEffort: 'low',
        },
        {
          id: 'fake-luna',
          label: 'Fake Luna',
          description: '',
          resolves: null,
          efforts: ['medium'],
          defaultEffort: null,
        },
      ],
    });
    const sent = (await readFile(join(directory, 'log.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    // Listing never starts a thread or a turn.
    expect(sent.map((message) => message.method)).toEqual([
      'initialize',
      'initialized',
      'model/list',
      'model/list',
    ]);
    expect(sent[3].params.cursor).toBe('page-2');
  });

  it('rejects when Codex cannot be started', async () => {
    await expect(
      listCodexModels({ cwd: directory, executable: join(directory, 'no-codex') }),
    ).rejects.toThrow();
  });

  it('maps Claude aliases, pins what they resolve to, and reads the default row', () => {
    const effort = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
    expect(
      claudeModelList([
        {
          value: 'default',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Default (recommended)',
          description: 'Opus 5.5',
          supportedEffortLevels: [...effort],
        },
        {
          value: 'opus',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Opus 5.5',
          description: 'Complex work',
          supportedEffortLevels: [...effort],
        },
        {
          value: 'claude-haiku-4-5',
          resolvedModel: 'claude-haiku-4-5',
          displayName: 'Haiku 4.5',
          description: 'Older',
        },
      ]),
    ).toEqual({
      defaultModel: 'claude-opus-5-5',
      models: [
        {
          id: 'opus',
          label: 'Opus 5.5',
          description: 'Complex work',
          resolves: 'claude-opus-5-5',
          efforts: [...effort],
          defaultEffort: null,
        },
        {
          id: 'claude-opus-5-5',
          label: 'Opus 5.5',
          description: 'Complex work',
          resolves: null,
          efforts: [...effort],
          defaultEffort: null,
        },
        {
          id: 'claude-haiku-4-5',
          label: 'Haiku 4.5',
          description: 'Older',
          resolves: null,
          efforts: [],
          defaultEffort: null,
        },
      ],
    });
  });
});
