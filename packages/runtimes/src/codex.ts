import { execFile, spawn } from 'node:child_process';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  REPO_TOOL_NAMES,
  REPO_TOOL_SPECS,
  type RepositoryToolHandler,
  type RepositoryToolName,
} from './tools.js';

export const CODEX_VERSION = '0.164.0';
const MAX_PROMPT_BYTES = 64 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;
const MAX_NOTIFICATIONS = 2048;
export const CODEX_DISABLED_FEATURES = [
  'shell_tool',
  'shell_snapshot',
  'hooks',
  'plugin_hooks',
  'apps',
  'plugins',
  'remote_plugin',
  'in_app_browser',
  'multi_agent',
  'multi_agent_v2',
  'multi_agent_v2_dynamic_tools',
  'unified_exec',
  'unified_exec_tty',
  'view_image',
  'computer_use',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'image_generation',
  'skill_search',
  'skill_mcp_dependency_install',
  'code_mode_host',
  'code_mode',
  'code_mode_only',
  'code_mode_tool_search',
  'artifact',
  'goals',
  'memories',
  'request_permissions_tool',
  'agent_message_board',
  'send_message_to_user_async',
  'sleep_tool',
  'tool_suggest',
  'workspace_dependencies',
  'enable_mcp_apps',
  'standalone_web_search',
  'subagent_thread_environments',
  'network_proxy',
  'in_app_local_automation',
  'terminal_visualization_instructions',
] as const;
export const CODEX_TEXT_SETTINGS = [
  'analytics.enabled=false',
  ...CODEX_DISABLED_FEATURES.map((feature) => `features.${feature}=false`),
  'web_search="disabled"',
  'forced_login_method="chatgpt"',
  'notify=[]',
  'project_doc_max_bytes=0',
  'shell_environment_policy.inherit="none"',
];

export class CodexRuntimeError extends Error {
  phase?: string;
  constructor(public readonly code: 'setup' | 'protocol' | 'limit' | 'timeout' | 'termination') {
    super(`Codex runtime ${code} failure`);
    this.name = 'CodexRuntimeError';
  }
}
export interface CodexTurnOptions {
  /** An empty, app-owned scratch directory, never a project checkout. */
  cwd: string;
  prompt: string;
  signal?: AbortSignal;
  onText?: (text: string) => void | Promise<void>;
  /** Only these host-owned capabilities are exposed; native tools remain disabled. */
  repoTools?: RepositoryToolHandler;
}
export interface CodexTurnResult {
  status: 'completed' | 'interrupted';
  threadId: string | null;
  turnId: string | null;
  model: string | null;
  text: string;
}
type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new CodexRuntimeError('protocol');
  return value as ObjectValue;
}
function string(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 4096)
    throw new CodexRuntimeError('protocol');
  return value;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new CodexRuntimeError('protocol');
  return value;
}
function check(condition: unknown): asserts condition {
  if (!condition) throw new CodexRuntimeError('protocol');
}
function environment(): NodeJS.ProcessEnv {
  // A runtime never inherits engine, supervisor, runner, provider or arbitrary shell secrets.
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
    'CODEX_HOME',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}
async function bounded<T>(promise: Promise<T>, duration: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CodexRuntimeError('timeout')), duration);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
interface Command {
  executable: string;
  prefix: readonly string[];
}
interface Connection {
  rpc: (method: string, params: ObjectValue) => Promise<unknown>;
  send: (method: string, params: ObjectValue) => void;
  healthy: () => void;
  race: <T>(promise: Promise<T>) => Promise<T>;
  setTurn: (threadId: string, turnId: string) => void;
  close: () => Promise<void>;
}

