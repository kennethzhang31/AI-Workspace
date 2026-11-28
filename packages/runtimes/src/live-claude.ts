import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import {
  createSdkMcpServer,
  type EffortLevel,
  type ModelInfo,
  type Options,
  query,
  type SDKUserMessage,
  tool,
} from '@anthropic-ai/claude-agent-sdk';
import {
  type LiveAgent,
  type LiveApproval,
  type LiveItemUpdate,
  type LiveModel,
  type LiveModelList,
  type LiveTokenUsage,
  type LiveTool,
  type LiveTurnOptions,
  type LiveTurnResult,
  liveEnvironment,
  tokenCount,
  truncate,
  untilAborted,
  withTimeout,
} from './live.js';

type Json = Record<string, unknown>;
const DETAIL_BYTES = 64 * 1024;
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const TOOL_SERVER = 'workspace';
const TOOL_PREFIX = `mcp__${TOOL_SERVER}__`;
/**
 * Native delegation, teammate messaging and worktree switching, which no session ever
 * gets (see docs/evidence/orchestration-spikes.md). Old names map to current ones in the SDK.
 */
export const CLAUDE_DELEGATION_TOOLS = [
  'Task',
  'Agent',
  'SendMessage',
  'ListAgents',
  'TaskStop',
  'EnterWorktree',
  'ExitWorktree',
];
export const CLAUDE_WRITE_TOOLS = ['Bash', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit'];
const EFFORTS = new Set<string>(['low', 'medium', 'high', 'xhigh', 'max']);

/** Session options that depend on the session's role, separated so they can be tested. */
export function claudeSessionOptions(
  turn: Pick<LiveTurnOptions, 'model' | 'effort' | 'tools' | 'restrictions'>,
  signal: AbortSignal,
): Partial<Options> {
  const options: Partial<Options> = {};
  if (turn.model) options.model = turn.model;
  if (turn.effort && EFFORTS.has(turn.effort)) options.effort = turn.effort as EffortLevel;
  if (turn.tools?.length) {
    options.mcpServers = {
      [TOOL_SERVER]: createSdkMcpServer({
        name: TOOL_SERVER,
        version: '0.0.0',
        tools: turn.tools.map((entry: LiveTool) =>
          tool(
            entry.name,
            entry.description,
            entry.input.shape,
            async (args) => {
              const result = await entry.call(args as Record<string, unknown>, signal);
              return {
                content: [{ type: 'text' as const, text: result.text }],
                ...(result.isError ? { isError: true } : {}),
              };
            },
            // Without this the model first spends a ToolSearch call to load deferred MCP tools.
            { alwaysLoad: true },
          ),
        ),
      }),
    };
    // Workspace tools carry no authority of their own, so they never ask.
    options.allowedTools = turn.tools.map((entry) => `${TOOL_PREFIX}${entry.name}`);
  }
  // No session delegates through the runtime: multi-agent work goes through the coordinator.
  options.disallowedTools = [
    ...CLAUDE_DELEGATION_TOOLS,
    ...(turn.restrictions?.readOnly ? CLAUDE_WRITE_TOOLS : []),
  ];
  if (turn.restrictions?.noNativeTools) {
    // No built-in tools at all, and only the MCP server above: not the user's own.
    options.tools = [];
    options.strictMcpConfig = true;
  }
  if (turn.restrictions) {
    // Repository settings could widen allowed tools or add hooks for every worker.
    options.settingSources = ['user'];
  }
  return options;
}

function record(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}
/** The SDK `result` message reports this turn's own usage (a resumed query is not cumulative). */
export function claudeTokenUsage(value: unknown): LiveTokenUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const usage = value as Record<string, unknown>;
  return {
    scope: 'turn',
    input: tokenCount(usage.input_tokens),
    output: tokenCount(usage.output_tokens),
    cacheRead: tokenCount(usage.cache_read_input_tokens),
    cacheWrite: tokenCount(usage.cache_creation_input_tokens),
  };
}
function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A readable one-line subject and detail for a native tool call. */
export function describeTool(name: string, input: Json): Omit<LiveItemUpdate, 'key' | 'status'> {
  if (name.startsWith(TOOL_PREFIX)) {
    const shown = name.slice(TOOL_PREFIX.length);
    const subject = str(input.title) || str(input.question) || str(input.kind) || str(input.taskId);
    return {
      kind: 'tool',
      text: subject ? `${shown} · ${subject}` : shown,
      detail: truncate(JSON.stringify(input, null, 2), DETAIL_BYTES),
      data: { tool: shown, workspace: true },
    };
  }
  if (name === 'Bash')
    return {
      kind: 'command',
      text: str(input.command),
      data: { description: str(input.description) || null },
    };
  if (EDIT_TOOLS.has(name)) {
    const path = str(input.file_path) || str(input.notebook_path);
    const detail =
      name === 'Write'
        ? str(input.content)
        : name === 'Edit'
          ? `- ${str(input.old_string).split('\n').join('\n- ')}\n+ ${str(input.new_string).split('\n').join('\n+ ')}`
          : JSON.stringify(input.edits ?? input, null, 2);
    return {
      kind: 'fileChange',
      text: path || name,
      detail: truncate(detail, DETAIL_BYTES),
      data: { tool: name },
    };
  }
  const subject =
    str(input.file_path) ||
    str(input.pattern) ||
    str(input.path) ||
    str(input.url) ||
    str(input.query) ||
    str(input.description);
  return {
    kind: 'tool',
    text: subject ? `${name} · ${subject}` : name,
    detail: truncate(JSON.stringify(input, null, 2), DETAIL_BYTES),
    data: { tool: name },
  };
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => record(block))
    .map((block) =>
      block.type === 'text' ? str(block.text) : block.type ? `[${str(block.type)}]` : '',
    )
    .join('\n');
}

