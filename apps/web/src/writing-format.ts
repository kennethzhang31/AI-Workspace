import { isolateHistory } from '@codemirror/commands';
import { openSearchPanel, search, searchKeymap } from '@codemirror/search';
import {
  type ChangeSpec,
  EditorSelection,
  type EditorState,
  type Line,
  type SelectionRange,
  type StateCommand,
  type Text,
} from '@codemirror/state';
import { EditorView, type KeyBinding, keymap } from '@codemirror/view';

type Kind = 'bold' | 'italic' | 'strike';
const MARKER: Record<Kind, string> = { bold: '**', italic: '*', strike: '~~' };
type Span = [number, number];

/** Every format change is its own undo step, even right after typing. */
const FORMAT = {
  userEvent: 'input.format',
  annotations: isolateHistory.of('full'),
  scrollIntoView: true,
};

const at = (doc: Text, i: number) => (i < 0 || i >= doc.length ? '' : doc.sliceString(i, i + 1));
const runBefore = (doc: Text, pos: number, ch: string, limit: number) => {
  let n = 0;
  while (pos - n > limit && at(doc, pos - n - 1) === ch) n++;
  return n;
};
const runAfter = (doc: Text, pos: number, ch: string, limit: number) => {
  let n = 0;
  while (pos + n < limit && at(doc, pos + n) === ch) n++;
  return n;
};

const isSpace = (c: string) => !c || /\s/.test(c);
const isPunct = (c: string) => !!c && /[\p{P}\p{S}]/u.test(c);

/** Whether a marker run can open or close emphasis, given the characters around it (CommonMark-ish). */
function flank(ch: string, prev: string, next: string) {
  const left = !isSpace(next) && (!isPunct(next) || isSpace(prev) || isPunct(prev));
  const right = !isSpace(prev) && (!isPunct(prev) || isSpace(next) || isPunct(next));
  if (ch === '_')
    return { open: left && (!right || isPunct(prev)), close: right && (!left || isPunct(next)) };
  if (ch === '~') return { open: !isSpace(next), close: !isSpace(prev) };
  return { open: left, close: right };
}

type Run = { ch: string; s: number; e: number; open: boolean; close: boolean };
/** Marker runs on one line that could be emphasis. */
function lineRuns(text: string): Run[] {
  const out: Run[] = [];
  for (let i = 0; i < text.length; ) {
    const ch = text[i] ?? '';
    if (ch !== '*' && ch !== '_' && ch !== '~') {
      i++;
      continue;
    }
    let e = i;
    while (text[e] === ch) e++;
    if (text[i - 1] !== '\\' && (ch !== '~' || e - i >= 2)) {
      const f = flank(ch, text[i - 1] ?? '', text[e] ?? '');
      if (f.open || f.close) out.push({ ch, s: i, e, ...f });
    }
    i = e;
  }
  return out;
}

/** Pairs of runs that form emphasis, innermost-last. */
function spansIn(text: string) {
  const runs = lineRuns(text);
  const used = new Set<number>();
  const out: { s: number; e: number; ch: string; len: number }[] = [];
  runs.forEach((r, i) => {
    if (!r.open || used.has(i)) return;
    for (let j = i + 1; j < runs.length; j++) {
      const q = runs[j];
      if (!q || used.has(j) || !q.close || q.ch !== r.ch || q.e - q.s !== r.e - r.s) continue;
      used.add(i);
      used.add(j);
      out.push({ s: r.s, e: q.e, ch: r.ch, len: r.e - r.s });
      return;
    }
  });
  return out;
}

/** How many marker characters `kind` takes from a run of `len`, or 0 when it is not that style. */
function markLen(kind: Kind, ch: string, len: number) {
  if (kind === 'strike') return ch === '~' ? 2 : 0;
  if (ch === '~') return 0;
  if (kind === 'bold') return len >= 2 ? 2 : 0;
  return len % 2;
}

/** Same-style markers inside `from..to`, as ranges to delete. */
function innerMarks(doc: Text, from: number, to: number, kind: Kind): Span[] {
  const out: Span[] = [];
  if (from >= to) return out;
  for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) {
    const line = doc.line(n);
    for (const r of lineRuns(line.text)) {
      const k = markLen(kind, r.ch, r.e - r.s);
      if (k && line.from + r.s >= from && line.from + r.e <= to)
        out.push([line.from + r.s, line.from + r.s + k]);
    }
  }
  return out;
}

