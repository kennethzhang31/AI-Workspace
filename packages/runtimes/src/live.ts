import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { z } from 'zod';

/**
 * Live session agents run the owner's installed Codex / Claude Code with native tools in the
 * project directory. Unlike the managed text adapters, they keep a resumable native thread and
 * route each edit or command the runtime asks about to a person through `approval`.
 */
export type LivePermission = 'ask' | 'auto';
export type LiveDecision = 'approve' | 'deny';
export type LiveItemKind = 'assistant' | 'reasoning' | 'command' | 'fileChange' | 'tool' | 'notice';
export type LiveItemStatus = 'running' | 'complete' | 'failed' | 'declined';
export type LiveData = Record<string, string | number | boolean | null>;
export interface LiveItemUpdate {
  /** Stable runtime-native identity; repeated updates replace the item. */
  key: string;
  kind: LiveItemKind;
  status: LiveItemStatus;
  text: string;
  detail?: string | null;
  data?: LiveData;
}
export interface LiveApproval {
  key: string;
  action: 'command' | 'fileChange' | 'tool';
  title: string;
  detail: string | null;
  data?: LiveData;
}
export interface LiveHandlers {
  thread: (threadId: string, model: string | null) => void;
  item: (update: LiveItemUpdate) => void;
  /** Appends streamed text to an item's text (assistant, reasoning) or detail (command output). */
  delta: (key: string, kind: 'assistant' | 'reasoning' | 'command', text: string) => void;
  approval: (request: LiveApproval, signal: AbortSignal) => Promise<LiveDecision>;
}
export interface LiveToolResult {
  text: string;
  isError?: boolean;
}
/**
 * A call that came from a runner unit: its ID survives retries, and a call interrupted by an
 * engine restart gets back the state it saved so it can resume instead of acting twice.
 */
export interface LiveToolMeta {
  callId: string;
  resume: unknown;
  save: (state: unknown) => void;
}
/** A workspace tool offered next to the runtime's native tools (orchestration tools). */
export interface LiveTool {
  name: string;
  description: string;
  input: z.ZodObject<z.ZodRawShape>;
  /** Parsed arguments; `signal` aborts when the turn stops. */
  call: (
    args: Record<string, unknown>,
    signal: AbortSignal,
    meta?: LiveToolMeta,
  ) => Promise<LiveToolResult>;
}
/**
 * Coordinated sessions never use runtime-native subagents or repository-provided permission
 * settings; a coordinator additionally cannot edit files or run commands.
 */
export interface LiveRestrictions {
  readOnly: boolean;
  /**
   * The runtime's own tools are switched off where it can: Claude Code gets only the workspace
   * tools it is handed, and no MCP servers from its settings. Codex gets no MCP servers, connectors or
   * web search, but cannot drop its shell or file tools, so it keeps its read-only, network-less
   * sandbox (which can still read files). Engine-hosted sessions only.
   */
  noNativeTools?: boolean;
}
export interface LiveTurnOptions {
  cwd: string;
  text: string;
  permission: LivePermission;
  /** Opaque model ID; null or empty uses the runtime default. */
  model?: string | null;
  effort?: string | null;
  tools?: LiveTool[];
  restrictions?: LiveRestrictions | null;
  /**
   * A skill the person picked. Runtimes refuse the turn unless the skill is loaded for `cwd`
   * under exactly this name and path; no fallback to a same-named skill.
   */
  skill?: LiveSkill | null;
  /** Native thread to resume; null starts a new one. */
  threadId: string | null;
  instructions: string;
  signal: AbortSignal;
  handlers: LiveHandlers;
}
export interface LiveSkill {
  name: string;
  /** The SKILL.md path the engine scanned. */
  path: string;
}
/** A picked skill the runtime does not offer; thrown by the gates, reported as `refused`. */
export class SkillRefusedError extends Error {}
/** Rejects when `signal` aborts, so a stopped turn never waits on a slow runtime answer. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('Stopped'));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error('Stopped'));
    signal.addEventListener('abort', stop, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', stop);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', stop);
        reject(error);
      },
    );
  });
}
/**
 * Normalized token counts: `input` is fresh input only (cached tokens excluded). `turn` is this
 * turn alone; `thread` is the thread's cumulative total, which the store turns into a delta.
 */
