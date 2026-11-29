import { syntaxTree } from '@codemirror/language';
import type { EditorState, Extension, Range } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';

/**
 * Live preview: the marks of emphasis, strikethrough and `[[Target|label]]` links are hidden
 * except on lines the selection touches, and `##` marks are dimmed. The text never changes.
 */

export type Preview = { hide: [number, number][]; dim: [number, number][] };

const LABELLED = /\[\[([^[\]|#\n]+?)(?:#[^[\]|\n]*)?\|([^[\]\n]*)\]\]/g;
const MARKS = new Set(['EmphasisMark', 'StrikethroughMark']);
const SPANS = new Set(['Emphasis', 'StrongEmphasis', 'Strikethrough']);

/** The ranges to hide and to dim inside `ranges` (normally the visible ones). */
export function previewRanges(
  state: EditorState,
  ranges: readonly { from: number; to: number }[],
): Preview {
  const { doc } = state;
  const active = new Set<number>();
  for (const r of state.selection.ranges)
    for (let n = doc.lineAt(r.from).number; n <= doc.lineAt(r.to).number; n++) active.add(n);
  const touched = (from: number, to: number) => {
    for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++)
      if (active.has(n)) return true;
    return false;
  };
  const hide = new Map<number, number>();
  const dim = new Map<number, number>();
  for (const { from, to } of ranges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name.startsWith('ATXHeading')) {
          const mark = node.node.getChild('HeaderMark');
          if (mark) dim.set(mark.from, mark.to);
        } else if (SPANS.has(node.name)) {
          const marks = [];
          for (let child = node.node.firstChild; child; child = child.nextSibling)
            if (MARKS.has(child.name)) marks.push(child);
          const open = marks[0];
          const close = marks[marks.length - 1];
          if (open && close && open !== close && !touched(open.from, close.to)) {
            hide.set(open.from, open.to);
            hide.set(close.from, close.to);
          }
        }
      },
    });
    for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) {
      const line = doc.line(n);
      if (active.has(n) || !line.text.includes('[[')) continue;
      for (const m of line.text.matchAll(LABELLED)) {
        if (!m[2]?.trim()) continue;
        const start = line.from + (m.index ?? 0);
        const end = start + m[0].length;
        hide.set(start, end - m[2].length - 2);
        hide.set(end - 2, end);
      }
    }
  }
  const sorted = (map: Map<number, number>) =>
    [...map].sort((a, b) => a[0] - b[0]) as [number, number][];
  return { hide: sorted(hide), dim: sorted(dim) };
}

const hidden = Decoration.replace({});
const dimmed = Decoration.mark({ class: 'cm-live-dim' });

function build(state: EditorState, ranges: readonly { from: number; to: number }[]): DecorationSet {
  const { hide, dim } = previewRanges(state, ranges);
  const all: Range<Decoration>[] = [
    ...hide.map(([a, b]) => hidden.range(a, b)),
    ...dim.map(([a, b]) => dimmed.range(a, b)),
  ];
  return Decoration.set(all, true);
}

export const livePreview: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view.state, view.visibleRanges);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.selectionSet ||
        syntaxTree(update.state) !== syntaxTree(update.startState)
      )
        this.decorations = build(update.state, update.view.visibleRanges);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);
