/** Paragraph-level diff and merge for reviewing an AI rewrite one paragraph at a time. */

/** `sep` is the blank-line gap that followed the paragraph in the original (or `\n\n`). */
export type DiffRow =
  | { kind: 'same'; before: string; after: string; sep: string }
  | { kind: 'changed'; before: string; after: string; sep: string }
  | { kind: 'added'; before: null; after: string; sep: string }
  | { kind: 'removed'; before: string; after: null; sep: string };
export type WordPart = { text: string; kind: 'same' | 'del' | 'add' };

/** Paragraphs with the exact gap after each, so unchanged text can be put back byte for byte. */
export function splitParagraphs(text: string): { text: string; sep: string }[] {
  const parts = text.trim().split(/(\n(?:[ \t]*\n)+)/);
  const out: { text: string; sep: string }[] = [];
  for (let i = 0; i < parts.length; i += 2)
    if ((parts[i] as string).trim())
      out.push({ text: parts[i] as string, sep: parts[i + 1] ?? '\n\n' });
  return out;
}
export const paragraphs = (text: string): string[] =>
  splitParagraphs(text).map((item) => item.text.trim());

/** Longest common subsequence of two lists, as matched index pairs. */
function lcs<T, U = T>(a: T[], b: U[], same: (x: T, y: U) => boolean): [number, number][] {
  const table: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      (table[i] as number[])[j] = same(a[i] as T, b[j] as U)
        ? ((table[i + 1] as number[])[j + 1] as number) + 1
        : Math.max(
            (table[i + 1] as number[])[j] as number,
            (table[i] as number[])[j + 1] as number,
          );
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (same(a[i] as T, b[j] as U)) {
      pairs.push([i++, j++]);
    } else if (
      ((table[i + 1] as number[])[j] as number) >= ((table[i] as number[])[j + 1] as number)
    )
      i++;
    else j++;
  }
  return pairs;
}

/**
 * Lines up the paragraphs of the original and the new text. Paragraphs that match exactly are
 * anchors; between two anchors the leftover paragraphs are paired in order as changed ones, and
 * whatever is left over is a removal or an addition.
 */
export function diffParagraphs(
  original: string,
  output: string,
  /** The output stops short (a stopped draft): original paragraphs it never reached stay as they are. */
  partial = false,
): DiffRow[] {
  const a = splitParagraphs(original);
  const b = splitParagraphs(output).map((item) => item.text);
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  const gap = (toA: number, toB: number) => {
    const removed = a.slice(i, toA);
    const added = b.slice(j, toB);
    const paired = Math.min(removed.length, added.length);
    for (let k = 0; k < paired; k++) {
      const old = removed[k] as { text: string; sep: string };
      rows.push({ kind: 'changed', before: old.text, after: added[k] as string, sep: old.sep });
    }
    for (const old of removed.slice(paired))
      rows.push({ kind: 'removed', before: old.text, after: null, sep: old.sep });
    for (const text of added.slice(paired))
      rows.push({ kind: 'added', before: null, after: text, sep: '\n\n' });
  };
  for (const [x, y] of lcs(a, b, (p, q) => p.text.trim() === q.trim())) {
    gap(x, y);
    rows.push({
      kind: 'same',
      before: (a[x] as { text: string }).text,
      after: b[y] as string,
      sep: (a[x] as { sep: string }).sep,
    });
    i = x + 1;
    j = y + 1;
  }
  gap(a.length, b.length);
  if (partial)
    // What the output never reached is not a deletion.
    for (let k = rows.length - 1; k >= 0 && rows[k]?.kind === 'removed'; k--) {
      const row = rows[k] as DiffRow & { kind: 'removed' };
      rows[k] = { kind: 'same', before: row.before, after: row.before, sep: row.sep };
    }
  return rows;
}

const TOKEN_LIMIT = 1000;
/** Word-level diff inside one changed paragraph. */
export function diffWords(before: string, after: string): WordPart[] {
  const a = before.split(/(\s+)/).filter(Boolean);
  const b = after.split(/(\s+)/).filter(Boolean);
  if (a.length > TOKEN_LIMIT || b.length > TOKEN_LIMIT)
    return [
      { text: before, kind: 'del' },
      { text: after, kind: 'add' },
    ];
  const parts: WordPart[] = [];
  const push = (kind: WordPart['kind'], text: string) => {
    const last = parts[parts.length - 1];
    if (last?.kind === kind) last.text += text;
    else parts.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  for (const [x, y] of [
    ...lcs(a, b, (p, q) => p === q),
    [a.length, b.length] as [number, number],
  ]) {
    for (; i < x; i++) push('del', a[i] as string);
    for (; j < y; j++) push('add', b[j] as string);
    if (x < a.length) push('same', a[x] as string);
    i = x + 1;
    j = y + 1;
  }
  return parts;
}

/**
 * The text with the picked rows taken from the new version and the others left as they were;
 * paragraphs and gaps that stay are the original's, byte for byte.
 */
export function mergeChoices(rows: DiffRow[], accepted: ReadonlySet<number>): string {
  const out: { text: string; sep: string }[] = [];
  rows.forEach((row, index) => {
    const take = accepted.has(index);
    if (row.kind === 'same') out.push({ text: row.before, sep: row.sep });
    else if (row.kind === 'changed')
      out.push({ text: take ? row.after : row.before, sep: row.sep });
    else if (row.kind === 'added') {
      if (take) out.push({ text: row.after, sep: row.sep });
    } else if (!take) out.push({ text: row.before, sep: row.sep });
  });
  return out.map((item, index) => item.text + (index < out.length - 1 ? item.sep : '')).join('');
}

/** Rows that differ, which the person decides on. */
export const changedRows = (rows: DiffRow[]): number[] =>
  rows.flatMap((row, index) => (row.kind === 'same' ? [] : [index]));
