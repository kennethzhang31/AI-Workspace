import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import {
  type LiveAgent,
  type LiveApproval,
  type LiveItemKind,
  type LiveItemStatus,
  type LiveModelList,
  type LivePermission,
  type LiveRestrictions,
  type LiveSkill,
  type LiveTokenUsage,
  type LiveTurnOptions,
  type LiveTurnResult,
  liveEnvironment,
  SkillRefusedError,
  tokenCount,
  truncate,
  withTimeout,
} from './live.js';
import { startWorkspaceBridge, type WorkspaceBridge } from './opencode-mcp.js';

type Json = Record<string, unknown>;
const MAX_BLOCK_BYTES = 16 * 1024 * 1024;
const TEXT_BYTES = 256 * 1024;
const DETAIL_BYTES = 64 * 1024;
const STARTUP_MS = 30_000;
const REQUEST_MS = 30_000;
const ABORT_MS = 10_000;
const CONNECT_MS = 30_000;
const SKILL_BYTES = 256 * 1024;
/** The MCP server name OpenCode registers the workspace tools under; its tools are `<server>_<name>`. */
const WORKSPACE_SERVER = 'aiws_harness';
/** OpenCode calls a workspace tool this, replacing characters outside letters, digits, `_` and `-`. */
const workspaceToolName = (name: string) =>
  `${WORKSPACE_SERVER}_${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
/** OpenCode's own limit on one MCP call is 60 s; a tool such as task_ask can wait on a person. */
const MCP_TIMEOUT_MS = 30 * 60 * 1000;
const exec = promisify(execFile);

function record(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}
function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Tools that only read the workspace; they never need a decision. */
const READ_TOOLS = ['read', 'glob', 'grep', 'list', 'todowrite', 'todoread', 'lsp'];
/**
 * The permission ruleset. Rules apply in order and the last match wins. Everything follows `*`
 * (ask or allow), reads are always allowed, workspace tools never prompt, and paths outside the
 * workspace ask. OpenCode's own delegation, skills and questions are always off: this application
 * owns agents and skills, and nobody could answer a question. Read-only sessions keep only the
 * reading tools and no web or outside paths; sessions without native tools keep only the
 * workspace tools. Each workspace tool is allowed by its exact name. A read-only session may also
 * read the picked skill's own folder, which is outside the workspace.
 */
type Rule = 'ask' | 'allow' | 'deny' | Record<string, 'ask' | 'allow' | 'deny'>;
export function openCodePermissions(
  permission: LivePermission,
  restrictions?: LiveRestrictions | null,
  workspaceTools: string[] = [],
  skillDirectory: string | null = null,
): Record<string, Rule> {
  const readOnly = !!restrictions?.readOnly;
  const bare = !!restrictions?.noNativeTools;
  const rules: Record<string, Rule> = {
    '*': readOnly || bare ? 'deny' : permission === 'auto' ? 'allow' : 'ask',
  };
  if (!bare) for (const tool of READ_TOOLS) rules[tool] = 'allow';
  for (const name of workspaceTools) rules[workspaceToolName(name)] = 'allow';
  rules.external_directory =
    readOnly && !bare && skillDirectory
      ? { '*': 'deny', [`${skillDirectory}/*`]: 'allow' }
      : readOnly || bare
        ? 'deny'
        : 'ask';
  if (readOnly || bare) {
    rules.webfetch = 'deny';
    rules.websearch = 'deny';
  }
  rules.question = 'deny';
  rules.task = 'deny';
  rules.skill = 'deny';
  return rules;
}

/** Normalizes a step's `tokens`: `input` is already fresh input, reasoning tokens count as output. */
export function openCodeTokenUsage(tokens: unknown): LiveTokenUsage {
  const t = record(tokens);
  const cache = record(t.cache);
  return {
    scope: 'turn',
    input: tokenCount(t.input),
    output: tokenCount(t.output) + tokenCount(t.reasoning),
    cacheRead: tokenCount(cache.read),
    cacheWrite: tokenCount(cache.write),
  };
}