export interface LiveTokenUsage {
  scope: 'turn' | 'thread';
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
/** A count from a runtime, as a safe non-negative integer. */
export function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
export interface LiveTurnResult {
  status: 'completed' | 'interrupted' | 'failed' | 'refused';
  error: string | null;
  /** Absent when the runtime reported none (for example a stopped Claude turn). */
  usage?: LiveTokenUsage;
}
export interface LiveAgent {
  turn: (options: LiveTurnOptions) => Promise<LiveTurnResult>;
  close: () => Promise<void>;
}

/** Runtimes inherit the owner's environment except this application's own secrets. */
export function liveEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (!key.startsWith('AI_WORKSPACE_')) env[key] = value;
  return env;
}

export function truncate(value: string, bytes: number): string {
  if (Buffer.byteLength(value) <= bytes) return value;
  const buffer = Buffer.from(value).subarray(0, bytes);
  // Drop a split trailing code point rather than emit replacement characters.
  return `${buffer.toString('utf8').replace(/�$/u, '')}\n… truncated`;
}

/** A model an installed runtime offers, for the agent form's model list. */
export interface LiveModel {
  /** What an agent file stores: a runtime alias (Claude `opus`) or a full model ID. */
  id: string;
  label: string;
  description: string;
  /** The full model ID an alias runs today; null for a pinned model ID. */
  resolves: string | null;
  /** Effort levels the model accepts that an agent file can store; empty when it takes none. */
  efforts: string[];
  defaultEffort: string | null;
}
export interface LiveModelList {
  /** The model an empty `model` runs, when the runtime says. */
  defaultModel: string | null;
  models: LiveModel[];
}
/**
 * Effort levels an agent file can store. Runtimes offer others that are left out on purpose:
 * Codex `ultra` turns on automatic task delegation, which coordinated sessions never use.
 */
export const LIVE_EFFORTS: ReadonlySet<string> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
/** Rejects after `ms` unless `work` settles first. */
export function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface LiveRuntimeStatus {
  runtime: 'codex' | 'claude' | 'opencode';
  available: boolean;
  version: string | null;
  detail: string;
}
const exec = promisify(execFile);
async function run(executable: string, args: string[]) {
  return exec(executable, args, {
    env: liveEnvironment(),
    timeout: 15_000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024,
  });
}
/** Reports installed runtimes and their login state without starting a model turn. */
export async function probeLiveRuntimes(
  executables: { codex: string; claude: string; opencode: string } = {
    codex: 'codex',
    claude: 'claude',
    opencode: 'opencode',
  },
): Promise<LiveRuntimeStatus[]> {
  const codex = async (): Promise<LiveRuntimeStatus> => {
    let version: string | null = null;
    try {
      version = (await run(executables.codex, ['--version'])).stdout
        .trim()
        .replace(/^codex-cli /, '');
    } catch {
      return { runtime: 'codex', available: false, version, detail: 'Codex CLI not found' };
    }
    try {
      await run(executables.codex, ['login', 'status']);
      return { runtime: 'codex', available: true, version, detail: 'Signed in' };
    } catch {
      return { runtime: 'codex', available: false, version, detail: 'Run `codex login` first' };
    }
  };
  const claude = async (): Promise<LiveRuntimeStatus> => {
    let version: string | null = null;
    try {
      version = (await run(executables.claude, ['--version'])).stdout
        .trim()
        .replace(/ \(Claude Code\)$/, '');
    } catch {
      return { runtime: 'claude', available: false, version, detail: 'Claude Code not found' };
    }
    try {
      const status = JSON.parse(
        (await run(executables.claude, ['auth', 'status', '--json'])).stdout,
      );
      if (status?.loggedIn === true)
        return { runtime: 'claude', available: true, version, detail: 'Signed in' };
    } catch {
      /* Reported below. */
    }
    return {
      runtime: 'claude',
      available: false,
      version,
      detail: 'Run `claude` and log in first',
    };
  };
  const opencode = async (): Promise<LiveRuntimeStatus> => {
    let version: string | null = null;
    try {
      version = (await run(executables.opencode, ['--version'])).stdout.trim();
    } catch {
      return { runtime: 'opencode', available: false, version, detail: 'OpenCode not found' };
    }
    try {
      // The listing is human-readable text with colour codes, ending in "<n> credentials".
      const listing = (await run(executables.opencode, ['auth', 'list'])).stdout.replace(
        // biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal colour codes
        /\u001b\[[0-9;]*m/g,
        '',
      );
      if (Number(/(\d+) credentials?/.exec(listing)?.[1] ?? 0) >= 1)
        return { runtime: 'opencode', available: true, version, detail: 'Signed in' };
    } catch {
      /* Reported below. */
    }
    return {
      runtime: 'opencode',
      available: false,
      version,
      detail: 'Run `opencode auth login` first',
    };
  };
  return Promise.all([codex(), claude(), opencode()]);
}
