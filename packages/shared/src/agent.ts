import { z } from 'zod';
import { skillSelectionInput } from './skills.js';

/** Session agents talk to the owner's installed Codex / Claude Code / OpenCode with their native tools. */
export const agentRuntimeSchema = z.enum(['codex', 'claude', 'opencode']);
/** `ask` routes every edit and command to an inline decision; `auto` lets the runtime edit the workspace. */
export const agentPermissionSchema = z.enum(['ask', 'auto']);
export type AgentRuntime = z.infer<typeof agentRuntimeSchema>;
export type AgentPermission = z.infer<typeof agentPermissionSchema>;

/** The product name of a session agent runtime. */
export function runtimeName(runtime: string): string {
  switch (runtime) {
    case 'claude':
      return 'Claude Code';
    case 'opencode':
      return 'OpenCode';
    default:
      return 'Codex';
  }
}

export const AGENT_LIMITS = {
  userChars: 16_000,
  itemTextBytes: 256 * 1024,
  itemDetailBytes: 64 * 1024,
  itemsPerSession: 5000,
} as const;

const unicode = z.string().refine((s) => !/[\uD800-\uDFFF]/u.test(s), 'Invalid Unicode');
/** Agent file name stems: a slug of the agent's first name, or a legacy UUID. */
export const agentIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/);
const modelId = z
  .string()
  .trim()
  .max(120)
  .regex(/^[A-Za-z0-9._:/@[\]-]*$/, 'Model IDs use letters, digits and . _ : / @ [ ] -');
