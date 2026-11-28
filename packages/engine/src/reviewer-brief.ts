import type { AgentTask } from '@ai-workspace/shared';

/** What a reviewer is asked and shown first about the task under review: one text for every review. */
export function reviewIntro(task: AgentTask): string {
  const quote = (text: string) => text.replace(/^/gm, '> ');
  return [
    'Review the change below against its acceptance criteria. You see only what the implementer produced; judge it on the diff and the code, not on its claims.',
    `Task: ${task.title}`,
    task.spec,
    ...(task.check ? [`Its check command: ${task.check}`] : []),
    `Implementer's evidence, quoted; verify it rather than trust it:\n${task.criteriaResults
      .map((result, index) => `${index + 1}. ${quote(result.evidence).slice(2)}`)
      .join('\n')}`,
  ].join('\n\n');
}

/** The last line of a review brief. */
export const REVIEW_VERDICT_RULE =
  'Report met only for a criterion the diff shows is met. Outcome "succeeded" means every criterion passes; otherwise report "failed" with what is missing.';
