import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { z } from 'zod';
import {
  LIVE_EFFORTS,
  type LiveAgent,
  type LiveData,
  type LiveHandlers,
  type LiveItemStatus,
  type LiveItemUpdate,
  type LiveModelList,
  type LiveSkill,
  type LiveTokenUsage,
  type LiveTool,
  type LiveTurnOptions,
  type LiveTurnResult,
  liveEnvironment,
  SkillRefusedError,
  tokenCount,
  truncate,
  untilAborted,
  withTimeout,
} from './live.js';

type Json = Record<string, unknown>;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const DETAIL_BYTES = 64 * 1024;

/**
 * Normalizes Codex's cumulative `tokenUsage.total` for a thread. Codex documents cached tokens as
 * part of `inputTokens`, so fresh input is input minus cached and cache-write tokens. UNVERIFIED:
 * a local probe only ever reported cached 0. Reasoning tokens are already inside `outputTokens`,
 * so they are not added.
 */
export function codexTokenUsage(total: unknown): LiveTokenUsage | undefined {
  if (!total || typeof total !== 'object') return undefined;
  const t = total as Record<string, unknown>;
  const cacheRead = tokenCount(t.cachedInputTokens);
  const cacheWrite = tokenCount(t.cacheWriteInputTokens);
  return {
    scope: 'thread',
    input: Math.max(0, tokenCount(t.inputTokens) - cacheRead - cacheWrite),
    output: tokenCount(t.outputTokens),
    cacheRead,
    cacheWrite,
  };
}
function record(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}
function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
const SKILL_GATE_MS = 15_000;
const realpathOr = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * Codex loads a picked skill only when its own listing has the same file under the same name,
 * enabled and not from a plugin. Returns the path Codex reports for it. A same-named skill at
 * another path is never a substitute. Every refusal, timeout included, is a SkillRefusedError.
 */