export const agentEffortSchema = z.enum(['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const agentSendInput = z
  .object({
    text: unicode.refine((s) => s.trim().length > 0 && s.length <= AGENT_LIMITS.userChars),
    runtime: agentRuntimeSchema.optional(),
    permission: agentPermissionSchema.optional(),
    /** Single and built-in coordinator sessions: the model and effort for this and later turns. */
    model: modelId.optional(),
    effort: agentEffortSchema.optional(),
    /** A skill picked with `/`; resolved and checked against a fresh scan before the turn. */
    skill: skillSelectionInput.optional(),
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
  /** What the worker may do; null until the person confirms one, and run as an implementer. */
  role: WorkerRole | null;
  /** Short routing text for the coordinator; the description is used when empty. */
  useFor: string;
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
/**
 * What a worker may do. Explorers and reviewers are read-only; implementers write in their own
 * worktree under the team's permission. An agent without a role runs as an implementer.
 */
export const WORKER_ROLES = ['explorer', 'implementer', 'reviewer'] as const;
export type WorkerRole = (typeof WORKER_ROLES)[number];
export const workerRoleSchema = z.enum(WORKER_ROLES);
export const effectiveRole = (agent: { role?: WorkerRole | null }): WorkerRole =>
  agent.role ?? 'implementer';
/** An agent as workspace state lists it: no prompt, plus how many project teams include it. */
export type AgentListing = Omit<AgentConfig, 'prompt'> & { usedBy: number };
export const AGENT_FILE_LIMITS = {
  nameChars: 80,
  descriptionChars: 500,
  useForChars: 300,
  promptBytes: 32 * 1024,
  fileBytes: 48 * 1024,
  noteChars: 2000,
  instructionsChars: 4000,
  files: 500,
} as const;
const configName = unicode.pipe(z.string().trim().min(1).max(AGENT_FILE_LIMITS.nameChars));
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
    role: workerRoleSchema.nullable().default(null),
    useFor: unicode.pipe(z.string().trim().max(AGENT_FILE_LIMITS.useForChars)).default(''),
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
  criteria: 20,
  criterionChars: 1000,
  checkChars: 1000,
  paths: 50,
  evidenceChars: 1000,
  /** Default times reported work can be sent back before the task fails; teams set 1 to maxRevisions. */
  revisions: 3,
  maxRevisions: 10,
  /** Engine wakes in a row without progress before a session pauses for the person. */
  stalls: 3,
  maxStalls: 10,
  planSteps: 30,
  planStepChars: 500,
  factsChars: 4000,
  /** Project memory: one note, all approved notes in a coordinator prompt, waiting proposals. */
  memoryNoteChars: 500,
  memoryChars: 4000,
  memoryPending: 10,
  /** A review pass: improvement proposals per pass, and the size of one edit and its reason. */
  improvementsPerPass: 3,
  improvementTextChars: 2000,
  reviewReasonChars: 600,
  reviewEvidenceIds: 20,
  /** What a review pass is shown of the person's messages: each, and all together. */
  reviewMessageChars: 1000,
  reviewMessagesChars: 12_000,
  /** A session summary written by the coordinator at a rebuild. */
  sessionSummaryChars: 4000,
  /** A reviewer's brief: the implementer's diff and its new files, bounded. */
  reviewDiffChars: 150_000,
  reviewNewFileChars: 40_000,
  /** Attempts per task, counting the first; each retry starts a fresh worker session. */
  attempts: 3,
  titleChars: 120,
  messageChars: 14_000,
  summaryChars: 10_000,
  setupCommandChars: 1000,
  files: 200,
} as const;
export interface OrchestrationCaps {
  maxActiveWorkers: number;
  maxTasks: number;
  maxTurnsPerTask: number;
  /** Times reported work can be sent back before the task fails. Snapshots from before teams set it read the default. */
  maxRevisions?: number;
  /** Wakes in a row without progress before the session pauses; the default when absent. */
  maxStalls?: number;
}
/** A library agent on a project's team, with project-specific additions to its prompt. */
export interface TeamMember {
  configId: string;
  note: string;
}
/** A project's team, worker permission and caps, edited on the project settings page. */
export interface ProjectAgentSettings extends OrchestrationCaps {
  projectId: string;
  /** A shared team whose roster the project uses; null for the project's own roster. */
  teamId: string | null;
  /** The team's coordinator instructions: the linked team's, or the project's own. */
  instructions: string;
  /**
   * Runs in every new implementer worktree before the worker starts, such as `pnpm install
   * --offline`. Empty by default; only the person sets it, here.
   */
  setupCommand: string;
  /** Whether a review pass starts by itself each night, and what it runs on when it does. */
  reviewSchedule: 'off' | 'nightly';
  reviewRuntime: AgentRuntime | null;
  reviewModel: string;
  reviewEffort: string;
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
  /** Left out of a save, the current value is kept. */
  maxRevisions: z.number().int().min(1).max(ORCHESTRATION_LIMITS.maxRevisions).optional(),
  maxStalls: z.number().int().min(1).max(ORCHESTRATION_LIMITS.maxStalls).optional(),
};
/** Left out of a save, the current instructions are kept. */
const teamInstructions = unicode
  .pipe(z.string().trim().max(AGENT_FILE_LIMITS.instructionsChars))
  .optional();
const teamMember = z
  .object({
    configId: agentIdSchema,
    note: unicode.pipe(z.string().trim().max(AGENT_FILE_LIMITS.noteChars)).default(''),
  })
  .strict();
export const projectAgentSettingsInput = z
  .object({
    teamId: z.string().uuid().nullable().default(null),
    instructions: teamInstructions,
    /** Left out of a save, the current command is kept. */
    setupCommand: unicode
      .pipe(z.string().trim().max(ORCHESTRATION_LIMITS.setupCommandChars))
      .optional(),
    /** Left out of a save, the current schedule and its runtime, model and effort are kept. */
    reviewSchedule: z.enum(['off', 'nightly']).optional(),
    reviewRuntime: agentRuntimeSchema.nullable().optional(),
    reviewModel: modelId.optional(),
    reviewEffort: agentEffortSchema.optional(),
    workers: z.array(teamMember).max(32),
    defaultWorkerConfigId: agentIdSchema.nullable(),
    permission: agentPermissionSchema,
    ...caps,
  })
  .strict();
/** Ready-made coordinator instructions, added to a team's instructions from the team editor. */
export const ORCHESTRATOR_PRESETS = [
  {
    id: 'plan-first',
    name: 'Plan first',
    text: 'Before delegating, write a short plan: the tasks, their order, and which can run in parallel. Share it in your first reply.',
  },
  {
    id: 'small-tasks',
    name: 'Small tasks',
    text: 'Keep each task small enough to review in one sitting: one concern and a handful of files. Split anything larger.',
  },
  {
    id: 'tests',
    name: 'Tests required',
    text: 'Have workers add or update tests for every behaviour change, and give each task a check command that runs them.',
  },
  {
    id: 'minimal',
    name: 'Minimal diffs',
    text: 'Tell workers to make the smallest change that meets the criteria: no refactors, renames or formatting outside the task.',
  },
  {
    id: 'strict-review',
    name: 'Strict review',
    text: 'Accept a report only when every criterion has evidence, such as a command and its result. Otherwise revise with specific notes.',
  },
  {
    id: 'ask-first',
    name: 'Ask on big decisions',
    text: 'Ask the person before choosing between designs, adding dependencies or changing public interfaces.',
  },
  {
    id: 'parallel',
    name: 'Maximise parallelism',
    text: 'Run independent tasks in parallel up to the active-worker cap; keep dependent tasks in sequence.',
  },
  {
    id: 'merge-summary',
    name: 'Merge summary',
    text: 'Finish with a list of tasks, each with its branch, files changed, and anything the person must check, in the order to merge them.',
  },
] as const;

/** A reusable roster of workers with the coordinator's instructions, shared by any number of projects. */
export interface AgentTeam {
  id: string;
  name: string;
  description: string;
  /** Added to the built-in coordinator's prompt. */
  instructions: string;
  workers: TeamMember[];
  defaultWorkerConfigId: string | null;
  /** Projects using this team. */
  projectIds: string[];
  createdAt: string;
  updatedAt: string;
}
export const agentTeamInput = z
  .object({
    name: configName,
    description: unicode
      .pipe(z.string().trim().max(AGENT_FILE_LIMITS.descriptionChars))
      .default(''),
    instructions: teamInstructions,
    workers: z.array(teamMember).max(32),
    defaultWorkerConfigId: agentIdSchema.nullable(),
  })
  .strict();
/** What a coordinated session snapshots at start; it can only narrow the project's settings. */
export interface OrchestrationSnapshot extends OrchestrationCaps {
  workerConfigIds: string[];
  defaultWorkerConfigId: string;
  permission: AgentPermission;
  /** Team notes by worker agent ID, added to each worker's instructions. */
  workerNotes?: Record<string, string>;
  /** The team's reviewer, which the engine sends every implementer report to. */
  reviewerConfigId?: string | null;
}
export const coordinatedSessionInput = z
  .object({
    text: unicode.refine((s) => s.trim().length > 0 && s.length <= AGENT_LIMITS.userChars),
    /** The built-in coordinator's runtime, model and effort; Claude Code with its defaults when left out. */
    runtime: agentRuntimeSchema.optional(),
    model: modelId.optional(),
    effort: agentEffortSchema.optional(),
    workerConfigIds: z.array(agentIdSchema).min(1).max(32).optional(),
    permission: agentPermissionSchema.optional(),
    maxActiveWorkers: caps.maxActiveWorkers.optional(),
    maxTasks: caps.maxTasks.optional(),
    maxTurnsPerTask: caps.maxTurnsPerTask.optional(),
  })
  .strict();
export const worktreeDiscardInput = z.object({ force: z.boolean().optional() }).strict();
/** Deleting a session with a worktree that has uncommitted changes needs `force`. */
export const sessionDeleteInput = z.object({ force: z.boolean().optional() }).strict();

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
  /** The worker reported success; the coordinator has not accepted or revised it yet. */
  | 'reported'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';
export const FINAL_TASK_STATUSES: readonly AgentTaskStatus[] = ['completed', 'failed', 'cancelled'];
/** An earlier attempt at a task, kept when the coordinator retried it. */
export interface AgentTaskAttempt {
  attempt: number;
  workerSessionId: string;
  status: AgentTaskStatus;
  outcome: AgentTaskOutcome | null;
  summary: string | null;
  files: string[];
  criteriaResults: AgentCriterionResult[];
  turns: number;
  revisions: number;
  endedAt: string;
}
export interface AgentCriterionResult {
  met: boolean;
  evidence: string;
}
export type AgentTaskOutcome = 'succeeded' | 'failed' | 'unreported';
export interface AgentTask {
  id: string;
  coordinatorSessionId: string;
  workerSessionId: string;
  configId: string;
  title: string;
  spec: string;
  /** What the result must satisfy, set by the coordinator; workers cannot change it. */
  criteria: string[];
  /** A command that checks the result, as the coordinator wrote it; null when none. */
  check: string | null;
  /** Files or folders the task is limited to, as the coordinator wrote them; empty when unstated. */
  paths: string[];
  /** The worker's last report against each criterion, in order; empty before a report. */
  criteriaResults: AgentCriterionResult[];
  /** Times the coordinator sent reported work back. */
  revisions: number;
  /** Defines an interface: later implementer tasks wait for it and may not change its paths. */
  contract: boolean;
  /** Set while the task waits to start: an overlapping implementer or an open contract task. */
  blockedBy: string | null;
  /** For a review task: the task it reviews. */
  reviewOf: string | null;
  /** The latest review of this task's report, when the team has a reviewer. */
  reviewTaskId: string | null;
  /** Which attempt is current, from 1; a retry starts the next one. */
  attempt: number;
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
  /** The worker's latest step while the task is live (null once it ends), for the activity row. */
  latestActivity?: { kind: string; text: string; at: string } | null;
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
      /** The coordinator stopped making progress and waits for the person's message. */
      kind: 'stalled';
      sessionId: string;
      sessionTitle: string;
      wakes: number;
      next: string | null;
    }
  | {
      /** A note the coordinator proposed for project memory. */
      kind: 'memory';
      sessionId: string;
      sessionTitle: string;
      memory: ProjectMemory;
    }
  | {
      /** What one review pass proposed: new notes, and changes to notes, the playbook and agents. */
      kind: 'review';
      sessionId: string;
      sessionTitle: string;
      pass: ReviewPass;
      proposals: ReviewProposal[];
      memories: ProjectMemory[];
    }
  | {
      kind: 'question';
      sessionId: string;
      sessionTitle: string;
      taskId: string;
      messageId: string;
      body: string;
      createdAt: string;
    };
/** A short dated note every new coordinator on the project reads, once the person approves it. */
export interface ProjectMemory {
  id: string;
  projectId: string;
  body: string;
  /** A rejected proposal is kept for the review pass; it never reaches a prompt or Needs you. */
  status: 'pending' | 'approved' | 'rejected';
  sessionId: string | null;
  /** The review pass that proposed it, when one did, and the session or task IDs it cited. */
  reviewPassId: string | null;
  evidence: string[];
  createdAt: string;
  updatedAt: string;
}
export type ReviewPassStatus = 'running' | 'done' | 'failed' | 'cancelled';
/** One run of the review agent over the sessions since the previous finished pass. */
export interface ReviewPass {
  id: string;
  projectId: string;
  /** The review agent's session; null once that session is deleted. */
  sessionId: string | null;
  runtime: AgentRuntime;
  model: string;
  effort: string;
  status: ReviewPassStatus;
  origin: 'manual' | 'scheduled';
  /** Outcome rows written after this time were the pass's input; null for the first pass. */
  since: string | null;
  /** What the agent said it found, from `review_done`. */
  summary: string;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
}
/** `playbook` and `agent` are step 4's edits; the memory kinds change an approved note. */
export type ReviewProposalKind = 'memory_revise' | 'memory_retire' | 'playbook' | 'agent';
export interface ReviewProposal {
  id: string;
  projectId: string;
  reviewPassId: string;
  kind: ReviewProposalKind;
  /** A note's id, `team:<id>` or `project:<id>` for a playbook, or an agent's id. */
  targetId: string;
  /** The text the edit replaces; for a note, its whole body at the time. */
  oldText: string;
  /** The replacement; null when the note is retired. */
  newText: string | null;
  reason: string;
  /** Session or task ids the claim rests on, all verified to belong to the project. */
  evidence: string[];
  /** `stale` means the target changed after the proposal, so it cannot be applied. */
  status: 'pending' | 'accepted' | 'rejected' | 'stale';
  createdAt: string;
  decidedAt: string | null;
  /** The eval gate's runs and verdict (agent proposals only); null until Evaluate has run. */
  gateBaselineRunId: string | null;
  gateCandidateRunId: string | null;
  gateVerdict: 'better' | 'same' | 'worse' | 'inconclusive' | null;
}
/** Starting a pass: the runtime, model and effort the review agent runs on. */
export const reviewPassInput = z
  .object({
    runtime: agentRuntimeSchema,
    model: modelId.default(''),
    effort: agentEffortSchema.default(''),
  })
  .strict();
/** Accepting a proposal, optionally with the replacement text edited. */
export const reviewDecisionInput = z
  .object({
    newText: z.string().trim().min(1).max(ORCHESTRATION_LIMITS.improvementTextChars).optional(),
  })
  .strict();
/** How a task that reached a final state ended. `revision_limit` is an escalation. */
export type TaskOutcomeKind =
  | 'accepted'
  | 'reported_failed'
  | 'unreported'
  | 'revision_limit'
  | 'error'
  | 'cancelled';
/** The merge-time check on a task's accepted work; `none` when the task had no check. */
export type TaskCheckResult = 'passed' | 'failed' | 'not_run' | 'none';
/** One row per implementer or explorer task that reached a final state. */
export interface TaskOutcome {
  taskId: string;
  coordinatorSessionId: string;
  projectId: string;
  title: string;
  agentId: string | null;
  agentName: string | null;
  role: string | null;
  runtime: string | null;
  model: string | null;
  effort: string | null;
  status: 'completed' | 'failed' | 'cancelled';
  outcome: TaskOutcomeKind;
  escalated: boolean;
  revisions: number;
  /** The reviewer's per-criterion counts; null when no reviewer judged the task. */
  reviewPassed: number | null;
  reviewFailed: number | null;
  check: TaskCheckResult | null;
  approvalsAsked: number;
  approvalsDenied: number;
  inputTokens: number;
  outputTokens: number;
  startedAt: string;
  endedAt: string;
  wallMs: number;
  /** When this row was last written; a task finished again after a resume is rewritten. */
  createdAt: string;
}
/** One row per coordinator session, updated as it goes since there is no end-of-session event. */
export interface SessionOutcome {
  coordinatorSessionId: string;
  projectId: string;
  tasksTotal: number;
  tasksAccepted: number;
  tasksEscalated: number;
  tasksCancelled: number;
  finalReview: 'passed' | 'failed' | null;
  stalled: boolean;
  integrationHead: string | null;
  /** The integration head is in the project's HEAD, checked read-only when the project is read. */
  merged: boolean;
  mergedCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface AgentOutcomeSummary {
  agentId: string;
  name: string;
  tasks: number;
  accepted: number;
  escalated: number;
  cancelled: number;
  /** Accepted over tasks that were not cancelled; null when there are none. */
  acceptanceRate: number | null;
}
export interface ProjectOutcomes {
  tasks: TaskOutcome[];
  sessions: SessionOutcome[];
  agents: AgentOutcomeSummary[];
}
export const projectMemoryInput = z
  .object({ body: z.string().trim().min(1).max(ORCHESTRATION_LIMITS.memoryNoteChars) })
  .strict();
export type PlanTier = 'quick' | 'standard' | 'complex';
/** One step of a coordinator's plan, with the tasks that carry it out. */
export interface PlanStep {
  text: string;
  taskIds: string[];
}
/** The coordinator's answer to the engine's check on each wake. */
export interface PlanProgress {
  done: boolean;
  looping: boolean;
  progressing: boolean;
  next: string;
  at: string;
}
/**
 * A coordinator's plan ledger, kept by the engine rather than in the model's context, so the plan
 * survives long sessions and rebuilds. Written with task_plan; required before delegating.
 */
export interface AgentPlan {
  coordinatorSessionId: string;
  tier: PlanTier;
  facts: string;
  steps: PlanStep[];
  progress: PlanProgress | null;
  /** Engine wakes in a row whose progress check reported no progress or looping. */
  stalledWakes: number;
  /** Set once stalledWakes reaches the team's limit; the person's next message clears it. */
  paused: boolean;
  /** Written by the engine for a single QUICK task; delegating more needs the coordinator's own plan. */
  auto: boolean;
  updatedAt: string;
}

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
/** The skill a person's message was sent with; stored on the user item, never in its text. */
export interface AgentItemSkill {
  id: string;
  name: string;
  contentHash: string;
}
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
  data: Record<string, string | number | boolean | null | AgentItemSkill>;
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
  /** Absent in snapshots from before roles; read as an implementer. */
  role?: WorkerRole | null;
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
  /** An eval run's hidden session: its transcript can be read but nobody can message it. */
  hidden?: boolean;
}
/** Bounded per-session overview carried by /state; transcripts load only with their session. */
export interface AgentSummary {
  sessionId: string;
  role?: AgentRole;
  runtime: AgentRuntime | null;
  /** The session's agent name; absent from older engines. */
  agentName?: string | null;
  status: AgentStatus;
  pendingApprovals: number;
  turns: number;
  lastActivityAt: string | null;
  lastError: string | null;
  /** Whether the session has an active worktree, whose directory a delete removes. */
  worktree: boolean;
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

/**
 * Tokens one agent turn used, as the runtime adapter normalized them. `input` is fresh input
 * only (cached tokens excluded). `turn` scope is this turn alone; `thread` scope is the thread's
 * cumulative total, so the store records the difference from the previous total.
 */
export const tokenUsageSchema = z
  .object({
    scope: z.enum(['turn', 'thread']),
    input: z.number().int().min(0).max(1e12),
    output: z.number().int().min(0).max(1e12),
    cacheRead: z.number().int().min(0).max(1e12),
    cacheWrite: z.number().int().min(0).max(1e12),
  })
  .strict();
export type TokenUsage = z.infer<typeof tokenUsageSchema>;
/** Usage summed by UTC hour, session and runtime, for the project page. */
export interface TokenUsageBucket {
  sessionId: string;
  runtime: AgentRuntime;
  /** Start of the UTC hour, as an ISO string. */
  hour: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