/** Parses `opencode models`: one `provider/model` per line. */
export function openCodeModelList(stdout: string): LiveModelList {
  const seen = new Set<string>();
  const models = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[^\s/]+\/\S+$/.test(line) && !seen.has(line) && seen.add(line))
    .map((id) => ({
      id,
      label: id,
      description: '',
      resolves: null,
      efforts: [],
      defaultEffort: null,
    }));
  return { defaultModel: null, models };
}

/** Asks the installed OpenCode which models it offers, without starting a server. */
export async function listOpenCodeModels(options: {
  cwd: string;
  executable?: string;
  timeoutMs?: number;
}): Promise<LiveModelList> {
  const { stdout } = await exec(options.executable ?? 'opencode', ['models'], {
    cwd: options.cwd,
    env: liveEnvironment(),
    timeout: options.timeoutMs ?? 20_000,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
  });
  return openCodeModelList(stdout);
}

interface Server {
  child: ChildProcess;
  url: string;
  key: string;
  exited: boolean;
  done: Promise<void>;
}

function toolKind(tool: string): LiveItemKind {
  if (tool === 'bash') return 'command';
  if (['edit', 'write', 'patch', 'multiedit', 'apply_patch'].includes(tool)) return 'fileChange';
  return 'tool';
}

/** The frontmatter `name` of a SKILL.md, or an empty string. */
function skillName(content: string): string {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? '';
  const line = /^name:\s*(.*?)\s*$/m.exec(head)?.[1] ?? '';
  return line.replace(/^(["'])(.*)\1$/, '$2');
}

/**
 * Reads the picked skill so it can be added to the system prompt. A missing, unreadable or
 * oversized file, or one whose frontmatter name differs from the picked name, refuses the turn.
 */
async function loadSkill(skill: LiveSkill): Promise<string> {
  const refuse = (reason: string) =>
    new SkillRefusedError(`Could not load the skill ${skill.name}: ${reason}. Nothing was sent.`);
  let content: string;
  try {
    if ((await stat(skill.path)).size > SKILL_BYTES) throw refuse('the file is too large');
    const handle = await open(skill.path, 'r');
    try {
      const buffer = Buffer.alloc(SKILL_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > SKILL_BYTES) throw refuse('the file is too large');
      content = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof SkillRefusedError) throw error;
    throw refuse('the file cannot be read');
  }
  if (skillName(content) !== skill.name)
    throw refuse(`the file is named ${skillName(content) || 'nothing'}`);
  return `The person picked the skill "${skill.name}". Its base directory is ${dirname(skill.path)}; resolve relative paths in it from there. Follow it for this turn.\n\n${content}`;
}

export function createOpenCodeLiveAgent(
  executable = 'opencode',
  settings: { connectMs?: number; abortMs?: number } = {},
): LiveAgent {
  // The server's own credential: every request carries it as basic auth.
  const password = randomBytes(24).toString('hex');
  const headers = {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
    'content-type': 'application/json',
  };
  let server: Server | null = null;
  let starting: Promise<Server> | null = null;
  let startingChild: ChildProcess | null = null;
  let closed = false;
  // A harness-only agent: the owner's project config cannot name it, so it cannot loosen its rules.
  const agentName = `aiws_${randomBytes(8).toString('hex')}`;
  let busy = false;
  let activeEvents: { close: () => void } | null = null;
  let bridge: WorkspaceBridge | null = null;

  const api = async (
    url: string,
    path: string,
    method = 'GET',
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* Not JSON; the status says enough. */
    }
    return { status: response.status, json };
  };

  const halt = async (current: Server | null) => {
    if (!current || current.exited) return;
    // As with Codex: ask politely, then force it.
    current.child.kill('SIGTERM');
    const timer = setTimeout(() => current.child.kill('SIGKILL'), 2000);
    await current.done;
    clearTimeout(timer);
  };
  const stop = async () => {
    const current = server;
    server = null;
    await halt(current);
  };

  const start = async (cwd: string, config: Json, key: string): Promise<Server> => {
    const inherited = liveEnvironment();
    for (const name of [
      'OPENCODE_PERMISSION',
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_SERVER_USERNAME',
      'OPENCODE_SERVER_PASSWORD',
    ])
      delete inherited[name];
    // The harness owns the configuration: a repository's opencode.json must not start MCP
    // servers, loosen permissions or change behavior in any session.
    inherited.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
    const child = spawn(executable, ['serve', '--pure', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd,
      env: {
        ...inherited,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
        // Merged after every other config source, so nothing inherited can loosen the ruleset.
        OPENCODE_PERMISSION: JSON.stringify(config.permission),
        OPENCODE_SERVER_USERNAME: 'opencode',
        OPENCODE_SERVER_PASSWORD: password,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    startingChild = child;
    const next: Server = { child, url: '', key, exited: false, done: Promise.resolve() };
    next.done = new Promise<void>((resolve) => {
      const finish = () => {
        next.exited = true;
        resolve();
      };
      child.once('exit', finish);
      child.once('error', finish);
    });
    const { done } = next;
    let tail = '';
    const url = await withTimeout(
      new Promise<string>((resolve, reject) => {
        let output = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          if (output.length > 64 * 1024) return;
          output += chunk.toString('utf8');
          const found = /listening on (http:\/\/\S+)/.exec(output);
          if (found?.[1]) resolve(found[1]);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          tail = `${tail}${chunk.toString('utf8')}`.slice(-2048);
        });
        child.once('error', (error) => reject(error));
        void done.then(() =>
          reject(new Error(`OpenCode exited before it was ready${tail ? `: ${tail.trim()}` : ''}`)),
        );
      }),
      STARTUP_MS,
      'OpenCode did not start in time',
    ).catch((error: unknown) => {
      child.kill('SIGKILL');
      throw error;
    });
    next.url = url;
    // The listening line can precede readiness; retry the health check briefly.
    const deadline = Date.now() + STARTUP_MS;
    for (;;) {
      try {
        if ((await api(url, '/global/health')).status === 200) break;
      } catch {
        /* Retried below. */
      }
      if (next.exited || Date.now() > deadline) {
        child.kill('SIGKILL');
        throw new Error('OpenCode did not become healthy');
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    void done.then(() => {
      if (server === next) server = null;
      // One hook per server, not per turn: a dead server ends the turn's event stream.
      activeEvents?.close();
    });
    return next;
  };

  const ensure = async (cwd: string, config: Json, toolNames: string[]): Promise<Server> => {
    if (closed) throw new Error('The OpenCode agent is closed');
    // OpenCode may cache the bridge's tool list, so a changed tool set means a fresh server.
    const key = JSON.stringify([cwd, config, toolNames]);
    if (server && !server.exited && server.key === key) return server;
    await stop();
    starting ??= start(cwd, config, key).finally(() => {
      starting = null;
      startingChild = null;
    });
    const next = await starting;
    // A close that came while the server was starting owns it: nothing may keep running.
    if (closed) {
      await halt(next);
      throw new Error('The OpenCode agent is closed');
    }
    server = next;
    return next;
  };

  /** The variants OpenCode lists for a model; effort maps to one only when the model has it. */
  const hasVariant = async (
    url: string,
    model: { providerID: string; modelID: string },
    name: string,
  ) => {
    try {
      const { json } = await api(url, '/config/providers');
      const provider = (
        Array.isArray(record(json).providers) ? (record(json).providers as unknown[]) : []
      )
        .map(record)
        .find((entry) => entry.id === model.providerID);
      return Object.hasOwn(record(record(record(provider?.models)[model.modelID]).variants), name);
    } catch {
      return false;
    }
  };

  /** Reads the server's event stream until `signal` aborts or the stream ends. */
  const subscribe = (
    url: string,
    onEvent: (event: Json) => void,
    onEnd: (error: Error | null) => void,
  ) => {
    const controller = new AbortController();
    let connect!: () => void;
    const connected = new Promise<void>((resolve) => {
      connect = resolve;
    });
    void (async () => {
      try {
        const response = await fetch(`${url}/event`, { headers, signal: controller.signal });
        if (!response.ok || !response.body)
          throw new Error(`OpenCode events failed: ${response.status}`);
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(chunk, { stream: true });
          let end = buffer.indexOf('\n\n');
          while (end >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const data = block
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n');
            if (data) {
              let event: Json | null = null;
              try {
                event = record(JSON.parse(data));
              } catch {
                /* A malformed event is skipped. */
              }
              if (event) {
                if (event.type === 'server.connected') connect();
                onEvent(event);
              }
            }
            end = buffer.indexOf('\n\n');
          }
          if (Buffer.byteLength(buffer) > MAX_BLOCK_BYTES)
            throw new Error('OpenCode event too large');
        }
        onEnd(null);
      } catch (error) {
        onEnd(
          controller.signal.aborted
            ? null
            : error instanceof Error
              ? error
              : new Error('Events failed'),
        );
      } finally {
        connect();
      }
    })();
    return { connected, close: () => controller.abort() };
  };

  /**
   * The MCP servers the owner's own OpenCode setup would load, read from the resolved config
   * (`opencode debug config`) so a session without native tools can switch each one off. A failure
   * is an error, not an empty list: those servers would otherwise stay on.
   */
  const userMcpServers = async (cwd: string): Promise<string[]> => {
    const inherited = liveEnvironment();
    inherited.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
    for (const name of [
      'OPENCODE_PERMISSION',
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_CONFIG_CONTENT',
    ])
      delete inherited[name];
    const { stdout } = await exec(executable, ['--pure', 'debug', 'config'], {
      cwd,
      env: inherited,
      timeout: 20_000,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    });
    return Object.keys(record(record(JSON.parse(stdout)).mcp));
  };

  return {
    async turn(options: LiveTurnOptions): Promise<LiveTurnResult> {
      if (busy) throw new Error('A turn is already running');
      busy = true;
      let events: ReturnType<typeof subscribe> | null = null;
      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const skill = options.skill ? await loadSkill(options.skill) : null;
        const tools = options.tools ?? [];
        const rules = openCodePermissions(
          options.permission,
          options.restrictions,
          tools.map((entry) => entry.name),
          options.skill ? dirname(options.skill.path) : null,
        );
        const mcp: Record<string, Json> = {};
        if (options.restrictions?.noNativeTools)
          for (const name of await userMcpServers(options.cwd)) mcp[name] = { enabled: false };
        if (tools.length) {
          bridge ??= await startWorkspaceBridge();
          mcp[WORKSPACE_SERVER] = {
            type: 'remote',
            url: bridge.url,
            headers: { Authorization: `Bearer ${bridge.token}` },
            enabled: true,
            timeout: MCP_TIMEOUT_MS,
          };
          bridge.setTurn({ tools, signal: options.signal });
        }
        const connection = await ensure(
          options.cwd,
          {
            permission: rules,
            // Only the harness's agent runs, with exactly this ruleset; the owner's own agents
            // (and a project's override of `build`) are never used.
            agent: { [agentName]: { mode: 'primary', permission: rules } },
            // OpenCode's own skills are never loaded; the harness injects the picked one.
            skills: { paths: [], urls: [] },
            ...(Object.keys(mcp).length ? { mcp } : {}),
          },
          tools.map((entry) => entry.name).sort(),
        );
        const { url } = connection;
        let sessionId = '';
        if (options.threadId) {
          const found = await api(url, `/session/${encodeURIComponent(options.threadId)}`);
          if (found.status === 200) sessionId = options.threadId;
          else if (found.status !== 404)
            throw new Error(`OpenCode session lookup failed: ${found.status}`);
        }
        if (!sessionId) {
          const created = await api(url, '/session', 'POST', {});
          sessionId = str(record(created.json).id);
          if (created.status !== 200 || !sessionId)
            throw new Error('OpenCode did not create a session');
        }
        const slash = (options.model ?? '').indexOf('/');
        const model =
          slash > 0 && slash < (options.model ?? '').length - 1
            ? {
                providerID: (options.model as string).slice(0, slash),
                modelID: (options.model as string).slice(slash + 1),
              }
            : null;
        options.handlers.thread(sessionId, model ? `${model.providerID}/${model.modelID}` : null);
        const variant =
          model && options.effort && (await hasVariant(url, model, options.effort))
            ? options.effort
            : null;

        let finish!: (result: LiveTurnResult) => void;
        const finished = new Promise<LiveTurnResult>((resolve) => {
          finish = resolve;
        });
        const workspaceNames = new Map(
          tools.map((entry) => [workspaceToolName(entry.name), entry.name]),
        );
        const roles = new Map<string, string>();
        const parts = new Map<string, 'assistant' | 'reasoning'>();
        const steps = new Set<string>();
        const declined = new Set<string>();
        const usage: LiveTokenUsage = {
          scope: 'turn',
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        };
        let counted = false;
        let error: string | null = null;
        let done = false;
        const complete = (result: LiveTurnResult) => {
          if (done) return;
          done = true;
          // A finished turn needs no abort deadline.
          clearTimeout(abortTimer);
          finish(counted && !result.usage ? { ...result, usage: { ...usage } } : result);
        };

        const answer = async (request: Json) => {
          const metadata = record(request.metadata);
          const permission = str(request.permission);
          const patterns = Array.isArray(request.patterns) ? request.patterns.map(str) : [];
          const action: LiveApproval['action'] =
            permission === 'bash' ? 'command' : permission === 'edit' ? 'fileChange' : 'tool';
          const detail =
            [
              str(metadata.command) || str(metadata.filepath) || patterns.join('\n'),
              str(metadata.diff),
            ]
              .filter(Boolean)
              .join('\n\n') || null;
          const decision = await options.handlers
            .approval(
              {
                key: str(request.id),
                action,
                title:
                  action === 'command'
                    ? 'Run a command'
                    : action === 'fileChange'
                      ? 'Apply file changes'
                      : `Use ${permission || 'a tool'}`,
                detail: detail === null ? null : truncate(detail, DETAIL_BYTES),
                data: { permission: permission || null },
              },
              options.signal,
            )
            .catch(() => 'deny' as const);
          if (options.signal.aborted) return;
          const callId = str(record(request.tool).callID);
          if (decision !== 'approve' && callId) declined.add(callId);
          await api(url, `/permission/${encodeURIComponent(str(request.id))}/reply`, 'POST', {
            reply: decision === 'approve' ? 'once' : 'reject',
          }).catch(() => {});
        };

        const onPart = (part: Json) => {
          const id = str(part.id);
          if (roles.get(str(part.messageID)) !== 'assistant' || !id) return;
          switch (part.type) {
            case 'text':
            case 'reasoning': {
              const kind = part.type === 'text' ? 'assistant' : 'reasoning';
              parts.set(id, kind);
              options.handlers.item({
                key: id,
                kind,
                status: record(part.time).end ? 'complete' : 'running',
                text: truncate(str(part.text), TEXT_BYTES),
              });
              return;
            }
            case 'tool': {
              const state = record(part.state);
              const input = record(state.input);
              const tool = str(part.tool);
              const workspaceTool = workspaceNames.get(tool);
              const workspace = workspaceTool !== undefined;
              const kind = toolKind(tool);
              const callId = str(part.callID);
              const failed = state.status === 'error';
              const status: LiveItemStatus =
                state.status === 'completed'
                  ? 'complete'
                  : failed
                    ? declined.has(callId)
                      ? 'declined'
                      : 'failed'
                    : 'running';
              const text =
                (kind === 'command' ? str(input.command) : '') ||
                str(state.title) ||
                str(input.filePath) ||
                tool ||
                'Tool';
              const detail = truncate(str(state.output) || str(state.error), DETAIL_BYTES);
              options.handlers.item({
                key: id,
                kind,
                status,
                text: truncate(text, TEXT_BYTES),
                detail: detail || null,
                data: {
                  tool: (workspaceTool ?? tool) || null,
                  callId: callId || null,
                  ...(workspace ? { workspace: true } : {}),
                },
              });
              return;
            }
            case 'step-finish': {
              if (steps.has(id)) return;
              steps.add(id);
              const step = openCodeTokenUsage(part.tokens);
              usage.input += step.input;
              usage.output += step.output;
              usage.cacheRead += step.cacheRead;
              usage.cacheWrite += step.cacheWrite;
              counted = true;
              return;
            }
          }
        };

        const onEvent = (event: Json) => {
          const props = record(event.properties);
          if (event.type === 'session.error' && !str(props.sessionID)) {
            // An error with no session belongs to the only turn this server is running.
            complete(
              options.signal.aborted
                ? { status: 'interrupted', error: null }
                : {
                    status: 'failed',
                    error:
                      str(record(record(props.error).data).message)
                        .split('\n')[0]
                        ?.trim() || 'OpenCode reported an error',
                  },
            );
            return;
          }
          if (event.type === 'permission.asked') {
            void answer(props);
            return;
          }
          if (str(props.sessionID) !== sessionId) return;
          switch (event.type) {
            case 'message.updated': {
              const info = record(props.info);
              if (str(info.id)) roles.set(str(info.id), str(info.role));
              return;
            }
            case 'message.part.updated':
              onPart(record(props.part));
              return;
            case 'message.part.delta': {
              const kind = parts.get(str(props.partID));
              if (kind && props.field === 'text')
                options.handlers.delta(str(props.partID), kind, str(props.delta));
              return;
            }
            case 'session.error': {
              const first = str(record(record(props.error).data).message)
                .split('\n')[0]
                ?.trim();
              error ??= first || 'OpenCode reported an error';
              return;
            }
            case 'session.idle':
              complete(
                options.signal.aborted
                  ? { status: 'interrupted', error: null }
                  : error
                    ? { status: 'failed', error }
                    : { status: 'completed', error: null },
              );
              return;
          }
        };
        events = subscribe(url, onEvent, (ended) => {
          complete(
            options.signal.aborted
              ? { status: 'interrupted', error: null }
              : { status: 'failed', error: ended?.message ?? 'OpenCode exited unexpectedly' },
          );
        });
        activeEvents = events;
        await withTimeout(
          events.connected,
          settings.connectMs ?? CONNECT_MS,
          'OpenCode did not open its event stream in time',
        );
        if (options.signal.aborted) return { status: 'interrupted', error: null };

        let aborting = false;
        onAbort = () => {
          // An abort can land during the prompt request and be seen again after it: act once.
          if (aborting) return;
          aborting = true;
          void api(url, `/session/${encodeURIComponent(sessionId)}/abort`, 'POST').catch(() => {});
          // A server that ignores the abort is stopped; its session resumes on the next turn.
          // Only this turn's server is stopped, never one a later turn started.
          abortTimer = setTimeout(() => {
            if (server === connection) server = null;
            void halt(connection);
            complete({ status: 'interrupted', error: null });
          }, settings.abortMs ?? ABORT_MS);
        };
        options.signal.addEventListener('abort', onAbort, { once: true });

        const system = [options.instructions.trim(), skill].filter(Boolean).join('\n\n');
        const prompted = await api(
          url,
          `/session/${encodeURIComponent(sessionId)}/prompt_async`,
          'POST',
          {
            parts: [{ type: 'text', text: options.text }],
            ...(system ? { system } : {}),
            // The harness agent carries the ruleset. Questions, delegation and OpenCode's own skills
            // stay off: nobody could answer, and this application owns agents and skills.
            agent: agentName,
            tools: { question: false, task: false, skill: false },
            ...(model ? { model } : {}),
            ...(variant ? { variant } : {}),
          },
        );
        if (prompted.status >= 300)
          complete({
            status: 'failed',
            error:
              str(record(record(prompted.json).data).message) ||
              `OpenCode rejected the prompt (${prompted.status})`,
          });
        if (options.signal.aborted) onAbort();
        return await finished;
      } catch (caught) {
        if (caught instanceof SkillRefusedError)
          return { status: 'refused', error: caught.message };
        return options.signal.aborted
          ? { status: 'interrupted', error: null }
          : {
              status: 'failed',
              error: caught instanceof Error ? caught.message : 'OpenCode failed',
            };
      } finally {
        clearTimeout(abortTimer);
        if (onAbort) options.signal.removeEventListener('abort', onAbort);
        events?.close();
        activeEvents = null;
        bridge?.setTurn(null);
        busy = false;
      }
    },
    async close() {
      closed = true;
      // A server still starting is killed, and whatever it became is stopped.
      startingChild?.kill('SIGKILL');
      await starting?.catch(() => {});
      await stop();
      await bridge?.close();
      bridge = null;
    },
  };
}