let executable: Promise<string> | undefined;
function claudeExecutable() {
  executable ??= promisify(execFile)('which', ['claude'], {
    env: liveEnvironment(),
    timeout: 5000,
  }).then(({ stdout }) => {
    const path = stdout.trim();
    if (!isAbsolute(path)) throw new Error('Claude Code not found');
    return path;
  });
  executable.catch(() => {
    executable = undefined;
  });
  return executable;
}

/**
 * Maps `supportedModels()`. Aliases such as `opus` follow new releases; each also gets a pinned
 * row for the full ID it runs today, so an agent can choose to stay on that version. The
 * `default` row only names the model an empty `model` runs.
 */
export function claudeModelList(rows: ModelInfo[]): LiveModelList {
  let defaultModel: string | null = null;
  const aliases: LiveModel[] = [];
  const listed: LiveModel[] = [];
  for (const row of rows) {
    if (row.value === 'default') {
      defaultModel = row.resolvedModel ?? null;
      continue;
    }
    const resolves =
      row.resolvedModel && row.resolvedModel !== row.value ? row.resolvedModel : null;
    (resolves ? aliases : listed).push({
      id: row.value,
      label: row.displayName,
      description: row.description,
      resolves,
      efforts: (row.supportedEffortLevels ?? []).filter((effort) => EFFORTS.has(effort)),
      defaultEffort: null,
    });
  }
  const pinned = aliases
    .filter(
      (alias, index) =>
        !listed.some((row) => row.id === alias.resolves) &&
        aliases.findIndex((other) => other.resolves === alias.resolves) === index,
    )
    .map((alias) => ({ ...alias, id: alias.resolves ?? alias.id, resolves: null }));
  return { defaultModel, models: [...aliases, ...pinned, ...listed] };
}

/** Asks the installed Claude Code which models it offers, without starting a turn. */
export async function listClaudeModels(options: {
  cwd: string;
  executable?: string;
  timeoutMs?: number;
}): Promise<LiveModelList> {
  const controller = new AbortController();
  // A prompt that never sends a message: the session starts and answers control requests only.
  const idle: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        new Promise<IteratorResult<SDKUserMessage>>((resolve) =>
          controller.signal.addEventListener(
            'abort',
            () => resolve({ done: true, value: undefined }),
            { once: true },
          ),
        ),
    }),
  };
  try {
    const session = query({
      prompt: idle,
      options: {
        cwd: options.cwd,
        env: liveEnvironment(),
        pathToClaudeCodeExecutable: options.executable ?? (await claudeExecutable()),
        settingSources: ['user'],
        abortController: controller,
        stderr: () => {},
      },
    });
    return claudeModelList(
      await withTimeout(
        session.supportedModels(),
        options.timeoutMs ?? 20_000,
        'Claude Code did not list its models in time',
      ),
    );
  } finally {
    controller.abort();
  }
}

const SKILL_GATE_MS = 15_000;

/**
 * Whether Claude Code offers the picked skill under this exact name in the session, as a skill
 * and not a built-in command. Null means it does; otherwise the reason, which says nothing was
 * sent. A user skill that shadows a built-in is listed without `builtin`, so it still passes.
 */