type Found = { marks: Span[]; dirty: boolean; outside: boolean };

/**
 * The marker characters that already wrap `from..to` as `kind`, as ranges to delete.
 * Markers count when they sit inside the edges of the range or just outside it. `dirty`
 * means the text between them holds more markers of the same style, so they are not a pair.
 */
function findMarks(doc: Text, from: number, to: number, kind: Kind): Found | null {
  for (const ch of kind === 'strike' ? ['~'] : ['*', '_']) {
    for (const inside of [true, false]) {
      if (inside && from === to) continue;
      const l = inside ? runAfter(doc, from, ch, to) : runBefore(doc, from, ch, 0);
      const r = inside ? runBefore(doc, to, ch, from) : runAfter(doc, to, ch, doc.length);
      if (!l || !r || (inside && l + r >= to - from)) continue;
      const n = Math.min(l, r, 3);
      // `*` is italic, `**` bold, `***` both.
      const k = kind === 'italic' ? n % 2 : n >= 2 ? 2 : 0;
      if (!k) continue;
      const os = inside ? from : from - l;
      const cs = inside ? to - r : to;
      if (from !== to) {
        if (!flank(ch, at(doc, os - 1), at(doc, os + l)).open) continue;
        if (!flank(ch, at(doc, cs - 1), at(doc, cs + r)).close) continue;
      }
      const dirty =
        from !== to &&
        innerMarks(doc, inside ? from + l : from, inside ? to - r : to, kind).length > 0;
      const marks: Span[] = inside
        ? [
            [from, from + k],
            [to - k, to],
          ]
        : [
            [from - k, from],
            [to, to + k],
          ];
      return { marks, dirty, outside: !inside };
    }
  }
  return null;
}

/** Non-blank paragraphs inside `from..to`, trimmed of surrounding spaces. */
function paragraphs(doc: Text, from: number, to: number): Span[] {
  const out: Span[] = [];
  let start = -1;
  let end = 0;
  const flush = () => {
    if (start < 0) return;
    const text = doc.sliceString(start, end);
    const lead = text.length - text.trimStart().length;
    const trail = text.length - text.trimEnd().length;
    if (lead + trail < text.length) out.push([start + lead, end - trail]);
    start = -1;
  };
  for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) {
    const line = doc.line(n);
    const a = Math.max(line.from, from);
    const b = Math.min(line.to, to);
    if (!doc.sliceString(a, b).trim()) flush();
    else {
      if (start < 0) start = a;
      end = b;
    }
  }
  flush();
  return out;
}

