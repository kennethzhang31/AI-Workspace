import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Options, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import * as sdkModule from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { RepositoryToolHandler } from './tools.js';

export const CLAUDE_SDK_VERSION = '0.3.309';
export const CLAUDE_CLI_VERSION = '2.1.309';
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const names = ['repo_list', 'repo_read', 'repo_write'] as const;
const qualifiedNames = names.map((name) => `mcp__workspace__${name}`);
const nativeTools = [...sdkModule.BUILTIN_TOOL_NAMES, 'Task'];
const schemas = {
  repo_list: { path: z.string().max(4096).optional() },
  repo_read: { path: z.string().min(1).max(4096) },
  repo_write: {
    path: z.string().min(1).max(4096),
    content: z.string().max(12 * 1024),
    expectedSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  },
};

export class ClaudeRuntimeError extends Error {
  phase?: string;
  constructor(public readonly code: 'setup' | 'protocol' | 'limit' | 'timeout' | 'termination') {
    super(`Claude runtime ${code} failure`);
    this.name = 'ClaudeRuntimeError';
  }
}
export interface ClaudeTurnOptions {
  /** An empty app-owned scratch directory; repository access goes only through repoTools. */
  cwd: string;
  prompt: string;
  signal?: AbortSignal;
  onText?: (text: string) => void | Promise<void>;
  repoTools?: RepositoryToolHandler;
}
export interface ClaudeTurnResult {
  status: 'completed' | 'interrupted';
  threadId: string | null;
  turnId: string | null;
  model: string | null;
  text: string;
}
interface Session extends AsyncIterable<unknown> {
  close(): void;
}
interface ClaudeSdk {
  query: (params: Parameters<typeof sdkModule.query>[0]) => Session;
  tool: typeof sdkModule.tool;
  createSdkMcpServer: typeof sdkModule.createSdkMcpServer;
}
interface ManagedChild extends SpawnedProcess {
  stderr?: Readable | null;
}
interface AdapterDependencies {
  sdk?: ClaudeSdk;
  command?: { executable: string; prefix: string[] };
  /** Test seam for an unresponsive process; production always uses node:child_process. */
  launch?: (options: SpawnOptions) => ManagedChild;
}
function check(value: unknown): asserts value {
  if (!value) throw new ClaudeRuntimeError('protocol');
}
function object(value: unknown): Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  check(typeof value === 'string');
  return value;
}
function list(value: unknown): unknown[] {
  check(Array.isArray(value));
  return value;
}
function safeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'HOME',
    'PATH',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'XDG_DATA_HOME',
    'CLAUDE_CONFIG_DIR',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.CLAUDE_CODE_MAX_RETRIES = '0';
  env.API_TIMEOUT_MS = '30000';
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
  return env;
}
async function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ClaudeRuntimeError('timeout')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let listener: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        listener = () => reject(new ClaudeRuntimeError('timeout'));
        signal.addEventListener('abort', listener, { once: true });
        if (signal.aborted) listener();
      }),
    ]);
  } finally {
    if (listener) signal.removeEventListener('abort', listener);
  }
}