function connect(
  command: Command,
  options: CodexTurnOptions,
  env: NodeJS.ProcessEnv,
  extra: string[],
  onNotification: (method: string, params: ObjectValue) => Promise<void>,
  onRequest: (method: string, params: ObjectValue) => Promise<ObjectValue>,
  onFailure: () => void,
): Connection {
  const child = spawn(
    command.executable,
    [
      ...command.prefix,
      'app-server',
      '--stdio',
      ...CODEX_TEXT_SETTINGS.flatMap((value) => ['-c', value]),
      ...extra,
    ],
    { cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const stopped = deferred<void>();
  const failed = deferred<never>();
  void failed.promise.catch(() => {});
  const pending = new Map<number, ReturnType<typeof deferred<unknown>>>();
  let failure: CodexRuntimeError | undefined;
  let closing = false;
  let exited = false;
  let counter = 0;
  let notifications = 0;
  let wireBytes = 0;
  let stderrBytes = 0;
  let buffer = Buffer.alloc(0);
  let processing: Promise<void> = Promise.resolve();
  const requests = new Set<Promise<void>>();
  const requestIds = new Set<string>();
  let turn: { threadId: string; turnId: string } | undefined;
  const fail = (code: CodexRuntimeError['code'] = 'protocol', terminate = true) => {
    if (failure) return;
    failure = new CodexRuntimeError(code);
    onFailure();
    failed.reject(failure);
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
    if (terminate) child.kill('SIGTERM');
  };
  const aborted = () => fail('timeout', false);
  options.signal?.addEventListener('abort', aborted, { once: true });
  const lifetime = setTimeout(() => fail('timeout'), options.repoTools ? 20 * 60_000 : 90_000);
  child.once('error', () => {
    fail('setup');
    exited = true;
    stopped.resolve();
  });
  child.once('exit', () => {
    exited = true;
    if (!closing) fail();
    stopped.resolve();
  });
  child.stdin.on('error', () => {
    if (!closing) fail();
  });
  child.stdout.on('error', () => fail());
  child.stderr.on('error', () => fail());
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > MAX_STDERR_BYTES) fail('limit');
  });
  const healthy = () => {
    if (failure) throw failure;
    if (closing) throw new CodexRuntimeError('protocol');
  };
  const write = (message: unknown) => {
    healthy();
    const encoded = `${JSON.stringify(message)}\n`;
    if (Buffer.byteLength(encoded) > MAX_LINE_BYTES) throw new CodexRuntimeError('limit');
    child.stdin.write(encoded);
  };
  async function receive(line: Buffer) {
    const message = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)));
    if (message.id !== undefined) {
      if (message.method !== undefined) {
        check(options.repoTools && message.method === 'item/tool/call' && requests.size < 16);
        check(
          (typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 200) ||
            Number.isSafeInteger(message.id),
        );
        const identity = JSON.stringify(message.id);
        check(!requestIds.has(identity) && requestIds.size < 128);
        requestIds.add(identity);
        // Do not block JSONL parsing: a tool request can precede the turn/start response.
        const request = bounded(onRequest(message.method, object(message.params)), 10 * 60_000)
          .then((result) => {
            write({ id: message.id, result });
          })
          .catch(() => fail())
          .finally(() => {
            requests.delete(request);
          });
        requests.add(request);
        return;
      }
      // Native permission/approval requests are never granted by this adapter.
      check(message.method === undefined && Number.isSafeInteger(message.id));
      const id = message.id as number;
      const request = pending.get(id);
      check(request && message.error === undefined && Object.hasOwn(message, 'result'));
      pending.delete(id);
      request.resolve(message.result);
      return;
    }
    notifications++;
    if (notifications > MAX_NOTIFICATIONS) throw new CodexRuntimeError('limit');
    await onNotification(string(message.method), object(message.params));
  }
  child.stdout.on('data', (chunk: Buffer) => {
    child.stdout.pause();
    wireBytes += chunk.length;
    if (wireBytes > MAX_WIRE_BYTES) {
      fail('limit');
      return;
    }
    buffer = Buffer.concat([buffer, chunk]);
    processing = processing
      .then(async () => {
        let newline = buffer.indexOf(10);
        while (newline !== -1) {
          if (failure) throw failure;
          if (newline > MAX_LINE_BYTES) throw new CodexRuntimeError('limit');
          const line = buffer.subarray(0, newline);
          buffer = buffer.subarray(newline + 1);
          await receive(line);
          newline = buffer.indexOf(10);
        }
        if (buffer.length > MAX_LINE_BYTES) throw new CodexRuntimeError('limit');
        if (!closing && !failure) child.stdout.resume();
      })
      .catch((error: unknown) =>
        fail(error instanceof CodexRuntimeError ? error.code : 'protocol'),
      );
  });
  if (options.signal?.aborted) aborted();
  return {
    healthy,
    setTurn: (threadId, turnId) => {
      turn = { threadId, turnId };
    },
    race: (promise) => Promise.race([promise, failed.promise]),
    send: (method, params) => write({ method, params }),
    rpc: async (method, params) => {
      healthy();
      if (pending.size >= 2) throw new CodexRuntimeError('limit');
      const id = ++counter;
      const request = deferred<unknown>();
      pending.set(id, request);
      try {
        write({ id, method, params });
        return await Promise.race([request.promise, failed.promise]);
      } finally {
        pending.delete(id);
      }
    },
    close: async () => {
      const initialFailure = failure;
      closing = true;
      clearTimeout(lifetime);
      options.signal?.removeEventListener('abort', aborted);
      for (const request of pending.values()) request.reject(new CodexRuntimeError('protocol'));
      pending.clear();
      if (options.signal?.aborted && turn && !exited) {
        // Interrupt is best effort; only confirmed process exit establishes termination.
        child.stdin.write(
          `${JSON.stringify({ id: ++counter, method: 'turn/interrupt', params: turn })}\n`,
        );
        await Promise.race([stopped.promise, new Promise((resolve) => setTimeout(resolve, 100))]);
      }
      child.stdin.end();
      if (!exited) child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 1000);
      try {
        await bounded(stopped.promise, 3000);
        await bounded(processing, 5500);
        await bounded(Promise.all(requests), 5500);
        if (!initialFailure && failure) throw failure;
      } catch {
        throw new CodexRuntimeError('termination');
      } finally {
        clearTimeout(kill);
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
    },
  };
}