export async function gateClaudeSkill(
  session: { supportedCommands(): Promise<{ name: string; builtin?: boolean }[]> },
  name: string,
  timeoutMs = SKILL_GATE_MS,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const listing = session.supportedCommands();
    const commands = await withTimeout(
      signal ? untilAborted(listing, signal) : listing,
      timeoutMs,
      'Claude Code did not list its skills in time',
    );
    const offered = commands.filter((command) => command.name === name);
    // A built-in row is what Claude Code runs, even beside a row of the same name: refuse.
    if (offered.some((command) => command.builtin === true))
      return `/${name} is a built-in Claude Code command, not your skill. Nothing was sent.`;
    if (offered.length === 1) return null;
    if (offered.length > 1)
      return `Claude Code offers ${offered.length} skills named ${name}, so it cannot tell which one to run. Nothing was sent.`;
    return `Claude Code does not offer the skill ${name} in this session. Nothing was sent.`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Claude Code failed';
    return `Could not confirm the skill ${name}: ${reason}. Nothing was sent.`;
  }
}

/** Each turn is one SDK query resuming the native session, so nothing outlives a turn. */
export function createClaudeLiveAgent(
  options: { executable?: string; query?: typeof query } = {},
): LiveAgent {
  let busy = false;
  return {
    async turn(turn: LiveTurnOptions): Promise<LiveTurnResult> {
      if (busy) throw new Error('A turn is already running');
      busy = true;
      const controller = new AbortController();
      const abort = () => controller.abort();
      turn.signal.addEventListener('abort', abort, { once: true });
      const { handlers } = turn;
      // Streaming input stays open until the result so permission callbacks can be answered.
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      // The message is yielded only once the skill gate has passed; a refusal yields nothing.
      let settle!: (failure: string | null) => void;
      const gate = new Promise<string | null>((resolve) => {
        settle = resolve;
      });
      let settled = false;
      const decide = (failure: string | null) => {
        if (settled) return;
        settled = true;
        settle(failure);
      };
      if (!turn.skill) decide(null);
      // The command leads, so a handover prefix already in the text comes after it.
      const prompt = turn.skill ? `/${turn.skill.name} ${turn.text}` : turn.text;
      async function* input(): AsyncGenerator<SDKUserMessage> {
        if (await gate) return;
        yield {
          type: 'user',
          message: { role: 'user', content: prompt },
          parent_tool_use_id: null,
          origin: { kind: 'human' },
        };
        await released;
      }
      let refused = false;
      // Streamed blocks per API message, matched in order to the completed assistant message.
      const streamed = new Map<string, { key: string; type: string; done: boolean }[]>();
      const blockKeys = new Map<number, string>();
      let currentMessage = '';
      const tools = new Map<string, Omit<LiveItemUpdate, 'key' | 'status'>>();
      const declined = new Set<string>();
      let result: LiveTurnResult = {
        status: 'failed',
        error: 'Claude Code ended without a result',
      };
      let usage: LiveTokenUsage | undefined;
      try {
        const session = (options.query ?? query)({
          prompt: input(),
          options: {
            cwd: turn.cwd,
            env: liveEnvironment(),
            pathToClaudeCodeExecutable: options.executable ?? (await claudeExecutable()),
            resume: turn.threadId ?? undefined,
            permissionMode:
              turn.permission === 'auto' && !turn.restrictions?.readOnly
                ? 'acceptEdits'
                : 'default',
            settingSources: ['user', 'project', 'local'],
            ...claudeSessionOptions(turn, controller.signal),
            systemPrompt: {
              type: 'preset',
              preset: 'claude_code',
              ...(turn.instructions.trim() ? { append: turn.instructions } : {}),
            },
            includePartialMessages: true,
            abortController: controller,
            stderr: () => {},
            canUseTool: async (name, toolInput, context) => {
              // A read-only session is refused anything that asks, without a prompt.
              if (turn.restrictions?.readOnly)
                return {
                  behavior: 'deny',
                  message: 'This session is read-only. Changes go to an implementer.',
                };
              const described = describeTool(name, toolInput);
              const request: LiveApproval = {
                key: context.toolUseID,
                action:
                  described.kind === 'command'
                    ? 'command'
                    : described.kind === 'fileChange'
                      ? 'fileChange'
                      : 'tool',
                title:
                  context.title ??
                  (described.kind === 'command'
                    ? 'Run a command'
                    : name === 'Write'
                      ? 'Write a file'
                      : described.kind === 'fileChange'
                        ? 'Edit a file'
                        : `Use ${context.displayName ?? name}`),
                detail:
                  described.kind === 'command'
                    ? described.text
                    : described.kind === 'fileChange'
                      ? `${described.text}\n${described.detail ?? ''}`
                      : (described.detail ?? null),
                data: { tool: name, reason: context.decisionReason ?? null },
              };
              const decision = await handlers.approval(
                request,
                AbortSignal.any([context.signal, controller.signal]),
              );
              if (decision === 'approve') return { behavior: 'allow', updatedInput: toolInput };
              declined.add(context.toolUseID);
              return { behavior: 'deny', message: 'The user declined this action.' };
            },
          },
        });
        if (turn.skill) {
          const failure = await gateClaudeSkill(
            session,
            turn.skill.name,
            undefined,
            controller.signal,
          );
          decide(failure);
          // A stop during the gate is an interruption, not a refusal.
          if (failure && !controller.signal.aborted) {
            refused = true;
            result = { status: 'refused', error: failure };
            controller.abort();
          }
        }
        if (!refused && !controller.signal.aborted)
          for await (const raw of session) {
            const message = record(raw);
            // Subagent traffic is summarized by its parent Task tool item.
            if (message.parent_tool_use_id != null) continue;
            if (message.type === 'system' && message.subtype === 'init') {
              handlers.thread(str(message.session_id), str(message.model) || null);
            } else if (message.type === 'stream_event') {
              const event = record(message.event);
              if (event.type === 'message_start') {
                currentMessage = str(record(event.message).id);
                blockKeys.clear();
              } else if (event.type === 'content_block_start') {
                const block = record(event.content_block);
                const type = str(block.type);
                if (type !== 'text' && type !== 'thinking') continue;
                const list = streamed.get(currentMessage) ?? [];
                const key = `${currentMessage}:${list.length}`;
                list.push({ key, type, done: false });
                streamed.set(currentMessage, list);
                blockKeys.set(Number(event.index), key);
                handlers.item({
                  key,
                  kind: type === 'text' ? 'assistant' : 'reasoning',
                  status: 'running',
                  text: '',
                });
              } else if (event.type === 'content_block_delta') {
                const key = blockKeys.get(Number(event.index));
                const delta = record(event.delta);
                if (!key) continue;
                if (delta.type === 'text_delta') handlers.delta(key, 'assistant', str(delta.text));
                else if (delta.type === 'thinking_delta')
                  handlers.delta(key, 'reasoning', str(delta.thinking));
              }
            } else if (message.type === 'assistant') {
              const api = record(message.message);
              const id = str(api.id);
              const list = streamed.get(id) ?? [];
              for (const block of Array.isArray(api.content) ? api.content.map(record) : []) {
                if (block.type === 'text' || block.type === 'thinking') {
                  const type = str(block.type);
                  const slot = list.find((entry) => !entry.done && entry.type === type);
                  const key = slot?.key ?? `${id}:${list.length}`;
                  if (slot) slot.done = true;
                  else list.push({ key, type, done: true });
                  handlers.item({
                    key,
                    kind: type === 'text' ? 'assistant' : 'reasoning',
                    status: 'complete',
                    text: type === 'text' ? str(block.text) : str(block.thinking),
                  });
                } else if (block.type === 'tool_use') {
                  const described = describeTool(str(block.name), record(block.input));
                  tools.set(str(block.id), described);
                  handlers.item({ key: str(block.id), status: 'running', ...described });
                }
              }
              streamed.set(id, list);
            } else if (message.type === 'user') {
              const content = record(message.message).content;
              for (const block of Array.isArray(content) ? content.map(record) : []) {
                if (block.type !== 'tool_result') continue;
                const key = str(block.tool_use_id);
                const described = tools.get(key);
                if (!described) continue;
                const output = truncate(resultText(block.content), DETAIL_BYTES);
                handlers.item({
                  key,
                  ...described,
                  status: declined.has(key)
                    ? 'declined'
                    : block.is_error === true
                      ? 'failed'
                      : 'complete',
                  // Edits keep their diff; commands and other tools show their output.
                  detail: described.kind === 'fileChange' ? described.detail : output,
                });
              }
            } else if (message.type === 'result') {
              usage = claudeTokenUsage(message.usage);
              result =
                message.subtype === 'success' && message.is_error !== true
                  ? { status: 'completed', error: null }
                  : {
                      status: 'failed',
                      error:
                        (Array.isArray(message.errors) ? message.errors.map(str).join('\n') : '') ||
                        str(message.result) ||
                        `Claude Code stopped: ${str(message.subtype)}`,
                    };
              release();
            }
          }
      } catch (error) {
        if (!controller.signal.aborted)
          result = {
            status: 'failed',
            error: error instanceof Error ? error.message : 'Claude Code failed',
          };
      } finally {
        decide('The turn stopped before the skill could be sent. Nothing was sent.');
        release();
        turn.signal.removeEventListener('abort', abort);
        busy = false;
      }
      if (refused) return result;
      const ended: LiveTurnResult = controller.signal.aborted
        ? { status: 'interrupted', error: null }
        : result;
      // A stopped turn that never reached its `result` message has no usage, and gets none.
      return usage ? { ...ended, usage } : ended;
    },
    async close() {},
  };
}
