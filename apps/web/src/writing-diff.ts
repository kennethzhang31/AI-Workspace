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

type Para = { text: string; sep: string };
/** A paragraph's words as sorted word ids with counts. */
type Bag = { ids: Int32Array; counts: Int32Array; total: number };

const makeBags = (texts: string[], vocab: Map<string, number>): Bag[] =>
  texts.map((text) => {
    const counts = new Map<number, number>();
    let total = 0;
    for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      let id = vocab.get(word);
      if (id === undefined) {
        id = vocab.size;
        vocab.set(word, id);
      }
      counts.set(id, (counts.get(id) ?? 0) + 1);
      total++;
    }
    const ids = Int32Array.from(counts.keys()).sort();
    return { ids, counts: Int32Array.from(ids, (id) => counts.get(id) as number), total };
  });

/** Words two paragraphs share (multiset overlap). */
function sharedPair(x: Bag, y: Bag): number {
  let overlap = 0;
  for (let p = 0, q = 0; p < x.ids.length && q < y.ids.length; ) {
    const a = x.ids[p] as number;
    const b = y.ids[q] as number;
    if (a === b) overlap += Math.min(x.counts[p++] as number, y.counts[q++] as number);
    else if (a < b) p++;
    else q++;
  }
  return overlap;
}
/** Words `single` shares with the paragraphs `group` taken together. */
function sharedWords(single: Bag, group: Bag[]): number {
  if (group.length === 1) return sharedPair(single, group[0] as Bag);
  const there = new Map<number, number>();
  for (const bag of group)
    for (let k = 0; k < bag.ids.length; k++) {
      const id = bag.ids[k] as number;
      there.set(id, (there.get(id) ?? 0) + (bag.counts[k] as number));
    }
  let overlap = 0;
  single.ids.forEach((id, k) => {
    overlap += Math.min(single.counts[k] as number, there.get(id) ?? 0);
  });
  return overlap;
}

const MIN_SIMILARITY = 0.3;
/** Shared words per point of score, so the shared words themselves decide, not unrelated text. */
const WORDS_PER_POINT = 20;
const MAX_GROUP = 4;
/** What skipping an original costs in a stopped draft, in points (see `WORDS_PER_POINT`). */
const REMOVE_COST = 0.5;
/** Neighbouring changed rows merge when the text they trade is this share of the smaller row. */
const MERGE_SHARE = 0.2;
/** Beyond this many cells a gap is paired by position instead. */
const MAX_GAP_CELLS = 250_000;

/** `before` keeps the original gaps between the grouped paragraphs, byte for byte. */
const joinOriginal = (items: Para[]): string =>
  items.map((item, k) => item.text + (k < items.length - 1 ? item.sep : '')).join('');

const changedRow = (olds: Para[], news: string[]): DiffRow => ({
  kind: 'changed',
  before: joinOriginal(olds),
  after: news.join('\n\n'),
  sep: (olds[olds.length - 1] as Para).sep,
});
const removedRow = (old: Para): DiffRow => ({
  kind: 'removed',
  before: old.text,
  after: null,
  sep: old.sep,
});
const addedRow = (text: string): DiffRow => ({
  kind: 'added',
  before: null,
  after: text,
  sep: '\n\n',
});
const sameRow = (old: Para): DiffRow => ({
  kind: 'same',
  before: old.text,
  after: old.text,
  sep: old.sep,
});

/** A stretch of the alignment: originals `os..oe` against new paragraphs `bs..be`. */
type Item = { os: number; oe: number; bs: number; be: number };
const kindOf = (item: Item) =>
  item.oe > item.os && item.be > item.bs ? 'changed' : item.oe > item.os ? 'removed' : 'added';

/** Dice similarity (0 to 1) and twice the shared words of two groups of paragraphs. */
function groupSimilarity(olds: Bag[], news: Bag[]): { sim: number; shared: number } {
  let total = 0;
  for (const bag of olds) total += bag.total;
  for (const bag of news) total += bag.total;
  if (!total) return { sim: 0, shared: 0 };
  let shared: number;
  if (olds.length === 1) shared = sharedWords(olds[0] as Bag, news);
  else if (news.length === 1) shared = sharedWords(news[0] as Bag, olds);
  else {
    // Several on both sides: compare the two combined bags of words.
    const mine = new Map<number, number>();
    const theirs = new Map<number, number>();
    for (const [bags, into] of [
      [olds, mine],
      [news, theirs],
    ] as const)
      for (const bag of bags)
        for (let k = 0; k < bag.ids.length; k++) {
          const id = bag.ids[k] as number;
          into.set(id, (into.get(id) ?? 0) + (bag.counts[k] as number));
        }
    shared = 0;
    for (const [id, n] of mine) shared += Math.min(n, theirs.get(id) ?? 0);
  }
  return { sim: (2 * shared) / total, shared: 2 * shared };
}