function verifyConfig(value: unknown) {
  const config = object(value);
  const mcp = object(config.mcp_servers ?? {});
  check(Object.values(mcp).every((server) => object(server).enabled === false));
  const features = object(config.features);
  check(CODEX_DISABLED_FEATURES.every((feature) => features[feature] === false));
  check(
    config.web_search === 'disabled' &&
      config.forced_login_method === 'chatgpt' &&
      config.project_doc_max_bytes === 0 &&
      object(config.shell_environment_policy).inherit === 'none' &&
      array(config.notify ?? []).length === 0 &&
      (!config.model_provider || config.model_provider === 'openai'),
  );
  const providers = object(config.model_providers ?? {});
  const openai = object(providers.openai ?? {});
  for (const value of [config.chatgpt_base_url, config.openai_base_url, openai.base_url]) {
    if (value == null) continue;
    const url = new URL(string(value));
    check(
      url.protocol === 'https:' &&
        ['chatgpt.com', 'api.openai.com'].includes(url.hostname) &&
        !url.username &&
        !url.password &&
        (!url.port || url.port === '443') &&
        !url.search &&
        !url.hash,
    );
  }
}

async function verifyInstructionSources(value: unknown, env: NodeJS.ProcessEnv) {
  // project_doc_max_bytes=0 disables repository discovery, not the user's global AGENTS.
  const home = env.CODEX_HOME ?? join(env.HOME ?? homedir(), '.codex');
  const allowed = new Set([join(home, 'AGENTS.md'), join(home, 'AGENTS.override.md')]);
  const sources = array(value);
  check(sources.length <= 1);
  for (const source of sources) {
    const filename = string(source);
    check(allowed.has(filename));
    const info = await lstat(filename);
    check(
      info.isFile() &&
        info.uid === process.getuid?.() &&
        info.size <= 32 * 1024 &&
        (await realpath(filename)) === filename,
    );
  }
}

