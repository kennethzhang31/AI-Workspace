import type { CheckIssue, ExtractReportOp } from '@ai-workspace/shared';

/** Pure helpers for the Continuity and Update bible panels. */

/**
 * Where an issue's quote sits in the note as it is now: at the place the check found it when the
 * text there still matches, otherwise at the closest match to that place. Null when the quote is
 * gone or was never in the passage.
 */
export function locateQuote(
  doc: string,
  issue: Pick<CheckIssue, 'quote' | 'unlocated'>,
  passage: { from: number; original: string },
): { from: number; to: number } | null {
  const quote = issue.quote;
  if (!quote || issue.unlocated) return null;
  const offset = passage.original.indexOf(quote);
  if (offset >= 0) {
    const from = passage.from + offset;
    if (doc.slice(from, from + quote.length) === quote) return { from, to: from + quote.length };
  }
  const hint = offset >= 0 ? passage.from + offset : passage.from;
  const end = passage.from + passage.original.length;
  // Prefer a match inside the checked passage, then the one nearest where the check saw it.
  const rank = (at: number) => (at >= passage.from && at + quote.length <= end ? 0 : 1);
  let best: number | null = null;
  for (let at = doc.indexOf(quote); at >= 0; at = doc.indexOf(quote, at + 1))
    if (
      best === null ||
      rank(at) < rank(best) ||
      (rank(at) === rank(best) && Math.abs(at - hint) < Math.abs(best - hint))
    )
      best = at;
  return best === null ? null : { from: best, to: best + quote.length };
}

/** The instruction for "Rewrite with this fix". */
export const fixInstruction = (issue: Pick<CheckIssue, 'problem' | 'suggestion'>) =>
  issue.suggestion?.trim()
    ? `Fix this continuity problem: ${issue.problem} Suggested fix: ${issue.suggestion.trim()}`
    : `Fix this continuity problem: ${issue.problem}`;

const KIND_LABEL: Record<ExtractReportOp['kind'], string> = {
  state: 'State',
  section: 'Section',
  new_note: 'New note',
  alias: 'Alias',
};
/** A heading and the text of one proposed change, for its checkbox. */
export function describeOp(op: ExtractReportOp): { label: string; target: string; text: string } {
  const text = op.preview.replace(/^[^›]*›\s*/, '');
  return {
    label: KIND_LABEL[op.kind],
    target: op.target.replace(/\.md$/, ''),
    text: op.creates && op.kind !== 'new_note' ? `${text} (creates ${op.target})` : text,
  };
}

/** The ops a person may still choose: not applied yet. */
export const pendingOps = (ops: ExtractReportOp[]): number[] =>
  ops.flatMap((op, index) => (op.applied ? [] : [index]));
