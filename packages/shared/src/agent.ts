import { z } from 'zod';

/** Session agents talk to the owner's installed Codex / Claude Code with their native tools. */
export const agentRuntimeSchema = z.enum(['codex', 'claude']);
/** `ask` routes every edit and command to an inline decision; `auto` lets the runtime edit the workspace. */
export const agentPermissionSchema = z.enum(['ask', 'auto']);
export type AgentRuntime = z.infer<typeof agentRuntimeSchema>;
export type AgentPermission = z.infer<typeof agentPermissionSchema>;

export const AGENT_LIMITS = {
  userChars: 16_000,
  itemTextBytes: 256 * 1024,
  itemDetailBytes: 64 * 1024,
  itemsPerSession: 5000,
} as const;

const unicode = z.string().refine((s) => !/[\uD800-\uDFFF]/u.test(s), 'Invalid Unicode');
/** Agent file name stems: a slug of the agent's first name, or a legacy UUID. */
export const agentIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/);
export const agentSendInput = z
  .object({
    text: unicode.refine((s) => s.trim().length > 0 && s.length <= AGENT_LIMITS.userChars),
    runtime: agentRuntimeSchema.optional(),
    /** An agent from the library; its runtime wins over `runtime`. */
    configId: agentIdSchema.optional(),
    permission: agentPermissionSchema.optional(),
  })
  .strict();
export const agentStopInput = z.object({ workers: z.boolean().optional() }).strict();

/**
 * An agent from the shared library: one Markdown file `<id>.md` with YAML fields and the prompt
 * as its body. The engine indexes the files; `invalid` and `missing` agents cannot be started.
 */
export interface AgentConfig {
  /** The file name stem; stable across renames. */
  id: string;
  name: string;
  /** What the agent is for; coordinators pick workers by it. */
  description: string;
  runtime: AgentRuntime;
  /** Opaque provider model ID; empty uses the runtime's default. */
  model: string;
  /** Reasoning effort where the runtime supports it; empty uses the default. */
  effort: string;
  prompt: string;
  /** Hash of the file as last read; a save must carry it so external edits are never lost. */
  sha256: string | null;
  status: 'ok' | 'invalid' | 'missing';
  /** Why an invalid file cannot be used. */
  error: string | null;
  createdAt: string;
  updatedAt: string;
}
/** An agent as workspace state lists it: no prompt, plus how many project teams include it. */
export type AgentListing = Omit<AgentConfig, 'prompt'> & { usedBy: number };
export const AGENT_FILE_LIMITS = {
  nameChars: 80,
  descriptionChars: 500,
  promptBytes: 32 * 1024,
  fileBytes: 48 * 1024,
  noteChars: 2000,
  files: 500,
} as const;
const configName = unicode.pipe(z.string().trim().min(1).max(AGENT_FILE_LIMITS.nameChars));
const modelId = z
  .string()
  .trim()
  .max(120)
  .regex(/^[A-Za-z0-9._:/@[\]-]*$/, 'Model IDs use letters, digits and . _ : / @ [ ] -');