export function createClaudeAdapter(dependencies: AdapterDependencies = {}) {
  const sdk: ClaudeSdk = dependencies.sdk ?? sdkModule;
  return async (options: ClaudeTurnOptions): Promise<ClaudeTurnResult> => {
    const result: ClaudeTurnResult = {
      status: 'interrupted',
      threadId: null,
      turnId: null,
      model: null,
      text: '',
    };
    const controller = new AbortController();
    const toolController = new AbortController();
    const activeCallbacks = new Set<Promise<unknown>>();
    let session: Session | undefined, child: ManagedChild | undefined;
    let processStopped: Promise<void> | undefined;
    let processExited = false,
      init = false,
      ended = false,
      phase = 'validation';
    let failure: ClaudeRuntimeError | undefined;
    let messageCount = 0,
      textBytes = 0,
      wireBytes = 0,
      stderrBytes = 0,
      toolCalls = 0;
    let streamed = '';
    let toolQueue: Promise<unknown> = Promise.resolve();
    const abort = () => {
      controller.abort();
      toolController.abort();
      try {
        session?.close();
      } catch {
        /* Confirm exit below. */
      }
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    const fail = (code: ClaudeRuntimeError['code']) => {
      failure ??= new ClaudeRuntimeError(code);
      abort();
    };
    const lifetime = setTimeout(() => fail('timeout'), options.repoTools ? 15 * 60_000 : 90_000);
    const append = async (value: string) => {
      textBytes += Buffer.byteLength(value);
      if (textBytes > MAX_TEXT_BYTES) throw new ClaudeRuntimeError('limit');
      result.text += value;
      if (options.onText)
        await bounded(
          Promise.resolve().then(() => options.onText?.(value)),
          5000,
        );
    };
    const terminate = async () => {
      try {
        session?.close();
      } catch {
        /* Actual process state is authoritative. */
      }
      if (child && !processExited) {
        child.kill('SIGTERM');
        const kill = setTimeout(() => child?.kill('SIGKILL'), 1000);
        try {
          await bounded(processStopped ?? Promise.reject(new Error()), 3500);
        } catch {
          throw new ClaudeRuntimeError('termination');
        } finally {
          clearTimeout(kill);
        }
      }
      toolController.abort();
      try {
        await bounded(Promise.allSettled([...activeCallbacks]), 3500);
      } catch {
        throw new ClaudeRuntimeError('termination');
      }
      // A real query must use the tracked subprocess; SDK transport changes fail closed.
      if (session && (!child || !processExited)) throw new ClaudeRuntimeError('termination');
    };
    try {
      if (
        !isAbsolute(options.cwd) ||
        !(await stat(options.cwd)).isDirectory() ||
        (await readdir(options.cwd)).length !== 0 ||
        typeof options.prompt !== 'string' ||
        !options.prompt.trim() ||
        Buffer.byteLength(options.prompt) > 64 * 1024
      )
        throw new ClaudeRuntimeError('setup');
      if (options.signal?.aborted) return result;
      const packageFile = join(
        dirname(fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk'))),
        'package.json',
      );
      const pkg = object(JSON.parse(await readFile(packageFile, 'utf8')));
      check(pkg.version === CLAUDE_SDK_VERSION && pkg.claudeCodeVersion === CLAUDE_CLI_VERSION);
      const env = safeEnvironment();
      let command = dependencies.command;
      const execute = promisify(execFile);
      if (!command) {
        const found = await execute('which', ['claude'], {
          env,
          timeout: 5000,
          maxBuffer: 8192,
          signal: controller.signal,
        });
        const executable = found.stdout.trim();
        if (!isAbsolute(executable) || executable.includes('\n'))
          throw new ClaudeRuntimeError('setup');
        command = { executable, prefix: [] };
      }
      const selectedCommand = command;
      phase = 'version';
      const version = await execute(command.executable, [...command.prefix, '--version'], {
        cwd: options.cwd,
        env,
        timeout: 10000,
        killSignal: 'SIGKILL',
        maxBuffer: 8192,
        signal: controller.signal,
      });
      check(version.stdout.trim() === `${CLAUDE_CLI_VERSION} (Claude Code)`);
      phase = 'authentication';
      const status = await execute(
        command.executable,
        [...command.prefix, 'auth', 'status', '--json'],
        {
          cwd: options.cwd,
          env,
          timeout: 20000,
          killSignal: 'SIGKILL',
          maxBuffer: 16384,
          signal: controller.signal,
        },
      );
      const auth = object(JSON.parse(status.stdout));
      check(
        auth.loggedIn === true &&
          auth.authMethod === 'claude.ai' &&
          auth.apiProvider === 'firstParty',
      );
      const invoke = async (name: (typeof names)[number], args: unknown) => {
        if (!init || controller.signal.aborted || !options.repoTools || ++toolCalls > 128)
          return {
            content: [{ type: 'text' as const, text: 'Repository tool unavailable' }],
            isError: true,
          };
        let parsed: Record<string, unknown>;
        try {
          parsed = z.object(schemas[name]).strict().parse(args);
          if (Buffer.byteLength(JSON.stringify(parsed)) > 12 * 1024)
            throw new ClaudeRuntimeError('limit');
        } catch {
          return {
            content: [{ type: 'text' as const, text: 'Invalid repository tool input' }],
            isError: true,
          };
        }
        const callId = randomUUID();
        const operation = toolQueue.then(async () => {
          if (toolController.signal.aborted) throw new ClaudeRuntimeError('timeout');
          const callback = Promise.resolve(
            options.repoTools?.(name, parsed, callId, toolController.signal),
          );
          activeCallbacks.add(callback);
          void callback.then(
            () => activeCallbacks.delete(callback),
            () => activeCallbacks.delete(callback),
          );
          const response = await bounded(withSignal(callback, toolController.signal), 10 * 60_000);
          check(
            response && typeof response.success === 'boolean' && typeof response.text === 'string',
          );
          if (Buffer.byteLength(response.text) > 512 * 1024) throw new ClaudeRuntimeError('limit');
          return {
            content: [{ type: 'text' as const, text: response.text }],
            isError: !response.success,
          };
        });
        toolQueue = operation.catch(() => {});
        try {
          return await operation;
        } catch {
          return {
            content: [{ type: 'text' as const, text: 'Repository tool unavailable' }],
            isError: true,
          };
        }
      };
      const server = options.repoTools
        ? sdk.createSdkMcpServer({
            name: 'workspace',
            version: '1.0.0',
            tools: [
              sdk.tool(
                'repo_list',
                'List safe entries in the selected project. Paths are relative.',
                schemas.repo_list,
                (args) => invoke('repo_list', args),
                { annotations: { readOnlyHint: true }, alwaysLoad: true },
              ),
              sdk.tool(
                'repo_read',
                'Read a UTF-8 project file and its SHA-256 hash. Paths are relative.',
                schemas.repo_read,
                (args) => invoke('repo_read', args),
                { annotations: { readOnlyHint: true }, alwaysLoad: true },
              ),
              sdk.tool(
                'repo_write',
                'Propose exact project file content. Human approval is required. Use expectedSha256 from repo_read, or null for a new file.',
                schemas.repo_write,
                (args) => invoke('repo_write', args),
                { annotations: { destructiveHint: true }, alwaysLoad: true },
              ),
            ],
          })
        : undefined;
      const sdkOptions: Options = {
        cwd: options.cwd,
        env,
        pathToClaudeCodeExecutable: command.executable,
        model: 'sonnet',
        effort: 'low',
        thinking: { type: 'disabled' },
        tools: [],
        disallowedTools: nativeTools,
        allowedTools: options.repoTools ? qualifiedNames : [],
        settingSources: [],
        settings: { disableAllHooks: true },
        hooks: {},
        plugins: [],
        mcpServers: server ? { workspace: server } : {},
        strictMcpConfig: true,
        permissionMode: 'dontAsk',
        persistSession: false,
        maxTurns: options.repoTools ? 24 : 1,
        includePartialMessages: true,
        abortController: controller,
        extraArgs: {
          'safe-mode': null,
          restricted: null,
          'disable-slash-commands': null,
          'no-chrome': null,
        },
        canUseTool: async (name, input, context) => {
          if (
            options.repoTools &&
            qualifiedNames.includes(name) &&
            context.mcpServer?.source === 'sdk' &&
            context.mcpServer.name === 'workspace' &&
            !controller.signal.aborted
          )
            return { behavior: 'allow', updatedInput: input };
          return { behavior: 'deny', message: 'Native runtime permissions are unavailable.' };
        },
        stderr: () => {},
        spawnClaudeCodeProcess: (spawnOptions) => {
          if (
            child ||
            spawnOptions.command !== selectedCommand.executable ||
            spawnOptions.cwd !== options.cwd
          )
            throw new ClaudeRuntimeError('setup');
          child = dependencies.launch
            ? dependencies.launch(spawnOptions)
            : spawn(spawnOptions.command, [...selectedCommand.prefix, ...spawnOptions.args], {
                cwd: spawnOptions.cwd,
                env: spawnOptions.env,
                stdio: ['pipe', 'pipe', 'pipe'],
              });
          const launched = child;
          processStopped = new Promise<void>((resolve) => {
            launched.once('exit', () => {
              processExited = true;
              if (activeCallbacks.size > 0) failure ??= new ClaudeRuntimeError('protocol');
              toolController.abort();
              resolve();
            });
            launched.once('error', () => {
              processExited = true;
              toolController.abort();
              failure ??= new ClaudeRuntimeError('setup');
              resolve();
            });
          });
          launched.stdout.on('data', (chunk: Buffer) => {
            wireBytes += chunk.length;
            if (wireBytes > MAX_WIRE_BYTES) fail('limit');
          });
          launched.stderr?.on('data', (chunk: Buffer) => {
            stderrBytes += chunk.length;
            if (stderrBytes > 256 * 1024) fail('limit');
          });
          return launched;
        },
      };
      phase = 'query';
      session = sdk.query({ prompt: options.prompt, options: sdkOptions });
      for await (const raw of session) {
        if (failure) throw failure;
        if (controller.signal.aborted) break;
        if (++messageCount > 4096 || Buffer.byteLength(JSON.stringify(raw)) > 1024 * 1024)
          throw new ClaudeRuntimeError('limit');
        const message = object(raw);
        if (ended) {
          if (
            message.type === 'system' &&
            message.subtype === 'session_state_changed' &&
            message.state === 'idle'
          )
            continue;
          if (message.type === 'rate_limit_event' || message.type === 'auth_status') continue;
          throw new ClaudeRuntimeError('protocol');
        }
        if (message.type === 'system' && message.subtype === 'init') {
          check(
            message.claude_code_version === CLAUDE_CLI_VERSION &&
              message.apiKeySource === 'none' &&
              message.cwd === options.cwd,
          );
          const advertised = list(message.tools).map(text).sort();
          const expected = options.repoTools ? [...qualifiedNames].sort() : [];
          check(JSON.stringify(advertised) === JSON.stringify(expected));
          const servers = list(message.mcp_servers).map(object);
          check(
            options.repoTools
              ? servers.length === 1 &&
                  servers[0]?.name === 'workspace' &&
                  servers[0]?.source === 'sdk' &&
                  servers[0]?.status === 'connected'
              : servers.length === 0,
          );
          check(
            list(message.plugins).length === 0 &&
              list(message.skills).length === 0 &&
              message.permissionMode === 'dontAsk',
          );
          if (init) check(message.session_id === result.threadId);
          result.threadId = text(message.session_id);
          result.model = text(message.model);
          check(
            result.threadId.length > 0 &&
              result.threadId.length <= 200 &&
              result.model.length > 0 &&
              result.model.length <= 200,
          );
          init = true;
          continue;
        }
        check(init && message.session_id === result.threadId && message.parent_tool_use_id == null);
        if (message.type === 'stream_event') {
          const event = object(message.event);
          if (event.type === 'content_block_start') {
            const block = object(event.content_block);
            check(['text', 'thinking', 'tool_use', 'redacted_thinking'].includes(text(block.type)));
            if (block.type === 'tool_use')
              check(options.repoTools && qualifiedNames.includes(text(block.name)));
          }
          if (event.type === 'content_block_delta') {
            const delta = object(event.delta);
            if (delta.type === 'text_delta') {
              const chunk = text(delta.text);
              streamed += chunk;
              await append(chunk);
            }
          }
        } else if (message.type === 'assistant') {
          const blocks = list(object(message.message).content).map(object);
          for (const block of blocks) {
            check(['text', 'thinking', 'tool_use', 'redacted_thinking'].includes(text(block.type)));
            if (block.type === 'tool_use')
              check(options.repoTools && qualifiedNames.includes(text(block.name)));
          }
          const finalText = blocks
            .filter((block) => block.type === 'text')
            .map((block) => text(block.text))
            .join('');
          if (streamed) check(streamed === finalText);
          else if (finalText) await append(finalText);
          streamed = '';
        } else if (message.type === 'result') {
          check(
            message.subtype === 'success' &&
              message.is_error === false &&
              list(message.permission_denials).length === 0,
          );
          if (!result.text && typeof message.result === 'string') await append(message.result);
          result.status = 'completed';
          ended = true;
        } else if (message.type === 'user') {
          const content = object(message.message).content;
          check(
            typeof content === 'string' ||
              list(content).every((item) => object(item).type === 'tool_result'),
          );
        } else if (
          ![
            'system',
            'tool_progress',
            'tool_use_summary',
            'rate_limit_event',
            'auth_status',
          ].includes(text(message.type))
        ) {
          throw new ClaudeRuntimeError('protocol');
        }
      }
      if (failure) throw failure;
      if (!controller.signal.aborted && (!init || !ended)) throw new ClaudeRuntimeError('protocol');
    } catch (error) {
      if (!options.signal?.aborted) {
        const safe =
          failure ??
          (error instanceof ClaudeRuntimeError ? error : new ClaudeRuntimeError('setup'));
        safe.phase = phase;
        throw safe;
      }
    } finally {
      clearTimeout(lifetime);
      options.signal?.removeEventListener('abort', abort);
      await terminate();
    }
    if (options.signal?.aborted) result.status = 'interrupted';
    return result;
  };
}

export const startClaudeTurn = createClaudeAdapter();
