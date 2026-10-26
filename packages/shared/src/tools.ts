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
        'Start a worker on one task in its own Git worktree and branch. The spec must be self-contained. Returns the task ID; the engine wakes you when the task finishes or the worker asks something.',
      input: z.object({
        title: z.string().min(1).max(ORCHESTRATION_LIMITS.titleChars),
        spec: z.string().min(1).max(ORCHESTRATION_LIMITS.specChars),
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
      'Report the end of your task exactly once: outcome, a short summary of what you did and why, and the files you changed. A second call is rejected.',
    input: z.object({
      outcome: z.enum(['succeeded', 'failed']),
      summary: z.string().min(1).max(ORCHESTRATION_LIMITS.summaryChars),
      files: z.array(z.string().max(1000)).max(ORCHESTRATION_LIMITS.files).optional(),
    }),
  },
];

export function orchestrationToolSpecs(role: 'coordinator' | 'worker', maxWaitSec: number) {
  return role === 'coordinator' ? coordinatorToolSpecs(maxWaitSec) : WORKER_TOOL_SPECS;
}