export const agentEffortSchema = z.enum(['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const agentPrompt = unicode.refine(
  (s) => new TextEncoder().encode(s).length <= AGENT_FILE_LIMITS.promptBytes,
  `The prompt is limited to ${AGENT_FILE_LIMITS.promptBytes / 1024} KB`,
);
/** The fields of an agent file; unknown fields are rejected. */
export const agentConfigInput = z
  .object({
    name: configName,
    description: unicode
      .pipe(z.string().trim().max(AGENT_FILE_LIMITS.descriptionChars))
      .default(''),
    runtime: agentRuntimeSchema,
    model: modelId.default(''),
    effort: agentEffortSchema.default(''),
    prompt: agentPrompt.default(''),
  })
  .strict();
/** An edit carries the hash it was loaded from; a file changed on disk since then is not overwritten. */
export const agentConfigUpdateInput = agentConfigInput
  .partial()
  .extend({ sha256: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();

export const ORCHESTRATION_LIMITS = {
  maxActiveWorkers: 6,
  maxTasks: 64,
  maxTurnsPerTask: 200,
  specChars: 8000,
  titleChars: 120,
  messageChars: 8000,
  summaryChars: 4000,
  files: 200,
} as const;
export interface OrchestrationCaps {
  maxActiveWorkers: number;
  maxTasks: number;
  maxTurnsPerTask: number;
}
/** A library agent on a project's team, with project-specific additions to its prompt. */
export interface TeamMember {
  configId: string;
  note: string;
}
/** A project's team, worker permission and caps, edited on the project settings page. */
export interface ProjectAgentSettings extends OrchestrationCaps {
  projectId: string;
  coordinator: TeamMember | null;
  /** None means every usable agent in the library may be delegated to. */
  workers: TeamMember[];
  defaultWorkerConfigId: string | null;
  /** The most a coordinated session may grant its workers; `ask` unless raised here. */
  permission: AgentPermission;
  updatedAt: string | null;
}
const caps = {
  maxActiveWorkers: z.number().int().min(1).max(ORCHESTRATION_LIMITS.maxActiveWorkers),
  maxTasks: z.number().int().min(1).max(ORCHESTRATION_LIMITS.maxTasks),
  maxTurnsPerTask: z.number().int().min(1).max(ORCHESTRATION_LIMITS.maxTurnsPerTask),
};
const teamMember = z
  .object({
    configId: agentIdSchema,
    note: unicode.pipe(z.string().trim().max(AGENT_FILE_LIMITS.noteChars)).default(''),
  })
  .strict();
export const projectAgentSettingsInput = z
  .object({
    coordinator: teamMember.nullable(),
    workers: z.array(teamMember).max(32),
    defaultWorkerConfigId: agentIdSchema.nullable(),
    permission: agentPermissionSchema,
    ...caps,
  })
  .strict();
/** What a coordinated session snapshots at start; it can only narrow the project's settings. */
export interface OrchestrationSnapshot extends OrchestrationCaps {
  workerConfigIds: string[];
  defaultWorkerConfigId: string;
  permission: AgentPermission;
  /** Team notes by worker agent ID, added to each worker's instructions. */
  workerNotes?: Record<string, string>;
}
export const coordinatedSessionInput = z
  .object({
    text: unicode.refine((s) => s.trim().length > 0 && s.length <= AGENT_LIMITS.userChars),
    workerConfigIds: z.array(agentIdSchema).min(1).max(32).optional(),
    permission: agentPermissionSchema.optional(),
    maxActiveWorkers: caps.maxActiveWorkers.optional(),
    maxTasks: caps.maxTasks.optional(),
    maxTurnsPerTask: caps.maxTurnsPerTask.optional(),
  })
  .strict();
export const worktreeDiscardInput = z.object({ force: z.boolean().optional() }).strict();

export type AgentRole = 'single' | 'coordinator' | 'worker';
export interface AgentWorktree {
  path: string;
  branch: string;
  baseRevision: string;
  status: 'active' | 'discarded';
}
export type AgentTaskStatus =
  | 'queued'
  | 'running'
  | 'awaiting'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';
export const FINAL_TASK_STATUSES: readonly AgentTaskStatus[] = ['completed', 'failed', 'cancelled'];
export type AgentTaskOutcome = 'succeeded' | 'failed' | 'unreported';
export interface AgentTask {
  id: string;
  coordinatorSessionId: string;
  workerSessionId: string;
  configId: string;
  title: string;
  spec: string;
  status: AgentTaskStatus;
  outcome: AgentTaskOutcome | null;
  summary: string | null;
  files: string[];
  turns: number;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  reportedAt: string | null;
  /** The worker's branch and the revision it started from; null before its worktree exists. */
  branch: string | null;
  baseRevision: string | null;
  /** Latest upward message, for task cards. */
  lastMessage: { kind: AgentMessageKind; body: string; createdAt: string } | null;
  /** An upward question the coordinator has not answered yet. */
  openQuestion: { id: string; body: string; createdAt: string } | null;
}
export type AgentMessageKind = 'status' | 'question' | 'finding' | 'instruction' | 'answer';
export interface AgentMessage {
  id: string;
  taskId: string;
  direction: 'up' | 'down';
  kind: AgentMessageKind;
  origin: 'worker' | 'coordinator' | 'engine';
  body: string;
  inReplyTo: string | null;
  createdAt: string;
  deliveredAt: string | null;
}
/** One thing waiting on the person across a coordinator and its workers. */
export type NeedsYouItem =
  | { kind: 'approval'; sessionId: string; sessionTitle: string; item: AgentItem }
  | {
      kind: 'question';
      sessionId: string;
      sessionTitle: string;
      taskId: string;
      messageId: string;
      body: string;
      createdAt: string;
    };
/** A file changed by more than one of a coordinator's tasks. Advisory: the engine never merges. */
export interface TaskOverlap {
  file: string;
  tasks: { taskId: string; title: string; workerSessionId: string }[];
}
export interface AgentDiff {
  branch: string;
  baseRevision: string;
  worktreePath: string;
  status: 'active' | 'discarded';
  stat: string;
  diff: string;
  untracked: string[];
  truncated: boolean;
  /** Shell commands to review and merge the branch by hand. */
  mergeCommands: string[];
}
export const agentDecisionInput = z.object({ decision: z.enum(['approve', 'deny']) }).strict();

export type AgentItemKind =
  | 'user'
  | 'assistant'
  | 'reasoning'
  | 'command'
  | 'fileChange'
  | 'tool'
  | 'approval'
  | 'notice';
export type AgentItemStatus =
  | 'running'
  | 'complete'
  | 'failed'
  | 'declined'
  | 'interrupted'
  | 'pending'
  | 'approved'
  | 'denied'
  | 'expired';
export interface AgentItem {
  id: string;
  sessionId: string;
  turnId: string;
  sequence: number;
  kind: AgentItemKind;
  status: AgentItemStatus;
  /** Message text, command line, tool name, approval title or notice. */
  text: string;
  /** Command output, diff, tool input/output or approval detail. */
  detail: string | null;
  data: Record<string, string | number | boolean | null>;
  createdAt: string;
  updatedAt: string;
}
export type AgentStatus = 'idle' | 'running' | 'awaiting';
/** The agent a session runs, as it was when the session started or last switched agents. */
export interface AgentSnapshot {
  configId: string;
  name: string;
  sha256: string | null;
  runtime: AgentRuntime;
  model: string;
  effort: string;
}
export interface AgentSession {
  sessionId: string;
  role: AgentRole;
  configId: string | null;
  agent: AgentSnapshot | null;
  worktree: AgentWorktree | null;
  orchestration: OrchestrationSnapshot | null;
  runtime: AgentRuntime | null;
  permission: AgentPermission;
  threadId: string | null;
  model: string | null;
  status: AgentStatus;
  activeTurnId: string | null;
  lastError: string | null;
  updatedAt: string;
}
/** Bounded per-session overview carried by /state; transcripts load only with their session. */
export interface AgentSummary {
  sessionId: string;
  role?: AgentRole;
  runtime: AgentRuntime | null;
  status: AgentStatus;
  pendingApprovals: number;
  turns: number;
  lastActivityAt: string | null;
  lastError: string | null;
}
/** A model an installed runtime offers, listed in the agent form. */
export interface RuntimeModel {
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
export interface RuntimeModels {
  runtime: AgentRuntime;
  /** `runtime`: reported by the installed runtime. `fallback`: built in, because it could not be asked. */
  source: 'runtime' | 'fallback';
  /** The model an empty `model` runs, when the runtime says. */
  defaultModel: string | null;
  models: RuntimeModel[];
  /** Why the runtime could not be asked, with `source: 'fallback'`. */
  error: string | null;
  fetchedAt: string;
}
export interface AgentRuntimeStatus {
  runtime: AgentRuntime;
  available: boolean;
  version: string | null;
  detail: string;
}
export type AgentEvent =
  | { type: 'snapshot'; session: AgentSession; items: AgentItem[] }
  | { type: 'session'; session: AgentSession }
  | { type: 'item'; item: AgentItem }
  | { type: 'delta'; itemId: string; text: string };