const WORD = /[\p{L}\p{N}]/u;
const JOIN = /['’-]/;
function wordAt(doc: Text, pos: number): Span | null {
  const line = doc.lineAt(pos);
  const t = line.text;
  const w = (i: number) => {
    const c = t[i] ?? '';
    if (WORD.test(c)) return true;
    return JOIN.test(c) && WORD.test(t[i - 1] ?? '') && WORD.test(t[i + 1] ?? '');
  };
  let a = pos - line.from;
  let b = a;
  while (a > 0 && w(a - 1)) a--;
  while (b < t.length && w(b)) b++;
  return a < b ? [line.from + a, line.from + b] : null;
}

/** Leading `## `, `> `, list marker (with indentation) that stays outside the emphasis. */
const LINE_PREFIX = /^(?:[ \t]*(?:>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)|#{1,6}[ \t]+)+/;
const SCENE_CARD = /^>[ \t]*\w+:/;
const MARKUP_ONLY = /^[\s*_~`#>=-]*$/;

/** End of a leading `---` frontmatter block, or -1. */
function frontmatterEnd(doc: Text): number {
  if (doc.line(1).text.trim() !== '---') return -1;
  for (let n = 2; n <= doc.lines; n++) if (doc.line(n).text.trim() === '---') return doc.line(n).to;
  return -1;
}

/**
 * Splits `from..to` into the pieces emphasis goes around: line by line when lines carry a
 * prefix, never over frontmatter, scene cards or lines that are only markup.
 */
function refine(doc: Text, from: number, to: number): Span[] {
  const fm = frontmatterEnd(doc);
  const pieces: Span[] = [];
  let plain = true;
  for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) {
    const line = doc.line(n);
    if (line.to <= fm || (fm >= 0 && line.from <= fm)) {
      plain = false;
      continue;
    }
    const prefix = LINE_PREFIX.exec(line.text)?.[0].length ?? 0;
    let a = Math.max(line.from, from);
    const b = Math.min(line.to, to);
    if (a - line.from < prefix) a = line.from + prefix;
    const text = doc.sliceString(a, b);
    const lead = text.length - text.trimStart().length;
    const trimmed = text.trim();
    if (!trimmed || MARKUP_ONLY.test(trimmed) || SCENE_CARD.test(line.text)) {
      plain = false;
      continue;
    }
    if (prefix) plain = false;
    pieces.push([a + lead, a + lead + trimmed.length]);
  }
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  if (plain && first && last) return [[first[0], last[1]]];
  return pieces;
}

type Target = { seg: Span } | { del: Span[] } | { pair: number };

/** What toggling `kind` should touch for one selection range. */
function targetsFor(state: EditorState, range: SelectionRange, kind: Kind): Target[] {
  const { doc } = state;
  if (!range.empty)
    return paragraphs(doc, range.from, range.to)
      .flatMap(([a, b]) => refine(doc, a, b))
      .map((seg) => ({ seg }));

  const pos = range.from;
  const fm = frontmatterEnd(doc);
  if (fm >= 0 && pos <= fm) return [];
  const line = doc.lineAt(pos);
  // Inside an existing span on the line: take that one off.
  let best: { s: number; e: number; k: number } | undefined;
  for (const m of spansIn(line.text)) {
    const k = markLen(kind, m.ch, m.len);
    const rel = pos - line.from;
    if (k && rel >= m.s && rel <= m.e && (!best || m.e - m.s < best.e - best.s))
      best = { s: m.s, e: m.e, k };
  }
  if (best)
    return [
      {
        del: [
          [line.from + best.s, line.from + best.s + best.k],
          [line.from + best.e - best.k, line.from + best.e],
        ],
      },
    ];
  // Right after opening an empty pair: take it back.
  const empty = findMarks(doc, pos, pos, kind);
  if (empty) return [{ del: empty.marks }];
  const word = wordAt(doc, pos);
  if (word) return refine(doc, word[0], word[1]).map((seg) => ({ seg }));
  return [{ pair: pos }];
}

/** Sorted, non-overlapping changes from raw deletions and insertions. */
function normalize(dels: Span[], ins: { at: number; text: string }[]): ChangeSpec[] {
  const merged: Span[] = [];
  for (const d of [...dels].sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    const last = merged[merged.length - 1];
    if (last && d[0] <= last[1]) last[1] = Math.max(last[1], d[1]);
    else merged.push([d[0], d[1]]);
  }
  const keep = ins.filter(({ at: p }) => !merged.some(([a, b]) => p > a && p < b));
  return [
    ...keep.map(({ at: from, text }) => ({ from, insert: text })),
    ...merged.map(([from, to]) => ({ from, to })),
  ].sort((x, y) => x.from - y.from || ('to' in x ? 1 : 0) - ('to' in y ? 1 : 0));
}

/** Toggles `**`, `*` or `~~` around every selection, one undo step. */
function toggleWrap(kind: Kind): StateCommand {
  const marker = MARKER[kind];
  return ({ state, dispatch }) => {
    const { doc } = state;
    const per = state.selection.ranges.map((range) => ({
      range,
      targets: targetsFor(state, range, kind),
    }));
    const dels: Span[] = [];
    const ins: { at: number; text: string }[] = [];
    // Collect first so ranges aimed at the same or touching text act once.
    const segs: Span[] = [];
    const pairs = new Set<number>();
    for (const { targets } of per)
      for (const t of targets) {
        if ('seg' in t) segs.push(t.seg);
        else if ('del' in t) dels.push(...t.del);
        else pairs.add(t.pair);
      }
    const merged: Span[] = [];
    for (const s of segs.sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
      const last = merged[merged.length - 1];
      if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
      else merged.push([s[0], s[1]]);
    }
    const info = merged.map(([a, b]) => ({ a, b, found: findMarks(doc, a, b, kind) }));
    const unwrap = info.length > 0 && info.every((i) => i.found && !i.found.dirty);
    for (const { a, b, found } of info) {
      if (unwrap && found) dels.push(...found.marks);
      else if (!found || found.dirty) {
        dels.push(...innerMarks(doc, a, b, kind));
        if (!found?.outside) ins.push({ at: a, text: marker }, { at: b, text: marker });
      }
    }
    for (const p of pairs) ins.push({ at: p, text: marker + marker });

    const changes = state.changes(normalize(dels, ins));
    const ranges = per.map(({ range, targets }) => {
      const pair = targets.find((t) => 'pair' in t);
      if (pair && 'pair' in pair)
        return EditorSelection.cursor(changes.mapPos(pair.pair, -1) + marker.length);
      const map = (pos: number, assoc: -1 | 1) => changes.mapPos(pos, assoc);
      if (range.empty) {
        // A cursor at the end of a word stays inside the closing marker.
        const word = wordAt(doc, range.from);
        const atEnd = !!word && range.from === word[1] && range.from !== word[0];
        return EditorSelection.cursor(map(range.from, atEnd ? -1 : 1));
      }
      const forward = range.anchor < range.head;
      return EditorSelection.range(
        map(range.anchor, forward ? 1 : -1),
        map(range.head, forward ? -1 : 1),
      );
    });
    dispatch(
      state.update({
        changes,
        selection: EditorSelection.create(ranges, state.selection.mainIndex),
        ...FORMAT,
      }),
    );
    return true;
  };
}

export const toggleBold = toggleWrap('bold');
export const toggleItalic = toggleWrap('italic');
export const toggleStrike = toggleWrap('strike');

/** The non-blank lines the selections touch (or the blank ones, when nothing else is). */
function targetLines(state: EditorState): Line[] {
  const { doc } = state;
  const seen = new Set<number>();
  const lines: Line[] = [];
  for (const r of state.selection.ranges) {
    const end = doc.lineAt(r.to);
    const last = !r.empty && end.from === r.to ? end.number - 1 : end.number;
    for (let n = doc.lineAt(r.from).number; n <= last; n++) {
      if (seen.has(n)) continue;
      seen.add(n);
      lines.push(doc.line(n));
    }
  }
  const filled = lines.filter((l) => l.text.trim());
  return filled.length ? filled : lines;
}

type Prefix = {
  /** Lines that already carry this prefix; when all do, it is removed. */
  has: RegExp;
  /** What to remove when switching it off. */
  off: RegExp;
  /** What to remove first when switching it on, if anything. */
  replace?: RegExp;
  /** Lines that already have the prefix are left alone when switching on. */
  keep?: boolean;
  /** The prefix goes after the line's indentation. */
  indent?: boolean;
  add: (index: number) => string;
};

const LIST_MARK = /^(?:[-*+]|\d+[.)])[ \t]+/;

function prefixCommand(prefix: Prefix): StateCommand {
  return ({ state, dispatch }) => {
    const parts = targetLines(state).map((line) => {
      const ind = prefix.indent ? (/^[ \t]*/.exec(line.text)?.[0].length ?? 0) : 0;
      return { at: line.from + ind, rest: line.text.slice(ind) };
    });
    const off = parts.every((p) => prefix.has.test(p.rest));
    const specs: ChangeSpec[] = [];
    parts.forEach(({ at: from, rest }, i) => {
      if (!off && prefix.keep && prefix.has.test(rest)) return;
      const strip = off ? prefix.off : prefix.replace;
      const old = strip?.exec(rest)?.[0] ?? '';
      const insert = off ? '' : prefix.add(i);
      if (old !== insert) specs.push({ from, to: from + old.length, insert });
    });
    const changes = state.changes(specs);
    // A cursor at the start of a line ends up after the prefix.
    const ranges = state.selection.ranges.map((r) =>
      r.empty && state.doc.lineAt(r.from).from === r.from
        ? EditorSelection.cursor(changes.mapPos(r.from, 1))
        : r.map(changes),
    );
    dispatch(
      state.update({
        changes,
        selection: EditorSelection.create(ranges, state.selection.mainIndex),
        ...FORMAT,
      }),
    );
    return true;
  };
}

const HEADING = /^#{1,6}(?:[ \t]+|$)/;
export const toggleSceneHeading = prefixCommand({
  has: /^##(?:[ \t]|$)/,
  off: /^##[ \t]*/,
  replace: HEADING,
  add: () => '## ',
});
export const plainParagraph = prefixCommand({
  has: /^(?![\s\S])/,
  off: HEADING,
  replace: HEADING,
  add: () => '',
});
export const toggleBlockquote = prefixCommand({
  has: /^>/,
  off: /^> ?/,
  keep: true,
  add: () => '> ',
});
export const toggleBulletList = prefixCommand({
  has: /^[-*+] /,
  off: /^[-*+][ \t]+/,
  replace: LIST_MARK,
  indent: true,
  add: () => '- ',
});
export const toggleNumberedList = prefixCommand({
  has: /^\d+[.)] /,
  off: /^\d+[.)][ \t]+/,
  replace: LIST_MARK,
  indent: true,
  add: (i) => `${i + 1}. `,
});

/** Starts a new `## ` scene heading below the current paragraph, with the cursor after it. */
export const insertSceneBreak: StateCommand = ({ state, dispatch }) => {
  const { doc } = state;
  let line = doc.lineAt(state.selection.main.head);
  let insert: string;
  if (line.text.trim()) {
    while (line.number < doc.lines && doc.line(line.number + 1).text.trim())
      line = doc.line(line.number + 1);
    insert = '\n\n## ';
  } else {
    insert = `${line.number > 1 && doc.line(line.number - 1).text.trim() ? '\n' : ''}## `;
  }
  dispatch(
    state.update({
      changes: { from: line.to, insert },
      selection: { anchor: line.to + insert.length },
      ...FORMAT,
    }),
  );
  return true;
};

/** Opens the find panel with the cursor in its replace field. */
const openReplace = (view: EditorView) => {
  openSearchPanel(view);
  const field = view.dom.querySelector<HTMLInputElement>('.cm-search [name=replace]');
  field?.focus();
  field?.select();
  return true;
};

/** Word-style formatting shortcuts. Mod-k and Mod-s belong to the page and are left alone. */
export const formatKeymap: KeyBinding[] = [
  { key: 'Mod-b', run: toggleBold, preventDefault: true },
  { key: 'Mod-i', run: toggleItalic, preventDefault: true },
  { key: 'Mod-Shift-x', run: toggleStrike, preventDefault: true },
  { key: 'Mod-Alt-2', run: toggleSceneHeading, preventDefault: true },
  { key: 'Mod-Alt-0', run: plainParagraph, preventDefault: true },
  { key: 'Mod-Shift-.', run: toggleBlockquote, preventDefault: true },
  { key: 'Mod-Shift-8', run: toggleBulletList, preventDefault: true },
  { key: 'Mod-Shift-7', run: toggleNumberedList, preventDefault: true },
  { key: 'Mod-Shift-Enter', run: insertSceneBreak, preventDefault: true },
  // Find has its own panel with replace; Mod-h and Mod-Alt-f open the same one.
  { key: 'Mod-h', run: openReplace, scope: 'editor search-panel', preventDefault: true },
  { key: 'Mod-Alt-f', run: openReplace, scope: 'editor search-panel', preventDefault: true },
  ...searchKeymap,
];

const panelTheme = EditorView.theme({
  '.cm-panels': {
    backgroundColor: 'var(--surface)',
    color: 'var(--foreground)',
    fontFamily: 'var(--font-body)',
  },
  '.cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '.cm-panels-bottom': { borderTop: '1px solid var(--border)' },
  '.cm-panel.cm-search': { padding: '8px 28px 8px 10px' },
  '.cm-panel.cm-search label': { color: 'var(--muted)', fontSize: '12px' },
  '.cm-panel.cm-search [name=close]': { color: 'var(--muted)' },
  '.cm-textfield': {
    backgroundColor: 'var(--background)',
    color: 'var(--foreground)',
    border: '1px solid var(--control-border)',
    borderRadius: '6px',
  },
  '.cm-textfield:focus': { outline: '2px solid var(--accent)', outlineOffset: '-1px' },
  '.cm-button': {
    backgroundImage: 'none',
    backgroundColor: 'var(--surface-raised)',
    color: 'var(--foreground)',
    border: '1px solid var(--control-border)',
    borderRadius: '6px',
  },
  '.cm-button:active': { backgroundImage: 'none', backgroundColor: 'var(--surface-selected)' },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 25%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 50%, transparent)',
  },
});

/** Find panel and formatting keys, to sit ahead of the default keymap. */
export const formatExtensions = [search({ top: true }), keymap.of(formatKeymap), panelTheme];