// These runtime validators follow generate-ts output from codex-cli 0.164.0.
// Keep the pin and validators together; newer online protocol examples are not interchangeable.
export function createCodexAdapter(command: Command = { executable: 'codex', prefix: [] }) {
  return async (options: CodexTurnOptions): Promise<CodexTurnResult> => {
    let connection: Connection | undefined;
    const result: CodexTurnResult = {
      status: 'interrupted',
      threadId: null,
      turnId: null,
      model: null,
      text: '',
    };
    let textBytes = 0;
    let finished = false;
    let completedMessages = 0;
    const agentText = new Map<string, string>();
    const completeItems = new Set<string>();
    let turnRequested = false;
    let phase = 'validation';
    const turnReady = deferred<void>();
    const toolCallIds = new Set<string>();
    let toolsSerial = Promise.resolve();
    const toolAbort = new AbortController();
    const completed = deferred<void>();
    const beforeResponse: { method: string; params: ObjectValue }[] = [];
    const passive = new Set([
      'thread/started',
      'thread/status/changed',
      'thread/tokenUsage/updated',
      'account/rateLimits/updated',
      'account/updated',
      'remoteControl/status/changed',
      'warning',
      'deprecationNotice',
      'configWarning',
      'model/rerouted',
      'model/verification',
      'modelProvider/authRecoveryStarted',
      'modelProvider/authRecoveryCompleted',
      'serverRequest/resolved',
    ]);
    const deliverText = async (text: string) => {
      textBytes += Buffer.byteLength(text);
      if (textBytes > MAX_TEXT_BYTES) throw new CodexRuntimeError('limit');
      result.text += text;
      if (options.onText) {
        check(connection);
        await bounded(connection.race(Promise.resolve().then(() => options.onText?.(text))), 5000);
      }
    };
    const notification = async (method: string, params: ObjectValue): Promise<void> => {
      if (passive.has(method)) return;
      if (method === 'error') throw new CodexRuntimeError('protocol');
      if (turnRequested && !result.turnId) {
        if (beforeResponse.length >= 64) throw new CodexRuntimeError('limit');
        beforeResponse.push({ method, params });
        return;
      }
      check(result.threadId && result.turnId && !finished);
      check(params.threadId === result.threadId);
      if (method === 'turn/completed' || method === 'turn/started') {
        const turn = object(params.turn);
        check(turn.id === result.turnId);
        if (method === 'turn/completed') {
          check(turn.status === 'completed' && turn.error == null && completedMessages > 0);
          finished = true;
          completed.resolve();
        }
        return;
      }
      check(params.turnId === result.turnId);
      if (method === 'item/started' || method === 'item/completed') {
        const item = object(params.item);
        if (item.type === 'dynamicToolCall') {
          check(
            options.repoTools &&
              item.namespace == null &&
              REPO_TOOL_NAMES.includes(item.tool as RepositoryToolName),
          );
          string(item.id);
          return;
        }
        check(['userMessage', 'agentMessage', 'reasoning'].includes(string(item.type)));
        if (method === 'item/completed' && item.type === 'agentMessage') {
          check(typeof item.text === 'string');
          const itemId = string(item.id);
          check(!completeItems.has(itemId));
          const streamed = agentText.get(itemId) ?? '';
          check(item.text.startsWith(streamed));
          const missing = item.text.slice(streamed.length);
          if (missing) await deliverText(missing);
          completeItems.add(itemId);
          completedMessages++;
        }
        return;
      }
      if (method === 'item/agentMessage/delta') {
        const itemId = string(params.itemId);
        check(!completeItems.has(itemId));
        check(typeof params.delta === 'string');
        agentText.set(itemId, (agentText.get(itemId) ?? '') + params.delta);
        await deliverText(params.delta);
        return;
      }
      if (
        [
          'item/reasoning/summaryTextDelta',
          'item/reasoning/summaryPartAdded',
          'item/reasoning/textDelta',
        ].includes(method)
      )
        return;
      throw new CodexRuntimeError('protocol');
    };
    const request = async (method: string, params: ObjectValue): Promise<ObjectValue> => {
      check(
        method === 'item/tool/call' &&
          options.repoTools &&
          connection &&
          turnRequested &&
          !finished,
      );
      await connection.race(turnReady.promise);
      check(
        params.threadId === result.threadId &&
          params.turnId === result.turnId &&
          params.namespace == null &&
          !options.signal?.aborted,
      );
      const callId = string(params.callId);
      check(callId.length <= 200 && !toolCallIds.has(callId) && toolCallIds.size < 128);
      toolCallIds.add(callId);
      const name = string(params.tool) as RepositoryToolName;
      check(
        REPO_TOOL_NAMES.includes(name) &&
          Buffer.byteLength(JSON.stringify(params.arguments)) <= 16 * 1024,
      );
      let response!: { success: boolean; text: string };
      const execute = toolsSerial.then(async () => {
        check(!options.signal?.aborted && options.repoTools);
        response = await options.repoTools(name, params.arguments, callId, toolAbort.signal);
        check(
          typeof response.success === 'boolean' &&
            typeof response.text === 'string' &&
            Buffer.byteLength(response.text) <= 96 * 1024,
        );
      });
      toolsSerial = execute.catch(() => {});
      await execute;
      return {
        success: response.success,
        contentItems: [{ type: 'inputText', text: response.text }],
      };
    };
    try {
      if (
        !isAbsolute(options.cwd) ||
        !(await stat(options.cwd)).isDirectory() ||
        (await readdir(options.cwd)).length !== 0 ||
        typeof options.prompt !== 'string' ||
        !options.prompt.trim() ||
        Buffer.byteLength(options.prompt) > MAX_PROMPT_BYTES
      )
        throw new CodexRuntimeError('setup');
      if (options.signal?.aborted) return result;
      const env = environment();
      phase = 'version';
      const { stdout } = await promisify(execFile)(
        command.executable,
        [...command.prefix, '--version'],
        {
          cwd: options.cwd,
          env,
          timeout: 10_000,
          killSignal: 'SIGKILL',
          maxBuffer: 8192,
          signal: options.signal,
        },
      );
      if (stdout.trim() !== `codex-cli ${CODEX_VERSION}`) throw new CodexRuntimeError('setup');
      const initialize = async () => {
        check(connection);
        await connection.rpc('initialize', {
          clientInfo: { name: 'ai_workspace', version: '0.0.0' },
          ...(options.repoTools ? { capabilities: { experimentalApi: true } } : {}),
        });
        connection.send('initialized', {});
      };
      connection = connect(command, options, env, [], notification, request, () =>
        toolAbort.abort(),
      );
      phase = 'config-discovery';
      await initialize();
      const initial = object(
        await connection.rpc('config/read', { includeLayers: false, cwd: options.cwd }),
      );
      const names = Object.keys(object(object(initial.config).mcp_servers ?? {}));
      check(names.length <= 100 && names.every((name) => /^[A-Za-z0-9_-]{1,100}$/.test(name)));
      await connection.close();
      connection = connect(
        command,
        options,
        env,
        names.flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]),
        notification,
        request,
        () => toolAbort.abort(),
      );
      await initialize();
      phase = 'config-verification';
      verifyConfig(
        object(await connection.rpc('config/read', { includeLayers: false, cwd: options.cwd }))
          .config,
      );
      phase = 'authentication';
      check(
        object(object(await connection.rpc('account/read', { refreshToken: false })).account)
          .type === 'chatgpt',
      );
      phase = 'model-discovery';
      const models = object(
        await connection.rpc('model/list', { limit: 50, includeHidden: false }),
      );
      const model = array(models.data)
        .map(object)
        .find((item) => item.isDefault === true);
      check(
        model &&
          array(model.supportedReasoningEfforts).some(
            (effort) => object(effort).reasoningEffort === 'low',
          ),
      );
      result.model = string(model.model);
      phase = 'thread-start';
      const started = object(
        await connection.rpc('thread/start', {
          cwd: options.cwd,
          model: result.model,
          modelProvider: 'openai',
          sandbox: 'read-only',
          approvalPolicy: 'never',
          ephemeral: true,
          baseInstructions: options.repoTools
            ? 'Use only repo_list, repo_read and repo_write for the attached project. Reads are scoped. Every write waits for exact human approval. Never retry an uncertain write. Native file tools, shell, web and delegation are unavailable.'
            : 'Respond to the supplied text only. Tools, commands, files, web access and delegation are unavailable. Do not attempt to use them.',
          ...(options.repoTools ? { dynamicTools: REPO_TOOL_SPECS, environments: [] } : {}),
        }),
      );
      check(object(started.sandbox).type === 'readOnly' && started.approvalPolicy === 'never');
      await verifyInstructionSources(started.instructionSources, env);
      result.threadId = string(object(started.thread).id);
      phase = 'mcp-verification';
      const mcp = object(
        await connection.rpc('mcpServerStatus/list', { threadId: result.threadId, limit: 100 }),
      );
      check(
        !mcp.nextCursor &&
          array(mcp.data).every((value) => {
            const server = object(value);
            return (
              Object.keys(object(server.tools ?? {})).length === 0 &&
              array(server.resources ?? []).length === 0
            );
          }),
      );
      turnRequested = true;
      phase = 'turn';
      const turn = object(
        await connection.rpc('turn/start', {
          threadId: result.threadId,
          effort: 'low',
          input: [{ type: 'text', text: options.prompt }],
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
        }),
      );
      result.turnId = string(object(turn.turn).id);
      turnReady.resolve();
      connection.setTurn(result.threadId, result.turnId);
      for (const event of beforeResponse) await notification(event.method, event.params);
      beforeResponse.length = 0;
      await connection.race(completed.promise);
      connection.healthy();
      result.status = 'completed';
    } catch (error) {
      if (!options.signal?.aborted) {
        const safe = error instanceof CodexRuntimeError ? error : new CodexRuntimeError('setup');
        safe.phase = phase;
        throw safe;
      }
    } finally {
      toolAbort.abort();
      await connection?.close();
    }
    return result;
  };
}

export const startCodexTurn = createCodexAdapter();
