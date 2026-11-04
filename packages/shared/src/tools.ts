import { z } from 'zod';
import { ORCHESTRATION_LIMITS } from './agent.js';

/** A workspace tool's name, description and input, shared by the engine and runner units. */
export interface ToolSpec {
  name: string;
  description: string;
  input: z.ZodObject<z.ZodRawShape>;
}

/** Orchestration tools for a coordinator; `maxWaitSec` bounds `task_wait`. */
export function coordinatorToolSpecs(maxWaitSec: number): ToolSpec[] {
  return [
    {
      name: 'task_agents',
      description:
        "List the workers on this project's team: ID, name, what each is for, runtime, model and the project's note. Pick the worker whose description fits the task.",
      input: z.object({}),
    },
    {
      name: 'task_delegate',
      description:
        'Start a worker on one task in its own Git worktree and branch. The spec must be self-contained, and criteria lists what the result must satisfy. Returns the task ID; the engine wakes you when the task finishes or the worker asks something.',
      input: z.object({
        title: z.string().min(1).max(ORCHESTRATION_LIMITS.titleChars),
        spec: z.string().min(1).max(ORCHESTRATION_LIMITS.specChars),
        criteria: z
          .array(z.string().min(1).max(ORCHESTRATION_LIMITS.criterionChars))
          .min(1)
          .max(ORCHESTRATION_LIMITS.criteria)
          .describe('Acceptance criteria, one checkable statement each'),
        check: z
          .string()
          .min(1)
          .max(ORCHESTRATION_LIMITS.checkChars)
          .optional()
          .describe('A command that checks the result, such as a test command'),
        paths: z
          .array(z.string().min(1).max(1000))
          .max(ORCHESTRATION_LIMITS.paths)
          .optional()
          .describe(
            'Files or folders this task may change. An implementer whose paths overlap a running one waits until it finishes.',
          ),
        contract: z
          .boolean()
          .optional()
          .describe(
            'This task defines an interface others build on, such as shared types. Implementer tasks delegated after it wait until it finishes, and may not change its paths.',
          ),
        agent: z
          .string()
          .max(120)
          .optional()
          .describe('A team worker ID or name from task_agents; omit for the default'),
      }),
    },
    {
      name: 'task_wait',
      description:
        'Wait for new worker messages or task status changes, up to timeoutSec. Prefer ending your turn: the engine wakes you when a task finishes or a worker asks a question.',
      input: z.object({
        taskIds: z.array(z.string()).max(64).optional(),
        timeoutSec: z.number().int().min(1).max(maxWaitSec),
      }),
    },
    {
      name: 'task_status',
      description: 'Current tasks with their status and latest message.',
      input: z.object({ taskId: z.string().optional() }),
    },
    {
      name: 'task_result',
      description: "A task's outcome, summary, changed files, branch and diff stat.",
      input: z.object({ taskId: z.string() }),
    },
    {
      name: 'task_plan',
      description:
        'Write or replace your plan: the tier you sized the work at, what you know, and the steps with the tasks carrying each. Required before task_delegate, except for one QUICK task. The engine keeps it outside your context, so keep it current as the plan changes.',
      input: z.object({
        tier: z.enum(['quick', 'standard', 'complex']),
        facts: z
          .string()
          .max(ORCHESTRATION_LIMITS.factsChars)
          .optional()
          .describe('What you know and have decided: findings, constraints, interfaces'),
        steps: z
          .array(
            z.object({
              text: z.string().min(1).max(ORCHESTRATION_LIMITS.planStepChars),
              taskIds: z.array(z.string()).max(10).optional(),
            }),
          )
          .min(1)
          .max(ORCHESTRATION_LIMITS.planSteps),
      }),
    },
    {
      name: 'task_progress',
      description:
        "Answer the engine's progress check when it wakes you: is the request done, are you going in circles, is the work moving, and what comes next. Several wakes in a row without progress pause the session for the person.",
      input: z.object({
        done: z.boolean(),
        looping: z.boolean(),
        progressing: z.boolean(),
        next: z.string().min(1).max(ORCHESTRATION_LIMITS.planStepChars),
      }),
    },
    {
      name: 'memory_propose',
      description:
        'Propose a short note for project memory: a durable fact a future coordinator on this project should know, such as a convention, a pitfall or where something lives. The person approves, edits or rejects it; approved notes appear in later sessions. Not for progress on this request.',
      input: z.object({
        body: z.string().min(1).max(ORCHESTRATION_LIMITS.memoryNoteChars),
      }),
    },
    {
      name: 'session_summary',
      description:
        "Write this session's summary: the person's goals, what is done, what remains and open questions, checked against the plan ledger. The engine asks for it when it rebuilds you from its record; it replaces the previous summary.",
      input: z.object({
        body: z.string().min(1).max(ORCHESTRATION_LIMITS.sessionSummaryChars),
      }),
    },
    {
      name: 'task_review',
      description:
        'Review a reported task against its acceptance criteria. "accept" completes it; "revise" sends your notes back to the worker as a follow-up turn. Work sent back too many times fails.',
      input: z.object({
        taskId: z.string(),
        verdict: z.enum(['accept', 'revise']),
        notes: z
          .string()
          .min(1)
          .max(ORCHESTRATION_LIMITS.messageChars)
          .optional()
          .describe('Required for "revise": what is missing or wrong'),
      }),
    },
    {
      name: 'task_retry',
      description:
        'Retry a failed or interrupted task with a fresh worker in the same worktree, keeping its changes. The worker gets the task again with a handover of the previous attempt. task_message continues the same worker instead.',
      input: z.object({
        taskId: z.string(),
        notes: z
          .string()
          .min(1)
          .max(ORCHESTRATION_LIMITS.messageChars)
          .optional()
          .describe('What the new attempt should do differently'),
      }),
    },
    {
      name: 'task_message',
      description:
        'Send an instruction or an answer to one worker (taskId) or to all of your live workers ("all"). An answer to a blocked task_ask is delivered at once; anything else becomes the worker\'s next turn.',
      input: z.object({
        taskId: z.string(),
        body: z.string().min(1).max(ORCHESTRATION_LIMITS.messageChars),
        inReplyTo: z.string().optional().describe('The messageId of the question you answer'),
      }),
    },
    {
      name: 'task_cancel',
      description: 'Stop a worker. The task becomes cancelled when its turn ends.',
      input: z.object({ taskId: z.string() }),
    },
  ];
}

