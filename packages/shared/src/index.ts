import { z } from 'zod';
import type {
  AgentListing,
  AgentPlan,
  AgentRuntime,
  AgentSummary,
  AgentTask,
  AgentTeam,
  ProjectAgentSettings,
  ProjectMemory,
  TokenUsageBucket,
} from './agent.js';

export * from './agent.js';
export * from './chat.js';
export * from './coordinator.js';
export * from './evals.js';
export * from './library.js';
export * from './live.js';
export * from './mail.js';
export * from './skills.js';
export * from './text.js';
export * from './tools.js';

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_EVENT_BYTES = 16 * 1024;
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
const jsonValue: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValue),
    z.record(z.string(), jsonValue),
  ]),
);
// Zod records omit __proto__; reject it before parsing so exact requests cannot change.
export function rejectForbiddenJsonKeys(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  if (Object.hasOwn(value, '__proto__'))
    throw new WorkspaceError(400, 'Forbidden JSON key: __proto__');
  for (const child of Object.values(value)) rejectForbiddenJsonKeys(child);
}
export const jsonObject = z.preprocess(
  (value) => {
    rejectForbiddenJsonKeys(value);
    return value;
  },
  z.record(z.string(), jsonValue),
);
const text = z.string().trim().min(1).max(200);
const projectSettings = {
  path: z.string().min(1).max(4096).nullable().optional(),
  instructions: z.string().max(8000).default(''),
};
export const projectInput = z.object({ name: text, ...projectSettings }).strict();
export const projectUpdateInput = z
  .object({
    ...projectSettings,
    instructions: projectSettings.instructions.removeDefault(),
  })
  .strict();
/**
 * Per-workstation look: a token theme plus a colour mode. Space and Dream girl are dark only.
 * `warm` was the theme's id before it was renamed `zen`. Stored settings and an older open tab can
 * still send it, so it is read and written as `zen` and the mode is kept.
 */
export const appearanceInput = z
  .object({
    theme: z.preprocess(
      (value) => (value === 'warm' ? 'zen' : value),
      z.enum(['zen', 'editorial', 'space', 'dreamgirl']),
    ),
    mode: z.enum(['system', 'light', 'dark']),
  })
  .strict();
export type Appearance = z.output<typeof appearanceInput>;
export const DEFAULT_APPEARANCE: Appearance = { theme: 'zen', mode: 'system' };
export const sessionInput = z.object({ projectId: z.string().uuid(), title: text }).strict();
export const runtimeSchema = z.enum(['claude', 'codex']);
export const runInput = z.object({ sessionId: z.string().uuid(), runtime: runtimeSchema }).strict();
export const decisionInput = z
  .object({
    runId: z.string().uuid(),
    incarnationId: z.string().uuid(),
    fingerprint: z.string().min(1).max(256),
    decision: z.enum(['approve', 'deny']),
  })
  .strict();
export const runnerEventInput = z
  .object({
    runId: z.string().uuid(),
    incarnationId: z.string().uuid(),
    sequence: z.number().int().positive().safe(),
    kind: z.enum(['progress', 'completed', 'failed', 'cancellationConfirmed']),
    data: jsonObject,
  })
  .strict();
export type RunnerScope = { runId: string; incarnationId: string };
// Unicode-mode matching finds lone surrogates, not valid astral code points.
export const requestIdInput = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) => !/[\uD800-\uDFFF]/u.test(value),
    'Request ID must contain well-formed Unicode',
  );
const runnerEvent = z
  .object({
    kind: z.enum(['progress', 'completed', 'failed', 'cancellationConfirmed', 'live']),
    data: jsonObject,
  })
  .strict();
const approvalRequest = z
  .object({
    requestId: requestIdInput,
    operation: jsonObject,
    expiresAt: z.string().datetime(),
  })
  .strict();
const eventRecord = z.object({ type: z.literal('event'), event: runnerEvent }).strict();
const approvalRecord = z
  .object({
    type: z.literal('approvalRequested'),
    request: approvalRequest,
  })
  .strict();