/**
 * Needleman-Wunsch over single paragraphs: pair when similar enough, otherwise remove or add.
 * With `preferAdd`, ties leave originals for last (a stopped draft has not reached them yet).
 */
function align(bagsA: Bag[], bagsB: Bag[], preferAdd: boolean): Item[] {
  const n = bagsA.length;
  const m = bagsB.length;
  const items: Item[] = [];
  if (!n || !m || (n + 1) * (m + 1) > MAX_GAP_CELLS) {
    const paired = Math.min(n, m);
    for (let k = 0; k < paired; k++) items.push({ os: k, oe: k + 1, bs: k, be: k + 1 });
    for (let k = paired; k < n; k++) items.push({ os: k, oe: k + 1, bs: m, be: m });
    for (let k = paired; k < m; k++) items.push({ os: n, oe: n, bs: k, be: k + 1 });
    return items;
  }
  const width = m + 1;
  const best = new Float64Array((n + 1) * width);
  const choice = new Uint8Array((n + 1) * width); // 0 pair, 1 remove, 2 add
  for (let i = n; i >= 0; i--)
    for (let j = m; j >= 0; j--) {
      if (i === n && j === m) continue;
      const at = i * width + j;
      // A stopped draft rarely skips originals before a later one it reached; the ones left
      // over once it has run out of output are free.
      const remove =
        i < n
          ? (best[at + width] as number) - (preferAdd && j < m ? REMOVE_COST : 0)
          : Number.NEGATIVE_INFINITY;
      const add = j < m ? (best[at + 1] as number) : Number.NEGATIVE_INFINITY;
      let pick = (preferAdd ? add >= remove : remove < add) ? 2 : 1;
      let top = pick === 1 ? remove : add;
      if (i < n && j < m) {
        const x = bagsA[i] as Bag;
        const y = bagsB[j] as Bag;
        const total = x.total + y.total;
        // Dice can't reach the threshold when the lengths are too far apart.
        const shared =
          2 * Math.min(x.total, y.total) >= MIN_SIMILARITY * total ? 2 * sharedPair(x, y) : 0;
        if (shared >= MIN_SIMILARITY * total && shared > 0) {
          const paired = (best[at + width + 1] as number) + shared / WORDS_PER_POINT;
          if (paired >= top) {
            top = paired;
            pick = 0;
          }
        }
      }
      best[at] = top;
      choice[at] = pick;
    }
  for (let i = 0, j = 0; i < n || j < m; ) {
    const pick = choice[i * width + j] as number;
    if (pick === 0) items.push({ os: i, oe: ++i, bs: j, be: ++j });
    else if (pick === 1) items.push({ os: i, oe: ++i, bs: j, be: j });
    else items.push({ os: i, oe: i, bs: j, be: ++j });
  }
  return items;
}

/**
 * Folds a neighbouring addition or removal into a changed pair when that makes the pair more
 * alike: a split paragraph (one original, two new) or a merge (two originals, one new).
 */