/** Tools for a worker: report, ask and finish, bound to its one task. */
export const WORKER_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'task_report',
    description:
      'Tell your coordinator about progress (kind "status") or something it should know, such as a changed interface or a broken fixture (kind "finding"). Returns at once.',
    input: z.object({
      kind: z.enum(['status', 'finding']),
      body: z.string().min(1).max(ORCHESTRATION_LIMITS.messageChars),
    }),
  },
  {
    name: 'task_ask',
    description:
      'Ask your coordinator a question and wait for the answer. Use it instead of guessing when a decision is not yours to make.',
    input: z.object({
      question: z.string().min(1).max(ORCHESTRATION_LIMITS.messageChars),
      options: z.array(z.string().max(400)).max(10).optional(),
    }),
  },
  {
    name: 'task_done',
    description:
      'Report the end of your task: outcome, a summary (an implementer: short, of what you did and why; an explorer or reviewer: your full written answer, since your coordinator sees only this report), the files you changed, and one result per acceptance criterion, in order. "succeeded" needs every criterion met. A second call is rejected unless your coordinator sent the work back.',
    input: z.object({
      outcome: z.enum(['succeeded', 'failed']),
      summary: z.string().min(1).max(ORCHESTRATION_LIMITS.summaryChars),
      files: z.array(z.string().max(1000)).max(ORCHESTRATION_LIMITS.files).optional(),
      criteria: z
        .array(
          z.object({
            met: z.boolean(),
            evidence: z
              .string()
              .min(1)
              .max(ORCHESTRATION_LIMITS.evidenceChars)
              .describe('What shows it, such as a command and its result'),
          }),
        )
        .max(ORCHESTRATION_LIMITS.criteria)
        .optional(),
    }),
  },
];

export function orchestrationToolSpecs(role: 'coordinator' | 'worker', maxWaitSec: number) {
  return role === 'coordinator' ? coordinatorToolSpecs(maxWaitSec) : WORKER_TOOL_SPECS;
}