export async function requireCodexSkill(
  connection: { request(method: string, params: Json): Promise<Json> },
  cwd: string,
  skill: LiveSkill,
  signal?: AbortSignal,
  timeoutMs = SKILL_GATE_MS,
): Promise<string> {
  let listed: Json;
  try {
    const request = connection.request('skills/list', { cwds: [cwd], forceReload: true });
    listed = await withTimeout(
      signal ? untilAborted(request, signal) : request,
      timeoutMs,
      'Codex did not list its skills in time',
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new SkillRefusedError(
      `Could not confirm the skill ${skill.name}: ${error instanceof Error ? error.message : 'Codex failed'}. Nothing was sent.`,
    );
  }
  const wanted = realpathOr(skill.path);
  const found = (Array.isArray(listed.data) ? listed.data.map(record) : [])
    .flatMap((entry) => (Array.isArray(entry.skills) ? entry.skills.map(record) : []))
    .find((entry) => realpathOr(str(entry.path)) === wanted);
  if (!found || str(found.name) !== skill.name)
    throw new SkillRefusedError(
      `Codex does not load the skill ${skill.name} from this folder. Nothing was sent.`,
    );
  if (found.pluginId)
    throw new SkillRefusedError(
      `Codex loads the skill ${skill.name} from a plugin, which this workspace does not pick. Nothing was sent.`,
    );
  if (found.enabled !== true)
    throw new SkillRefusedError(`Codex has the skill ${skill.name} turned off. Nothing was sent.`);
  return str(found.path);
}

function status(value: unknown): LiveItemStatus {
  if (value === 'completed') return 'complete';
  if (value === 'failed') return 'failed';
  if (value === 'declined') return 'declined';
  return 'running';
}

/** Minimal JSON-RPC 2.0 over JSONL stdio, as spoken by `codex app-server`. */
class Rpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private buffer = Buffer.alloc(0);
  private counter = 0;
  exited = false;
  readonly done: Promise<void>;
  constructor(
    executable: string,
    cwd: string,
    private readonly onNotification: (method: string, params: Json) => void,
    private readonly onRequest: (method: string, params: Json) => Promise<unknown>,
  ) {
    this.child = spawn(executable, ['app-server'], {
      cwd,
      env: liveEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.done = new Promise((resolve) => {
      const finish = () => {
        if (this.exited) return;
        this.exited = true;
        for (const request of this.pending.values()) request.reject(new Error('Codex exited'));
        this.pending.clear();
        resolve();
      };
      this.child.once('exit', finish);
      this.child.once('error', finish);
    });
    this.child.stdin.on('error', () => {});
    // Drain stderr so a chatty runtime cannot block on a full pipe.
    this.child.stderr.on('data', () => {});
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      let newline = this.buffer.indexOf(10);
      while (newline !== -1) {
        const line = this.buffer.subarray(0, newline);
        this.buffer = this.buffer.subarray(newline + 1);
        this.receive(line);
        newline = this.buffer.indexOf(10);
      }
      if (this.buffer.length > MAX_LINE_BYTES) this.kill();
    });
  }
  private write(message: unknown) {
    if (!this.exited) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  private receive(line: Buffer) {
    let message: Json;
    try {
      message = record(JSON.parse(line.toString('utf8')));
    } catch {
      return;
    }
    const method = str(message.method);
    if (message.id !== undefined && method) {
      const id = message.id;
      this.onRequest(method, record(message.params)).then(
        (result) => this.write({ id, result }),
        (error: Error) => this.write({ id, error: { code: -32601, message: error.message } }),
      );
    } else if (message.id !== undefined) {
      const request = this.pending.get(Number(message.id));
      if (!request) return;
      this.pending.delete(Number(message.id));
      if (message.error !== undefined)
        request.reject(new Error(str(record(message.error).message) || 'Codex request failed'));
      else request.resolve(message.result);
    } else if (method) {
      this.onNotification(method, record(message.params));
    }
  }
  request(method: string, params: Json): Promise<Json> {
    if (this.exited) return Promise.reject(new Error('Codex exited'));
    const id = ++this.counter;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(record(value)), reject });
      this.write({ id, method, params });
    });
  }
  notify(method: string, params: Json) {
    this.write({ method, params });
  }
  kill() {
    if (!this.exited) this.child.kill('SIGTERM');
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 2000);
    void this.done.then(() => clearTimeout(timer));
  }
}

interface ActiveTurn {
  handlers: LiveHandlers;
  tools: LiveTool[];
  signal: AbortSignal;
  turnId: string | null;
  error: string | null;
  finish: (result: LiveTurnResult) => void;
  /** Latest diff per file-change item, so its approval can show what will change. */
  diffs: Map<string, string>;
}