export const runnerRecordInput = z.discriminatedUnion('type', [eventRecord, approvalRecord]);
export type RunnerRecord = z.output<typeof runnerRecordInput>;
const messageScope = {
  runId: z.string().uuid(),
  incarnationId: z.string().uuid(),
  sequence: z.number().int().positive().safe(),
};
export const runnerMessageInput = z.discriminatedUnion('type', [
  eventRecord.extend(messageScope).strict(),
  approvalRecord.extend(messageScope).strict(),
]);
export type RunnerMessage = z.output<typeof runnerMessageInput>;
export const runnerAckInput = z
  .object({
    runId: z.string().uuid(),
    incarnationId: z.string().uuid(),
    acceptedSequence: z.number().int().positive().safe(),
    duplicate: z.boolean(),
  })
  .strict();
export type RunnerAck = z.output<typeof runnerAckInput>;
const observationScope = {
  runId: z.string().uuid(),
  incarnationId: z.string().uuid(),
  requestId: requestIdInput,
  fingerprint: z.string().regex(/^[a-fA-F0-9]{64}$/),
  expiresAt: z.string().datetime(),
};
export const approvalObservationInput = z.discriminatedUnion('status', [
  z.object({ ...observationScope, status: z.literal('pending') }).strict(),
  z
    .object({
      ...observationScope,
      status: z.literal('decided'),
      decision: z.enum(['approve', 'deny']),
    })
    .strict(),
  z
    .object({
      ...observationScope,
      status: z.literal('unavailable'),
      reason: z.enum(['expired', 'invalidated', 'inactive', 'consumed']),
    })
    .strict(),
]);
export type ApprovalObservation = z.output<typeof approvalObservationInput>;
export const approvalConsumptionInput = z
  .object({ requestId: requestIdInput, fingerprint: observationScope.fingerprint })
  .strict();
const consumptionTimestamp = z
  .string()
  .datetime()
  .refine((value) => {
    const time = Date.parse(value);
    return Number.isFinite(time) && time >= Date.UTC(2000, 0, 1) && time < Date.UTC(2100, 0, 1);
  }, 'Timestamp outside supported range');
export const approvalConsumptionReceiptInput = z
  .object({
    ...observationScope,
    expiresAt: consumptionTimestamp,
    consumedAt: consumptionTimestamp,
    status: z.literal('consumed'),
  })
  .strict()
  .refine((value) => Date.parse(value.consumedAt) < Date.parse(value.expiresAt));
export type ApprovalConsumptionReceipt = z.output<typeof approvalConsumptionReceiptInput>;
export type Runtime = z.infer<typeof runtimeSchema>;
export type RunStatus =
  | 'created'
  | 'running'
  | 'cancelPending'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'runtimeUnavailable';
export interface Project {
  id: string;
  name: string;
  path: string | null;
  instructions: string;
  createdAt: string;
}
export interface Session {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
  /** A worker session nests under the coordinator that delegated its task. */
  parentSessionId?: string | null;
}
export interface Run {
  id: string;
  sessionId: string;
  /** Managed runs are Claude or Codex; a live runner unit may also be OpenCode. */
  runtime: AgentRuntime;
  status: RunStatus;
  incarnationId: string | null;
  createdAt: string;
}
export interface Approval {
  id: string;
  runId: string;
  incarnationId: string;
  requestId: string;
  fingerprint: string;
  operation: Record<string, unknown>;
  expiresAt: string;
  consumedAt: string | null;
  status: 'pending' | 'approved' | 'denied' | 'invalidated';
  createdAt: string;
}
export interface Activity {
  id: number;
  type: string;
  runId: string | null;
  createdAt: string;
  data: Record<string, unknown>;
}
export interface WorkspaceState {
  projects: Project[];
  sessions: Session[];
  runs: Run[];
  approvals: Approval[];
  activity: Activity[];
  /** Optional so older engines and fixtures remain readable. */
  agents?: AgentSummary[];
  agentConfigs?: AgentListing[];
  projectAgentSettings?: ProjectAgentSettings[];
  agentTeams?: AgentTeam[];
  plans?: AgentPlan[];
  memories?: ProjectMemory[];
  tasks?: AgentTask[];
  /** Last 31 days of agent turn usage; absent from older engines. */
  tokenUsage?: TokenUsageBucket[];
}
export class WorkspaceError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 503,
    message: string,
    /** A stable code the client can branch on without matching the message. */
    public readonly code?: string,
  ) {
    super(message);
  }
}
