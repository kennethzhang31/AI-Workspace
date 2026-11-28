import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Options, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import * as sdkModule from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeRuntimeError, createClaudeAdapter } from '../src/claude.js';

const fixture = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
const toolNames = ['repo_list', 'repo_read', 'repo_write'].map((name) => `mcp__workspace__${name}`);
function init(options: Options, repo: boolean, mode: string) {
  return {
    type: 'system',
    subtype: 'init',
    session_id: 'test-session',
    cwd: options.cwd,
    claude_code_version: '2.1.309',
    apiKeySource: 'none',
    model: 'test-model',
    permissionMode: 'dontAsk',
    tools: mode === 'native' ? ['Bash'] : repo ? toolNames : [],
    plugins: [],
    skills: [],
    mcp_servers: repo
      ? [
          {
            name: 'workspace',
            source: mode === 'server-source' ? 'user' : 'sdk',
            status: 'connected',
          },
        ]
      : [],
  };
}
function assistant(content: unknown[]) {
  return {
    type: 'assistant',
    session_id: 'test-session',
    parent_tool_use_id: null,
    message: { content },
  };
}
function final() {
  return {
    type: 'result',
    subtype: 'success',
    session_id: 'test-session',
    is_error: false,
    permission_denials: [],
    result: 'hello',
  };
}
async function setup(mode = 'success') {
  const directory = await mkdtemp(join(tmpdir(), 'aiws-claude-test-'));
  directories.push(directory);
  const cwd = await mkdtemp(join(directory, 'scratch-'));
  const trace = join(directory, 'trace.jsonl');
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  const toolResults: unknown[] = [];
  let options: Options | undefined;
  let launched: SpawnedProcess | undefined;
  const sdk = {
    tool: sdkModule.tool,
    createSdkMcpServer: (value: Parameters<typeof sdkModule.createSdkMcpServer>[0]) => {
      for (const tool of value.tools ?? [])
        handlers.set(tool.name, (args) => tool.handler(args, {}));
      return sdkModule.createSdkMcpServer(value);
    },
    query: (params: Parameters<typeof sdkModule.query>[0]) => {
      options = params.options;
      if (!options?.spawnClaudeCodeProcess) throw new Error('Missing spawn callback');
      launched = options.spawnClaudeCodeProcess({
        command: options.pathToClaudeCodeExecutable ?? '',
        args: [],
        cwd,
        env: options.env ?? {},
        signal: new AbortController().signal,
      });
      const repo = Object.keys(options.mcpServers ?? {}).length > 0;
      const selected = options;
      const stream = async function* () {
        if (mode === 'early-tool')
          toolResults.push(
            await handlers.get('repo_write')?.({
              path: 'file',
              content: 'x',
              expectedSha256: null,
            }),
          );
        yield init(selected, repo, mode);
        if (['hang', 'ignore-term', 'stdout-limit', 'stderr-limit'].includes(mode)) {
          await new Promise<void>((resolve) => {
            selected.abortController?.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
            if (selected.abortController?.signal.aborted) resolve();
          });
          return;
        }
        if (mode === 'one-tool')
          toolResults.push(
            await handlers.get('repo_write')?.({
              path: 'example.txt',
              content: 'changed',
              expectedSha256: null,
            }),
          );
        if (mode === 'tools' || mode === 'tool-deny' || mode === 'bad-args') {
          toolResults.push(await handlers.get('repo_list')?.({ path: '.' }));
          toolResults.push(await handlers.get('repo_read')?.({ path: 'example.txt' }));
          toolResults.push(
            await handlers.get('repo_write')?.({
              path: 'example.txt',
              content: 'changed',
              expectedSha256: 'a'.repeat(64),
              ...(mode === 'bad-args' ? { command: 'sh' } : {}),
            }),
          );
        }
        if (mode === 'unexpected-tool') {
          yield assistant([
            { type: 'tool_use', name: 'Bash', id: 'unsafe', input: { command: 'sh' } },
          ]);
          return;
        }
        if (mode === 'truncated') return;
        if (mode === 'large-message') {
          yield assistant([{ type: 'text', text: 'x'.repeat(1024 * 1024 + 1) }]);
          return;
        }
        const output = mode === 'large-output' ? 'x'.repeat(65537) : 'hello';
        if (mode !== 'final-only') {
          yield {
            type: 'stream_event',
            session_id: 'test-session',
            event: { type: 'content_block_start', content_block: { type: 'text', text: '' } },
          };
          yield {
            type: 'stream_event',
            session_id: 'test-session',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: output } },
          };
        }
        yield assistant([{ type: 'text', text: mode === 'changed-final' ? 'changed' : output }]);
        yield mode === 'failed-result'
          ? { ...final(), subtype: 'error_during_execution', is_error: true }
          : final();
      };
      return Object.assign(stream(), { close: () => {} });
    },
  };
  const uncertain = () => {
    const events = new EventEmitter();
    return Object.assign(events, {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      killed: false,
      exitCode: null,
      kill: () => false,
    }) as SpawnedProcess;
  };
  const run = createClaudeAdapter({
    sdk,
    command: { executable: process.execPath, prefix: [fixture, mode, trace] },
    ...(mode === 'uncertain' ? { launch: uncertain } : {}),
  });
  return {
    run,
    cwd,
    toolResults,
    get options() {
      return options;
    },
    get child() {
      return launched;
    },
    trace: async () =>
      (await readFile(trace, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
  };
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('bounded Claude subscription adapter', () => {
  it('streams text through the pinned SDK configuration and confirms subprocess exit', async () => {
    const test = await setup();
    const chunks: string[] = [];
    const result = await test.run({
      cwd: test.cwd,
      prompt: 'hello',
      onText: (chunk) => {
        chunks.push(chunk);
      },
    });
    expect(result).toEqual({
      status: 'completed',
      threadId: 'test-session',
      turnId: null,
      model: 'test-model',
      text: 'hello',
    });
    expect(chunks).toEqual(['hello']);
    expect(test.options).toMatchObject({
      tools: [],
      settingSources: [],
      plugins: [],
      strictMcpConfig: true,
      permissionMode: 'dontAsk',
      persistSession: false,
      maxTurns: 1,
      settings: { disableAllHooks: true },
    });
    expect(test.options?.disallowedTools).toContain('Bash');
    expect(test.options?.disallowedTools).toContain('Read');
    expect(test.child?.exitCode !== null || test.child?.signalCode !== null).toBe(true);
    expect(
      (await test.trace()).filter((row) => row.args.length === 0).every((row) => !alive(row.pid)),
    ).toBe(true);
  });
  it('does not inherit arbitrary application/provider/shell secrets into any subprocess', async () => {
    const names = [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'AI_WORKSPACE_RUNNER_TOKEN',
      'AI_WORKSPACE_SUPERVISOR_TOKEN',
      'NODE_OPTIONS',
      'ARBITRARY_SECRET',
    ];
    for (const name of names) vi.stubEnv(name, 'test-secret');
    const test = await setup();
    await test.run({ cwd: test.cwd, prompt: 'hello' });
    expect(
      (await test.trace()).every((row) => names.every((name) => !row.env.includes(name))),
    ).toBe(true);
  });
  it('exposes only app-owned MCP tools and delegates exact arguments with unique occurrence IDs', async () => {
    const test = await setup('tools');
    const calls: { name: string; args: unknown; id: string }[] = [];
    const result = await test.run({
      cwd: test.cwd,
      prompt: 'Read and propose a write',
      repoTools: async (name, args, id) => {
        calls.push({ name, args, id });
        return { success: true, text: 'ok' };
      },
    });
    expect(result.status).toBe('completed');
    expect(calls.map((call) => call.name)).toEqual(['repo_list', 'repo_read', 'repo_write']);
    expect(new Set(calls.map((call) => call.id)).size).toBe(3);
    expect(calls[2]?.args).toEqual({
      path: 'example.txt',
      content: 'changed',
      expectedSha256: 'a'.repeat(64),
    });
    expect(test.options?.allowedTools).toEqual(toolNames);
    const canUse = test.options?.canUseTool;
    if (!canUse) throw new Error('Missing permission boundary');
    const context = { signal: new AbortController().signal, toolUseID: 't', requestId: 'r' };
    expect(await canUse('Bash', { command: 'sh' }, context)).toMatchObject({ behavior: 'deny' });
    expect(
      await canUse(
        toolNames[0] ?? '',
        {},
        { ...context, mcpServer: { name: 'workspace', source: 'user' } },
      ),
    ).toMatchObject({ behavior: 'deny' });
    expect(
      await canUse(
        toolNames[0] ?? '',
        {},
        { ...context, mcpServer: { name: 'workspace', source: 'sdk' } },
      ),
    ).toMatchObject({ behavior: 'allow' });
  });
  it.each(['early-tool', 'bad-args'])(
    'rejects %s before the repository handler can perform a write',
    async (mode) => {
      const test = await setup(mode);
      const calls: string[] = [];
      await test.run({
        cwd: test.cwd,
        prompt: 'Task',
        repoTools: async (name) => {
          calls.push(name);
          return { success: true, text: 'ok' };
        },
      });
      expect(calls).not.toContain('repo_write');
      expect(JSON.stringify(test.toolResults)).toContain('isError');
    },
  );
  it('returns tool denial without making it successful or retrying the host handler', async () => {
    const test = await setup('tool-deny');
    const handler = vi.fn(async () => ({ success: false, text: 'Approval denied' }));
    await test.run({ cwd: test.cwd, prompt: 'Task', repoTools: handler });
    expect(handler).toHaveBeenCalledTimes(3);
    expect(test.toolResults.every((result) => (result as { isError: boolean }).isError)).toBe(true);
  });
  it.each([
    'native',
    'server-source',
    'unexpected-tool',
    'truncated',
    'large-message',
    'large-output',
    'changed-final',
    'failed-result',
    'version',
    'auth',
    'stdout-limit',
    'stderr-limit',
  ])('fails closed for %s', async (mode) => {
    const test = await setup(mode);
    await expect(
      test.run({
        cwd: test.cwd,
        prompt: 'Task',
        ...(mode === 'server-source'
          ? { repoTools: async () => ({ success: true, text: 'ok' }) }
          : {}),
      }),
    ).rejects.toBeInstanceOf(ClaudeRuntimeError);
  });
  it('delivers a bounded final-only response', async () => {
    const test = await setup('final-only');
    expect(await test.run({ cwd: test.cwd, prompt: 'hello' })).toMatchObject({
      status: 'completed',
      text: 'hello',
    });
  });
  it.each(['hang', 'ignore-term'])('cancels %s only once the child is dead', async (mode) => {
    const test = await setup(mode);
    const controller = new AbortController();
    const pending = test.run({ cwd: test.cwd, prompt: 'Task', signal: controller.signal });
    void pending.catch(() => {});
    for (let index = 0; index < 100 && !test.child; index++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    expect(await pending).toMatchObject({ status: 'interrupted' });
    expect(test.child?.exitCode !== null || test.child?.signalCode !== null).toBe(true);
  });
  it('aborts a pending host approval when the native child exits', async () => {
    const test = await setup('one-tool');
    let observed: AbortSignal | undefined;
    const handler = vi.fn(async (_name, _args, _id, signal?: AbortSignal) => {
      observed = signal;
      test.child?.kill('SIGKILL');
      await new Promise<void>((resolve) =>
        signal?.addEventListener('abort', () => resolve(), { once: true }),
      );
      return { success: false, text: 'Interrupted' };
    });
    await expect(
      test.run({ cwd: test.cwd, prompt: 'Task', repoTools: handler }),
    ).rejects.toMatchObject({ code: 'protocol' });
    expect(observed?.aborted).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it('does not confirm cancellation while a host callback remains unsettled', async () => {
    const test = await setup('one-tool');
    const controller = new AbortController();
    let started: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = test.run({
      cwd: test.cwd,
      prompt: 'Task',
      signal: controller.signal,
      repoTools: async () => {
        started?.();
        return new Promise<never>(() => {});
      },
    });
    void pending.catch(() => {});
    await ready;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'termination' });
  });
  it('reports uncertain process termination instead of successful completion', async () => {
    const test = await setup('uncertain');
    await expect(test.run({ cwd: test.cwd, prompt: 'hello' })).rejects.toMatchObject({
      code: 'termination',
    });
  });
});