function describeItem(
  item: Json,
  completed: boolean,
  diffs: Map<string, string>,
): LiveItemUpdate | null {
  const key = str(item.id);
  if (!key) return null;
  switch (item.type) {
    case 'agentMessage':
      return {
        key,
        kind: 'assistant',
        status: completed ? 'complete' : 'running',
        text: str(item.text),
      };
    case 'reasoning': {
      const summary = Array.isArray(item.summary) ? item.summary.map(str).join('\n\n') : '';
      return { key, kind: 'reasoning', status: completed ? 'complete' : 'running', text: summary };
    }
    case 'plan':
      return {
        key,
        kind: 'reasoning',
        status: completed ? 'complete' : 'running',
        text: str(item.text),
      };
    case 'commandExecution':
      return {
        key,
        kind: 'command',
        status: status(item.status),
        text: str(item.command),
        detail:
          item.aggregatedOutput == null ? null : truncate(str(item.aggregatedOutput), DETAIL_BYTES),
        data: {
          cwd: str(item.cwd) || null,
          exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
          durationMs: typeof item.durationMs === 'number' ? item.durationMs : null,
        },
      };
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes.map(record) : [];
      const diff = changes
        .map(
          (change) =>
            `${str(record(change.kind).type) || 'update'} ${str(change.path)}\n${str(change.diff)}`,
        )
        .join('\n');
      diffs.set(key, diff);
      return {
        key,
        kind: 'fileChange',
        status: status(item.status),
        text: changes.map((change) => str(change.path)).join(', ') || 'File changes',
        detail: truncate(diff, DETAIL_BYTES),
        data: { files: changes.length },
      };
    }
    case 'dynamicToolCall': {
      const output = Array.isArray(item.contentItems)
        ? item.contentItems.map((part) => str(record(part).text)).join('\n')
        : null;
      const args = record(item.arguments);
      const subject = str(args.title) || str(args.question) || str(args.kind) || str(args.taskId);
      return {
        key,
        kind: 'tool',
        status:
          item.status === 'inProgress'
            ? 'running'
            : item.success === false
              ? 'failed'
              : status(item.status),
        text: subject ? `${str(item.tool)} · ${subject}` : str(item.tool),
        detail: truncate(
          JSON.stringify({ arguments: item.arguments, result: output }, null, 2),
          DETAIL_BYTES,
        ),
        data: { tool: str(item.tool), workspace: true },
      };
    }
    case 'mcpToolCall':
      return {
        key,
        kind: 'tool',
        status: status(item.status),
        text: `${str(item.server)} · ${str(item.tool)}`,
        detail: truncate(
          JSON.stringify(
            { arguments: item.arguments, result: item.result ?? item.error ?? null },
            null,
            2,
          ),
          DETAIL_BYTES,
        ),
      };
    case 'webSearch':
      return {
        key,
        kind: 'tool',
        status: completed ? 'complete' : 'running',
        text: 'Web search',
        detail: str(item.query) || null,
      };
    case 'contextCompaction':
      return { key, kind: 'notice', status: 'complete', text: 'Context compacted' };
    case 'userMessage':
    case 'hookPrompt':
      return null;
    default:
      return {
        key,
        kind: 'tool',
        status: completed ? 'complete' : 'running',
        text: str(item.type) || 'Tool',
      };
  }
}

/**
 * Thread config that turns off MCP servers, connectors (`apps`, `plugins`) and web search. The
 * keys are from the app-server config schema (`web_search: "disabled"`, `mcp_servers.<name>.enabled`)
 * and were checked against `mcpServerStatus/list` on a started thread.
 */
async function nativeToolsOff(connection: Rpc, cwd: string) {
  const read = await connection.request('config/read', { includeLayers: false, cwd });
  const servers = record(record(read.config).mcp_servers);
  return {
    web_search: 'disabled',
    features: { apps: false, plugins: false, remote_plugin: false },
    mcp_servers: Object.fromEntries(Object.keys(servers).map((name) => [name, { enabled: false }])),
  };
}

export function codexDynamicTools(tools: LiveTool[]) {
  return tools.map((entry) => {
    const { $schema: _, ...inputSchema } = z.toJSONSchema(entry.input) as Record<string, unknown>;
    return { type: 'function', name: entry.name, description: entry.description, inputSchema };
  });
}

/** One app-server per session; the native thread survives process restarts through thread/resume. */
/** Maps `model/list` rows, keeping only effort levels an agent file can store. */
export function codexModelList(rows: unknown[]): LiveModelList {
  let defaultModel: string | null = null;
  const models = rows
    .map(record)
    .filter((row) => str(row.model))
    .map((row) => {
      const id = str(row.model);
      if (row.isDefault === true) defaultModel = id;
      const offered = Array.isArray(row.supportedReasoningEfforts)
        ? row.supportedReasoningEfforts.map((effort) => str(record(effort).reasoningEffort))
        : [];
      const defaultEffort = str(row.defaultReasoningEffort);
      return {
        id,
        label: str(row.displayName) || id,
        description: str(row.description),
        resolves: null,
        efforts: offered.filter((effort) => LIVE_EFFORTS.has(effort)),
        defaultEffort: LIVE_EFFORTS.has(defaultEffort) ? defaultEffort : null,
      };
    });
  return { defaultModel, models };
}