function groupNeighbours(items: Item[], bagsA: Bag[], bagsB: Bag[]) {
  const simOf = (item: Item) =>
    groupSimilarity(bagsA.slice(item.os, item.oe), bagsB.slice(item.bs, item.be));
  const totalOf = (item: Item) =>
    [...bagsA.slice(item.os, item.oe), ...bagsB.slice(item.bs, item.be)].reduce(
      (sum, bag) => sum + bag.total,
      0,
    );
  for (let k = 0; k < items.length; k++) {
    if (kindOf(items[k] as Item) !== 'changed') continue;
    for (let merged = true; merged; ) {
      merged = false;
      const here = items[k] as Item;
      const current = simOf(here);
      for (const at of [k - 1, k + 1]) {
        const near = items[at];
        if (!near || kindOf(near) === 'changed') continue;
        const group: Item = {
          os: Math.min(here.os, near.os),
          oe: Math.max(here.oe, near.oe),
          bs: Math.min(here.bs, near.bs),
          be: Math.max(here.be, near.be),
        };
        const [p, q] = [group.oe - group.os, group.be - group.bs];
        if ((p > 1 && q > 1) || p > MAX_GROUP || q > MAX_GROUP) continue;
        const next = simOf(group);
        // Take it when it brings in at least two more shared words without much dilution.
        if (next.shared < current.shared + 4 || next.sim < current.sim - 0.1) continue;
        items[k] = group;
        items.splice(at, 1);
        if (at < k) k--;
        merged = true;
        break;
      }
    }
  }
  // Two changed rows next to each other that trade text (a sentence moved over the boundary)
  // must be one row, or ticking only one of them duplicates or loses that text.
  for (let k = 0; k + 1 < items.length; k++) {
    const [one, two] = [items[k] as Item, items[k + 1] as Item];
    if (kindOf(one) !== 'changed' || kindOf(two) !== 'changed') continue;
    const group: Item = { os: one.os, oe: two.oe, bs: one.bs, be: two.be };
    const [x, y, both] = [simOf(one), simOf(two), simOf(group)];
    const traded = both.shared - x.shared - y.shared;
    if (traded < 6 || traded < MERGE_SHARE * Math.min(totalOf(one), totalOf(two))) continue;
    items[k] = group;
    items.splice(k + 1, 1);
    k = Math.max(k - 2, -1);
  }
}

/**
 * Lines up the paragraphs of the original and the new text. Paragraphs that match exactly are
 * anchors; between two anchors the leftover ones are aligned by similarity, so a split or merged
 * paragraph is one changed row and unrelated ones are a removal plus an addition.
 */
export function diffParagraphs(
  original: string,
  output: string,
  /** The output stops short (a stopped draft): original paragraphs it never reached stay as they are. */
  partial = false,
): DiffRow[] {
  const a = splitParagraphs(original);
  let b = splitParagraphs(output).map((item) => item.text);
  if (a.length >= 2 && b.length === 1 && a.every((item) => !item.text.includes('\n'))) {
    // The model used single newlines where the original has one line per blank-line paragraph.
    const lines = (b[0] as string).split('\n').filter((line) => line.trim());
    if (lines.length > 1) b = lines;
  }
  const vocab = new Map<string, number>();
  const bagsA = makeBags(
    a.map((item) => item.text),
    vocab,
  );
  const bagsB = makeBags(b, vocab);
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  /** Rows for originals `i..toA` against new paragraphs `j..toB`. */
  const gap = (toA: number, toB: number, tail: boolean) => {
    const bagsOld = bagsA.slice(i, toA);
    const bagsNew = bagsB.slice(j, toB);
    const items: Item[] =
      !tail && bagsOld.length === 1 && bagsNew.length === 1
        ? [{ os: 0, oe: 1, bs: 0, be: 1 }]
        : align(bagsOld, bagsNew, tail);
    groupNeighbours(items, bagsOld, bagsNew);
    if (tail)
      while (items.length && kindOf(items[items.length - 1] as Item) === 'removed') items.pop();
    for (const item of items) {
      const olds = a.slice(i + item.os, i + item.oe);
      const kind = kindOf(item);
      if (kind === 'changed') rows.push(changedRow(olds, b.slice(j + item.bs, j + item.be)));
      else if (kind === 'removed') rows.push(removedRow(olds[0] as Para));
      else rows.push(addedRow(b[j + item.bs] as string));
    }
    return items.reduce((used, item) => Math.max(used, item.oe), 0);
  };
  for (const [x, y] of lcs(a, b, (p, q) => p.text.trim() === q.trim())) {
    gap(x, y, false);
    rows.push({
      kind: 'same',
      before: (a[x] as Para).text,
      after: b[y] as string,
      sep: (a[x] as Para).sep,
    });
    i = x + 1;
    j = y + 1;
  }
  if (!partial) {
    gap(a.length, b.length, false);
    return rows;
  }
  // A stopped draft: its last paragraph is cut short, so it belongs to the next original one
  // that the rest of the draft has not used, and every original after that is not reached yet.
  if (j < b.length) {
    const used = gap(a.length, b.length - 1, true) + i;
    const next = a[used];
    rows.push(
      next ? changedRow([next], [b[b.length - 1] as string]) : addedRow(b[b.length - 1] as string),
    );
    i = used + 1;
  }
  return rows.concat(a.slice(i).map(sameRow));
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
