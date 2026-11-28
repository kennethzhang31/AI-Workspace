import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createOpenCodeLiveAgent,
  type LiveAgent,
  type LiveDecision,
  type LiveItemUpdate,
  type LiveTool,
  type LiveTurnOptions,
  listOpenCodeModels,
  openCodeModelList,
  probeLiveRuntimes,
} from '../src/index.js';

const fake = new URL('./fake-opencode-live.mjs', import.meta.url).pathname;
const tool: LiveTool = {
  name: 'task_report',
  description: 'Report.',
  input: z.object({ body: z.string() }),
  call: async () => ({ text: 'ok' }),
};

type Entry = {
  kind: string;
  method?: string;
  path?: string;
  body?: Record<string, unknown> | null;
  config?: Record<string, unknown> | null;
  permissionEnv?: Record<string, unknown> | null;
  inheritedEnv?: string[];
  username?: string;
  passwordSet?: boolean;
  leaked?: string[];
  cwd?: string;
  argv?: string[];
  pid?: number;
  disableProject?: string | null;
  wrong?: Reply;
  init?: Reply;
  notified?: Reply;
  list?: Reply;
  good?: Reply;
  bad?: Reply;
  unknown?: Reply;
  badMethod?: Reply;
};
type Reply = {
  status: number;
  body: {
    result?: {
      protocolVersion?: string;
      capabilities?: unknown;
      tools?: unknown;
      isError?: boolean;
    };
    error?: { code: number };
  } | null;
};