/** Asks the installed Codex which models it offers, without starting a thread. */
export async function listCodexModels(options: {
  cwd: string;
  executable?: string;
  timeoutMs?: number;
}): Promise<LiveModelList> {
  const rpc = new Rpc(
    options.executable ?? 'codex',
    options.cwd,
    () => {},
    async () => {
      throw new Error('Not supported while listing models');
    },
  );
  const list = async () => {
    await rpc.request('initialize', {
      clientInfo: { name: 'ai_workspace', title: 'AI Workspace', version: '0.0.0' },
    });
    rpc.notify('initialized', {});
    const rows: unknown[] = [];
    let cursor = '';
    for (let page = 0; page < 5; page++) {
      const result = await rpc.request('model/list', {
        limit: 100,
        includeHidden: false,
        ...(cursor ? { cursor } : {}),
      });
      if (Array.isArray(result.data)) rows.push(...result.data);
      cursor = str(result.nextCursor);
      if (!cursor) break;
    }
    return codexModelList(rows);
  };
  try {
    return await withTimeout(
      list(),
      options.timeoutMs ?? 20_000,
      'Codex did not list its models in time',
    );
  } finally {
    rpc.kill();
  }
}

export function createCodexLiveAgent(executable = 'codex'): LiveAgent {
  let rpc: Rpc | null = null;
  let rpcCwd = '';
  let rpcExperimental = false;
  let loadedThread: string | null = null;
  let active: ActiveTurn | null = null;

  // Latest cumulative usage per thread. It can arrive after `turn/completed`, so it is kept even
  // with no turn active; the next turn's delta then includes it. Keyed so that a child thread's
  // update cannot replace the session thread's total.
  const latestUsage = new Map<string, LiveTokenUsage>();
  const notification = (method: string, params: Json) => {
    if (method === 'thread/tokenUsage/updated') {
      const usage = codexTokenUsage(record(params.tokenUsage).total);
      const threadId = str(params.threadId);
      if (usage && threadId) latestUsage.set(threadId, usage);
    }
    const turn = active;
    if (!turn) return;
    if (loadedThread && params.threadId !== undefined && params.threadId !== loadedThread) return;
    switch (method) {
      case 'item/started':
      case 'item/completed': {
        const update = describeItem(record(params.item), method === 'item/completed', turn.diffs);
        if (update) turn.handlers.item(update);
        return;
      }
      case 'item/agentMessage/delta':
        turn.handlers.delta(str(params.itemId), 'assistant', str(params.delta));
        return;
      case 'item/reasoning/summaryTextDelta':
        turn.handlers.delta(str(params.itemId), 'reasoning', str(params.delta));
        return;
      case 'item/reasoning/summaryPartAdded':
        turn.handlers.delta(str(params.itemId), 'reasoning', '\n\n');
        return;
      case 'item/commandExecution/outputDelta':
        turn.handlers.delta(str(params.itemId), 'command', str(params.delta));
        return;
      case 'error': {
        if (params.willRetry === true) return;
        turn.error = str(record(params.error).message) || 'Codex reported an error';
        return;
      }
      case 'turn/completed': {
        const done = record(params.turn);
        if (turn.turnId && done.id !== turn.turnId) return;
        const error = str(record(done.error).message) || turn.error;
        turn.finish(
          done.status === 'completed'
            ? { status: 'completed', error: null }
            : done.status === 'interrupted'
              ? { status: 'interrupted', error: null }
              : { status: 'failed', error: error || 'Codex turn failed' },
        );
        return;
      }
    }
  };

  const request = async (method: string, params: Json): Promise<unknown> => {
    const turn = active;
    const ask = async (approval: Parameters<LiveHandlers['approval']>[0]) =>
      turn && !turn.signal.aborted ? turn.handlers.approval(approval, turn.signal) : 'deny';
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const decision = await ask({
          key: str(params.approvalId) || str(params.itemId),
          action: 'command',
          title: 'Run a command',
          detail: str(params.command) || null,
          data: {
            cwd: str(params.cwd) || null,
            reason: str(params.reason) || null,
          } satisfies LiveData,
        });
        return { decision: decision === 'approve' ? 'accept' : 'decline' };
      }
      case 'item/fileChange/requestApproval': {
        const itemId = str(params.itemId);
        const decision = await ask({
          key: itemId,
          action: 'fileChange',
          title: 'Apply file changes',
          detail: truncate(turn?.diffs.get(itemId) ?? str(params.reason), DETAIL_BYTES) || null,
          data: { reason: str(params.reason) || null, grantRoot: str(params.grantRoot) || null },
        });
        return { decision: decision === 'approve' ? 'accept' : 'decline' };
      }
      case 'execCommandApproval':
      case 'applyPatchApproval': {
        const decision = await ask({
          key: str(params.callId) || `${method}-${Date.now()}`,
          action: method === 'execCommandApproval' ? 'command' : 'fileChange',
          title: method === 'execCommandApproval' ? 'Run a command' : 'Apply file changes',
          detail: truncate(
            JSON.stringify(params.command ?? params.fileChanges ?? null, null, 2),
            DETAIL_BYTES,
          ),
        });
        return { decision: decision === 'approve' ? 'approved' : 'abort' };
      }
      case 'item/tool/call': {
        const entry = turn?.tools.find((candidate) => candidate.name === str(params.tool));
        const reply = (text: string, success: boolean) => ({
          contentItems: [{ type: 'inputText', text }],
          success,
        });
        if (!turn || !entry || turn.signal.aborted)
          return reply(`Tool ${str(params.tool)} is not available`, false);
        const parsed = entry.input.safeParse(params.arguments ?? {});
        if (!parsed.success)
          return reply(`Invalid arguments: ${z.prettifyError(parsed.error)}`, false);
        try {
          const result = await entry.call(parsed.data, turn.signal);
          return reply(result.text, !result.isError);
        } catch (error) {
          return reply(error instanceof Error ? error.message : 'The tool failed', false);
        }
      }
      // Extra sandbox grants, questions and MCP forms are not offered in this workbench yet.
      case 'item/permissions/requestApproval':
        return { permissions: {}, scope: 'turn' };
      case 'item/tool/requestUserInput':
        return { answers: {} };
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null };
      default:
        throw new Error(`Unsupported request: ${method}`);
    }
  };

  // Dynamic tools are an experimental app-server API that must be negotiated at initialize.
  const ensure = async (cwd: string, experimental: boolean) => {
    if (rpc && !rpc.exited && rpcCwd === cwd && rpcExperimental === experimental) return rpc;
    rpc?.kill();
    loadedThread = null;
    const next = new Rpc(executable, cwd, notification, request);
    rpc = next;
    rpcCwd = cwd;
    rpcExperimental = experimental;
    void next.done.then(() => {
      if (rpc === next) {
        rpc = null;
        loadedThread = null;
      }
      active?.finish({ status: 'failed', error: active.error ?? 'Codex exited unexpectedly' });
    });
    await next.request('initialize', {
      clientInfo: { name: 'ai_workspace', title: 'AI Workspace', version: '0.0.0' },
      ...(experimental
        ? { capabilities: { experimentalApi: true, requestAttestation: false } }
        : {}),
    });
    next.notify('initialized', {});
    return next;
  };

  return {
    async turn(options: LiveTurnOptions): Promise<LiveTurnResult> {
      if (active) throw new Error('A turn is already running');
      let finish!: (result: LiveTurnResult) => void;
      const finished = new Promise<LiveTurnResult>((resolve) => {
        finish = resolve;
      });
      const turn: ActiveTurn = {
        handlers: options.handlers,
        tools: options.tools ?? [],
        signal: options.signal,
        turnId: null,
        error: null,
        diffs: new Map(),
        finish: (result) => {
          if (active === turn) active = null;
          const usage = loadedThread ? latestUsage.get(loadedThread) : undefined;
          finish(usage ? { ...result, usage } : result);
        },
      };
      active = turn;
      // Ask keeps the workspace read-only so every write or command escalates to a person;
      // Auto lets the runtime edit inside the workspace and still asks to go beyond it.
      const readOnly = options.permission === 'ask' || !!options.restrictions?.readOnly;
      const sandboxPolicy = readOnly
        ? { type: 'readOnly', networkAccess: false }
        : {
            type: 'workspaceWrite',
            writableRoots: [],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          };
      // A read-only coordinator never asks: what the sandbox refuses simply fails.
      const approvalPolicy = options.restrictions?.readOnly ? 'never' : 'on-request';
      let interruptTimer: ReturnType<typeof setTimeout> | undefined;
      const interrupt = () => {
        const current = rpc;
        if (current && loadedThread && turn.turnId)
          void current
            .request('turn/interrupt', { threadId: loadedThread, turnId: turn.turnId })
            .catch(() => {});
        // A runtime that ignores interrupt is stopped; its thread resumes on the next turn.
        interruptTimer = setTimeout(() => {
          current?.kill();
          turn.finish({ status: 'interrupted', error: null });
        }, 10_000);
      };
      options.signal.addEventListener('abort', interrupt, { once: true });
      try {
        const connection = await ensure(options.cwd, turn.tools.length > 0);
        // Checked before any thread or turn request, so a refused skill starts nothing.
        const skillPath = options.skill
          ? await requireCodexSkill(connection, options.cwd, options.skill, options.signal)
          : null;
        if (!loadedThread || loadedThread !== options.threadId) {
          // Review agents get no MCP servers (the person's own, or connectors) and no web search.
          // Codex has no switch for all MCP servers, so each configured one is disabled by name.
          const isolation = options.restrictions?.noNativeTools
            ? await nativeToolsOff(connection, options.cwd)
            : {};
          const params = {
            cwd: options.cwd,
            approvalPolicy,
            approvalsReviewer: 'user',
            sandbox: readOnly ? 'read-only' : 'workspace-write',
            developerInstructions: options.instructions.trim() || null,
            serviceName: 'ai_workspace',
            ...(options.model ? { model: options.model } : {}),
            // No session delegates through the runtime. `features.multi_agent*` cannot remove
            // subagent tools the model enables; this can.
            config: { agents: { enabled: false }, ...isolation },
          };
          // Dynamic tools are fixed at thread start and persist across thread/resume.
          const started = options.threadId
            ? await connection.request('thread/resume', {
                ...params,
                threadId: options.threadId,
                excludeTurns: true,
              })
            : await connection.request('thread/start', {
                ...params,
                ...(turn.tools.length ? { dynamicTools: codexDynamicTools(turn.tools) } : {}),
              });
          loadedThread = str(record(started.thread).id);
          if (!loadedThread) throw new Error('Codex did not return a thread');
          options.handlers.thread(loadedThread, str(started.model) || null);
        }
        if (options.signal.aborted) return { status: 'interrupted', error: null };
        const started = await connection.request('turn/start', {
          threadId: loadedThread,
          input: [
            { type: 'text', text: options.text, text_elements: [] },
            ...(options.skill && skillPath
              ? [{ type: 'skill', name: options.skill.name, path: skillPath }]
              : []),
          ],
          cwd: options.cwd,
          approvalPolicy,
          sandboxPolicy,
          ...(options.model ? { model: options.model } : {}),
          ...(options.effort ? { effort: options.effort } : {}),
        });
        turn.turnId = str(record(started.turn).id) || null;
        if (options.signal.aborted) interrupt();
        return await finished;
      } catch (error) {
        const result: LiveTurnResult = options.signal.aborted
          ? { status: 'interrupted', error: null }
          : error instanceof SkillRefusedError
            ? { status: 'refused', error: error.message }
            : { status: 'failed', error: error instanceof Error ? error.message : 'Codex failed' };
        turn.finish(result);
        return result;
      } finally {
        clearTimeout(interruptTimer);
        options.signal.removeEventListener('abort', interrupt);
        if (active === turn) active = null;
      }
    },
    async close() {
      const current = rpc;
      rpc = null;
      loadedThread = null;
      if (!current) return;
      current.kill();
      await current.done;
    },
  };
}