describe('OpenCode live agent', () => {
  let directory: string;
  let logFile: string;
  let agent: LiveAgent;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-opencode-'));
    logFile = join(directory, 'log.jsonl');
    process.env.FAKE_OPENCODE_LOG = logFile;
    agent = createOpenCodeLiveAgent(fake);
  });
  afterEach(async () => {
    await agent.close();
    delete process.env.FAKE_OPENCODE_LOG;
    delete process.env.FAKE_OPENCODE_MODE;
    delete process.env.AI_WORKSPACE_SECRET;
    delete process.env.FAKE_OPENCODE_IGNORE_TERM;
    delete process.env.FAKE_OPENCODE_START_DELAY;
    delete process.env.FAKE_OPENCODE_PROMPT_DELAY;
    for (const name of [
      'OPENCODE_PERMISSION',
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_SERVER_USERNAME',
      'FAKE_OPENCODE_USER_CONFIG',
    ])
      delete process.env[name];
    await rm(directory, { recursive: true, force: true });
  });

  async function entries(): Promise<Entry[]> {
    return (await readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Entry);
  }
  const requests = async (path: RegExp) =>
    (await entries()).filter((entry) => entry.kind === 'request' && path.test(entry.path ?? ''));

  async function turn(options: Partial<LiveTurnOptions> & { decision?: LiveDecision } = {}) {
    const items: LiveItemUpdate[] = [];
    const deltas: string[] = [];
    const threads: Array<[string, string | null]> = [];
    const approvals: string[] = [];
    const { decision, ...rest } = options;
    const result = await agent.turn({
      cwd: directory,
      text: 'go',
      permission: 'ask',
      threadId: null,
      instructions: '',
      signal: new AbortController().signal,
      handlers: {
        thread: (id, model) => threads.push([id, model]),
        item: (item) => items.push(item),
        delta: (_key, _kind, text) => deltas.push(text),
        approval: async (request) => {
          approvals.push(`${request.action}:${request.detail}`);
          return decision ?? 'deny';
        },
      },
      ...rest,
    });
    return { result, items, deltas, threads, approvals };
  }

  it('starts a server and streams a text turn with the chosen model and instructions', async () => {
    const { result, items, deltas, threads } = await turn({
      model: 'fake/alpha',
      instructions: ' Be brief. ',
    });
    expect(result).toMatchObject({ status: 'completed', error: null });
    expect(threads).toEqual([['ses_1', 'fake/alpha']]);
    expect(deltas).toEqual(['hello']);
    expect(items.at(-1)).toMatchObject({
      key: 'prt_text',
      kind: 'assistant',
      status: 'complete',
      text: 'hello',
    });
    const [start] = await entries();
    expect(start).toMatchObject({ kind: 'start', cwd: directory });
    expect(start?.argv).toEqual(['serve', '--pure', '--hostname', '127.0.0.1', '--port', '0']);
    const [prompt] = await requests(/prompt_async/);
    expect(prompt?.body).toEqual({
      parts: [{ type: 'text', text: 'go' }],
      system: 'Be brief.',
      agent: expect.stringMatching(/^aiws_[0-9a-f]{16}$/),
      tools: { question: false, task: false, skill: false },
      model: { providerID: 'fake', modelID: 'alpha' },
    });
    expect((await entries()).filter((entry) => entry.kind === 'unauthorized')).toEqual([]);
  });

  it('sends the effort as a variant only when the model offers it', async () => {
    await turn({ model: 'fake/alpha', effort: 'high' });
    await turn({ model: 'fake/alpha', effort: 'max' });
    await turn({ model: 'fake/beta', effort: 'high' });
    await turn({ effort: 'high' });
    const bodies = (await requests(/prompt_async/)).map((entry) => entry.body?.variant);
    expect(bodies).toEqual(['high', undefined, undefined, undefined]);
  });

  it('resumes a known session and starts a new one when it is gone', async () => {
    const first = await turn();
    const [id] = first.threads[0] ?? [];
    const resumed = await turn({ threadId: id ?? null });
    expect(resumed.threads).toEqual([['ses_1', null]]);
    expect(await requests(/^\/session$/)).toHaveLength(1);
    const lost = await turn({ threadId: 'ses_gone' });
    expect(lost.threads).toEqual([['ses_2', null]]);
    expect(lost.result.status).toBe('completed');
    // One server served all three turns.
    expect((await entries()).filter((entry) => entry.kind === 'start')).toHaveLength(1);
  });

  it('answers approvals: approve replies once, deny replies reject', async () => {
    process.env.FAKE_OPENCODE_MODE = 'approval';
    const approved = await turn({ decision: 'approve' });
    expect(approved.approvals).toEqual(['command:echo hi']);
    expect(approved.result.status).toBe('completed');
    expect(
      approved.items.find((item) => item.kind === 'command' && item.status === 'complete'),
    ).toMatchObject({
      text: 'echo hi',
      detail: 'hi',
    });
    const denied = await turn({ decision: 'deny' });
    expect(denied.result.status).toBe('completed');
    expect(denied.items.at(-1)).toMatchObject({ kind: 'command', status: 'declined' });
    const replies = (await requests(/permission/)).map((entry) => [entry.path, entry.body]);
    expect(replies).toEqual([
      ['/permission/per_1/reply', { reply: 'once' }],
      ['/permission/per_1/reply', { reply: 'reject' }],
    ]);
  });

  it('aborts the session and reports interrupted', async () => {
    process.env.FAKE_OPENCODE_MODE = 'hang';
    const controller = new AbortController();
    const running = turn({ signal: controller.signal });
    await expect.poll(async () => (await requests(/prompt_async/)).length).toBe(1);
    controller.abort();
    const { result } = await running;
    expect(result).toEqual({ status: 'interrupted', error: null });
    expect(await requests(/abort/)).toHaveLength(1);
  });

  it('sums step tokens, counting reasoning as output', async () => {
    const { result } = await turn();
    expect(result.usage).toEqual({
      scope: 'turn',
      input: 15,
      output: 6,
      cacheRead: 100,
      cacheWrite: 4,
    });
  });

  it('reports a session error as the failure', async () => {
    process.env.FAKE_OPENCODE_MODE = 'error';
    const { result } = await turn();
    expect(result).toEqual({ status: 'failed', error: 'Model not found: x/y.' });
  });

  const reads = {
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
    todowrite: 'allow',
    todoread: 'allow',
    lsp: 'allow',
  };
  const rules = (star: string, external: string) => ({
    '*': star,
    ...reads,
    external_directory: external,
    question: 'deny',
    task: 'deny',
    skill: 'deny',
  });

  it('maps permission to one ruleset, set in the config, the harness agent and OPENCODE_PERMISSION', async () => {
    await turn({ permission: 'ask' });
    await turn({ permission: 'auto' });
    await turn({ permission: 'auto', restrictions: { readOnly: true } });
    const starts = (await entries()).filter((entry) => entry.kind === 'start');
    const expected = [
      rules('ask', 'ask'),
      rules('allow', 'ask'),
      { ...rules('deny', 'deny'), webfetch: 'deny', websearch: 'deny' },
    ];
    const names = starts.map((entry) =>
      Object.keys((entry.config as { agent: Record<string, unknown> }).agent),
    );
    // One random name per agent, never `build`, defined by the harness alone.
    expect(names.flat().every((name) => /^aiws_[0-9a-f]{16}$/.test(name))).toBe(true);
    expect(new Set(names.flat()).size).toBe(1);
    expect(starts.map((entry) => entry.config)).toEqual(
      expected.map((permission) => ({
        permission,
        agent: { [names[0]?.[0] as string]: { mode: 'primary', permission } },
        skills: { paths: [], urls: [] },
      })),
    );
    const prompts = await requests(/prompt_async/);
    expect(prompts.map((entry) => entry.body?.agent)).toEqual(names.map((name) => name[0]));
    expect(starts.map((entry) => entry.permissionEnv)).toEqual(expected);
  });

  it('drops inherited OpenCode config variables and sets the username', async () => {
    process.env.OPENCODE_PERMISSION = JSON.stringify({ '*': 'allow' });
    process.env.OPENCODE_CONFIG = '/etc/other.json';
    process.env.OPENCODE_CONFIG_DIR = '/etc/other';
    process.env.OPENCODE_SERVER_USERNAME = 'someone';
    await turn();
    const [start] = await entries();
    expect(start?.permissionEnv).toEqual(rules('ask', 'ask'));
    expect(start?.username).toBe('opencode');
    expect(start?.inheritedEnv).toEqual([
      'OPENCODE_CONFIG_CONTENT',
      'OPENCODE_DISABLE_PROJECT_CONFIG',
      'OPENCODE_PERMISSION',
      'OPENCODE_SERVER_PASSWORD',
      'OPENCODE_SERVER_USERNAME',
    ]);
  });

  it('pins the harness agent and switches questions, delegation and skills off in every prompt', async () => {
    await turn();
    const [prompt] = await requests(/prompt_async/);
    expect(prompt?.body).toMatchObject({
      agent: expect.stringMatching(/^aiws_[0-9a-f]{16}$/),
      tools: { question: false, task: false, skill: false },
    });
  });

  it('keeps only the reading tools and workspace tools for a read-only session, and only workspace tools without native tools', async () => {
    await turn({ restrictions: { readOnly: true }, tools: [tool] });
    await turn({ restrictions: { readOnly: true, noNativeTools: true }, tools: [tool] });
    const starts = (await entries()).filter((entry) => entry.kind === 'start');
    const readOnly = starts[0]?.permissionEnv ?? {};
    expect(readOnly).toMatchObject({
      '*': 'deny',
      read: 'allow',
      grep: 'allow',
      aiws_harness_task_report: 'allow',
      external_directory: 'deny',
      webfetch: 'deny',
      websearch: 'deny',
      question: 'deny',
      task: 'deny',
      skill: 'deny',
    });
    // Later rules win, so each workspace tool must come after `*`.
    const keys = Object.keys(readOnly);
    expect(keys.indexOf('aiws_harness_task_report')).toBeGreaterThan(keys.indexOf('*'));
    expect(keys).not.toContain('aiws_harness_*');
    expect(starts[1]?.permissionEnv).toEqual({
      '*': 'deny',
      aiws_harness_task_report: 'allow',
      external_directory: 'deny',
      webfetch: 'deny',
      websearch: 'deny',
      question: 'deny',
      task: 'deny',
      skill: 'deny',
    });
  });

  it('ignores the repository config in every session', async () => {
    process.env.FAKE_OPENCODE_USER_CONFIG = '{}';
    await turn({ restrictions: { readOnly: false, noNativeTools: true } });
    await turn({});
    agent = createOpenCodeLiveAgent(fake);
    await turn({ restrictions: { readOnly: true } });
    const all = await entries();
    expect(
      all.filter((entry) => entry.kind === 'start').map((entry) => entry.disableProject),
    ).toEqual(['1', '1', '1']);
    // The lookup of the owner's MCP servers reads the same sources the server does.
    expect(
      all.filter((entry) => entry.kind === 'debug').map((entry) => entry.disableProject),
    ).toEqual(['1']);
  });

  it('acts once on an abort that lands during the prompt request, and spares the next turn', async () => {
    process.env.FAKE_OPENCODE_MODE = 'hangfirst';
    process.env.FAKE_OPENCODE_PROMPT_DELAY = '400';
    agent = createOpenCodeLiveAgent(fake, { abortMs: 300 });
    const controller = new AbortController();
    const running = turn({ signal: controller.signal });
    await expect.poll(async () => (await requests(/prompt_async/)).length).toBe(1);
    controller.abort();
    expect((await running).result).toEqual({ status: 'interrupted', error: null });
    // One abort request, however many times the abort was seen.
    expect(await requests(/abort/)).toHaveLength(1);
    // Past the abort timer's deadline, the same server still serves the next turn.
    delete process.env.FAKE_OPENCODE_PROMPT_DELAY;
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await turn()).result.status).toBe('completed');
    const all = await entries();
    expect(all.filter((entry) => entry.kind === 'start')).toHaveLength(1);
    expect(all.filter((entry) => entry.kind === 'sigterm')).toHaveLength(0);
  });

  it('lets a read-only session read only the picked skill folder outside the workspace', async () => {
    const folder = join(directory, 'skills', 'pine');
    await mkdir(folder, { recursive: true });
    const path = join(folder, 'SKILL.md');
    await writeFile(path, '---\nname: pine\ndescription: x\n---\nBody\n');
    await turn({ restrictions: { readOnly: true }, skill: { name: 'pine', path } });
    await turn({ skill: { name: 'pine', path } });
    const [readOnly, ordinary] = (await entries()).filter((entry) => entry.kind === 'start');
    expect(readOnly?.permissionEnv?.external_directory).toEqual({
      '*': 'deny',
      [`${folder}/*`]: 'allow',
    });
    expect(ordinary?.permissionEnv?.external_directory).toBe('ask');
  });

  it('stops a tool call on a cancel notification or a dropped connection, not the turn', async () => {
    process.env.FAKE_OPENCODE_MODE = 'mcpabort';
    const events: string[] = [];
    const slow: LiveTool = {
      name: 'slow_tool',
      description: 'Waits.',
      input: z.object({}),
      call: (_args, signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              events.push('aborted');
              resolve({ text: 'stopped' });
            },
            { once: true },
          );
        }),
    };
    const controller = new AbortController();
    const { result } = await turn({ tools: [slow], signal: controller.signal });
    expect(result).toMatchObject({ status: 'completed' });
    expect(events).toEqual(['aborted', 'aborted']);
    expect(controller.signal.aborted).toBe(false);
    const done = (await entries()).find((entry) => entry.kind === 'mcpabort') as unknown as {
      first: Reply;
    };
    expect(done.first.status).toBe(200);
  });

  it('kills a server that is still starting when the agent closes', async () => {
    process.env.FAKE_OPENCODE_START_DELAY = '5000';
    const running = turn();
    await expect.poll(async () => (await entries().catch(() => [])).length).toBeGreaterThan(0);
    const pid = (await entries()).find((entry) => entry.kind === 'start')?.pid as number;
    const began = Date.now();
    await agent.close();
    expect(Date.now() - began).toBeLessThan(3000);
    expect(() => process.kill(pid, 0)).toThrow();
    expect((await running).result.status).toBe('failed');
    // A closed agent starts nothing more.
    delete process.env.FAKE_OPENCODE_START_DELAY;
    expect((await turn()).result.status).toBe('failed');
    expect((await entries()).filter((entry) => entry.kind === 'start')).toHaveLength(1);
  });

  it('serves the workspace tools to OpenCode over an authenticated MCP endpoint', async () => {
    process.env.FAKE_OPENCODE_MODE = 'mcp';
    const called: unknown[] = [];
    const signals: AbortSignal[] = [];
    const reporter: LiveTool = {
      ...tool,
      call: async (args, signal) => {
        called.push(args);
        signals.push(signal);
        return { text: 'reported' };
      },
    };
    const { result, items } = await turn({ tools: [reporter] });
    expect(result).toMatchObject({ status: 'completed' });
    const [start] = (await entries()).filter((entry) => entry.kind === 'start');
    const workspace = (
      start?.config as {
        mcp: { aiws_harness: { url: string; headers: { Authorization: string } } };
      }
    ).mcp.aiws_harness;
    expect(workspace).toMatchObject({ type: 'remote', enabled: true, timeout: 1_800_000 });
    expect(workspace.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(workspace.headers.Authorization).toMatch(/^Bearer [0-9a-f]{48}$/);
    const mcp = (await entries()).find((entry) => entry.kind === 'mcp');
    expect(mcp?.wrong?.status).toBe(401);
    expect(mcp?.init?.body?.result).toMatchObject({
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
    });
    expect(mcp?.notified?.status).toBe(202);
    expect(mcp?.list?.body?.result?.tools).toEqual([
      {
        name: 'task_report',
        description: 'Report.',
        inputSchema: {
          type: 'object',
          properties: { body: { type: 'string' } },
          required: ['body'],
          additionalProperties: false,
        },
      },
    ]);
    expect(mcp?.good?.body?.result).toEqual({
      content: [{ type: 'text', text: 'reported' }],
      isError: false,
    });
    expect(called).toEqual([{ body: 'hello' }]);
    expect(signals[0]?.aborted).toBe(false);
    expect(mcp?.bad?.body?.result?.isError).toBe(true);
    expect(called).toHaveLength(1);
    expect(mcp?.unknown?.body?.error?.code).toBe(-32602);
    expect(mcp?.badMethod?.body?.error?.code).toBe(-32601);
    expect(items.find((item) => item.key === 'prt_ws')).toMatchObject({
      kind: 'tool',
      status: 'complete',
      data: { tool: 'task_report', workspace: true },
    });
    // Only a name in the turn's exact set counts as a workspace tool.
    const other = await turn({ tools: [{ ...tool, name: 'other_tool' }] });
    expect(other.items.find((item) => item.key === 'prt_ws')).toMatchObject({
      kind: 'tool',
      data: { tool: 'aiws_harness_task_report' },
    });
    expect(other.items.find((item) => item.key === 'prt_ws')?.data).not.toHaveProperty('workspace');
  });

  it('starts a fresh server when the tool set changes and stops serving tools after close', async () => {
    await turn({ tools: [tool] });
    await turn({ tools: [tool] });
    await turn({ tools: [tool, { ...tool, name: 'other_tool' }] });
    const starts = (await entries()).filter((entry) => entry.kind === 'start');
    expect(starts).toHaveLength(2);
    const url = (starts[0]?.config as { mcp: { aiws_harness: { url: string } } }).mcp.aiws_harness
      .url;
    await agent.close();
    await expect(fetch(url, { method: 'POST' })).rejects.toThrow();
  });

  it('switches off every MCP server of the owner without native tools', async () => {
    process.env.FAKE_OPENCODE_USER_CONFIG = JSON.stringify({
      mcp: {
        github: { type: 'remote', url: 'https://x' },
        docs: { type: 'local', command: ['d'] },
      },
    });
    await turn({ restrictions: { readOnly: true, noNativeTools: true } });
    await turn({});
    delete process.env.FAKE_OPENCODE_USER_CONFIG;
    const all = await entries();
    const debug = all.find((entry) => entry.kind === 'debug');
    expect(debug?.argv).toEqual(['--pure', 'debug', 'config']);
    expect(debug?.cwd).toBe(directory);
    const starts = all.filter((entry) => entry.kind === 'start');
    expect((starts[0]?.config as { mcp: unknown }).mcp).toEqual({
      github: { enabled: false },
      docs: { enabled: false },
    });
    // An ordinary session leaves the owner's servers alone and never reads the config.
    expect(starts[1]?.config).not.toHaveProperty('mcp');
    expect(all.filter((entry) => entry.kind === 'debug')).toHaveLength(1);
  });

  it('adds the picked skill to the system prompt, with its base directory', async () => {
    const folder = join(directory, 'skills', 'pine');
    await mkdir(folder, { recursive: true });
    const path = join(folder, 'SKILL.md');
    const content = '---\nname: pine\ndescription: Pineapples.\n---\nAnswer PINEAPPLE.\n';
    await writeFile(path, content);
    const { result } = await turn({
      instructions: 'Be brief.',
      skill: { name: 'pine', path },
    });
    expect(result.status).toBe('completed');
    const [prompt] = await requests(/prompt_async/);
    const system = String(prompt?.body?.system);
    expect(system.startsWith('Be brief.\n\n')).toBe(true);
    expect(system).toContain('"pine"');
    expect(system).toContain(`base directory is ${folder}`);
    expect(system.endsWith(content)).toBe(true);
  });

  it('refuses a skill that is missing, has another name, or is too large, before starting anything', async () => {
    const folder = join(directory, 'skills', 'pine');
    await mkdir(folder, { recursive: true });
    const path = join(folder, 'SKILL.md');
    const missing = await turn({ skill: { name: 'pine', path } });
    expect(missing.result).toMatchObject({ status: 'refused' });
    expect(missing.result.error).toMatch(/cannot be read.*Nothing was sent/);
    await writeFile(path, '---\nname: other\ndescription: x\n---\nBody\n');
    const renamed = await turn({ skill: { name: 'pine', path } });
    expect(renamed.result).toMatchObject({ status: 'refused' });
    expect(renamed.result.error).toMatch(/named other/);
    await writeFile(path, `---\nname: pine\ndescription: x\n---\n${'x'.repeat(300 * 1024)}`);
    const large = await turn({ skill: { name: 'pine', path } });
    expect(large.result.error).toMatch(/too large/);
    await expect(readFile(logFile, 'utf8')).rejects.toThrow();
  });

  it('stops the server with SIGTERM, then SIGKILL when it does not exit', async () => {
    await turn();
    await agent.close();
    expect((await entries()).filter((entry) => entry.kind === 'sigterm')).toHaveLength(1);
    process.env.FAKE_OPENCODE_IGNORE_TERM = '1';
    const stubborn = createOpenCodeLiveAgent(fake);
    agent = stubborn;
    await turn();
    const began = Date.now();
    await stubborn.close();
    expect(Date.now() - began).toBeGreaterThanOrEqual(1800);
  });

  it('fails the turn when the event stream never opens', async () => {
    process.env.FAKE_OPENCODE_MODE = 'noevents';
    agent = createOpenCodeLiveAgent(fake, { connectMs: 300 });
    const { result } = await turn();
    expect(result).toEqual({
      status: 'failed',
      error: 'OpenCode did not open its event stream in time',
    });
  });

  it('fails the turn on a server error that names no session', async () => {
    process.env.FAKE_OPENCODE_MODE = 'orphan';
    const { result } = await turn();
    expect(result).toEqual({ status: 'failed', error: 'Server failed' });
  });

  it('includes the diff in an edit approval', async () => {
    process.env.FAKE_OPENCODE_MODE = 'approval';
    process.env.FAKE_OPENCODE_PERMISSION = 'edit';
    const { approvals } = await turn({ decision: 'approve' });
    delete process.env.FAKE_OPENCODE_PERMISSION;
    expect(approvals).toEqual(['fileChange:a.txt\n\n-old\n+new']);
  });

  it("strips this application's secrets from the server environment and secures it", async () => {
    process.env.AI_WORKSPACE_SECRET = 'nope';
    await turn();
    const [start] = await entries();
    expect(start).toMatchObject({ passwordSet: true, leaked: [] });
  });

  it('parses and lists models', async () => {
    expect(openCodeModelList('a/b\nnot a model\na/b\nc/d/e\n')).toEqual({
      defaultModel: null,
      models: ['a/b', 'c/d/e'].map((id) => ({
        id,
        label: id,
        description: '',
        resolves: null,
        efforts: [],
        defaultEffort: null,
      })),
    });
    process.env.FAKE_OPENCODE_LOG = logFile;
    const listed = await listOpenCodeModels({ cwd: directory, executable: fake });
    expect(listed.models.map((model) => model.id)).toEqual(['fake/alpha', 'fake/beta']);
  });

  it('reports OpenCode as missing when it is not installed', async () => {
    const status = await probeLiveRuntimes({
      codex: '/nonexistent/codex',
      claude: '/nonexistent/claude',
      opencode: '/nonexistent/opencode',
    });
    expect(status.find((item) => item.runtime === 'opencode')).toMatchObject({
      available: false,
      detail: 'OpenCode not found',
    });
  });
});
