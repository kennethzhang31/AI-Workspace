import { isolateHistory } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import {
  ChangeSet,
  EditorSelection,
  type EditorState,
  type Extension,
  type Transaction,
} from '@codemirror/state';
import { EditorView } from '@codemirror/view';

/**
 * Smart typography as you type: curly quotes, `--` to an em dash, `...` to an ellipsis. The typed
 * character goes in first and the substitution is its own history step, so one undo gives back
 * exactly what was typed.
 */

export type Substitution = { from: number; to: number; insert: string; isolate: boolean };

const CARD = /^>\s?(gist|pov|place|characters|threads|beats)\s*:/i;
const CODE = /Code|FencedCode|InlineCode/;

function plainText(state: EditorState, pos: number): boolean {
  const { doc } = state;
  const line = doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  if ((before.match(/`/g)?.length ?? 0) % 2 === 1) return false;
  if (CARD.test(line.text)) return false;
  if (before.lastIndexOf('[[') > before.lastIndexOf(']]')) return false;
  if (before.lastIndexOf('<!--') > before.lastIndexOf('-->')) return false;
  // Frontmatter, closed or not yet closed, is not prose.
  if (line.number > 1 && doc.line(1).text.trimEnd() === '---') {
    let close = 0;
    for (let n = 2; n <= doc.lines && !close; n++)
      if (doc.line(n).text.trimEnd() === '---') close = n;
    if (!close || line.number <= close) return false;
  }
  for (let node = syntaxTree(state).resolveInner(pos, -1); node.parent; node = node.parent)
    if (CODE.test(node.name)) return false;
  return true;
}

const ELISIONS = new Set(['tis', 'twas', 'em', 'til', 'cause', 'bout']);
const OPENING = /[\s([{—–“‘]/;

/** An opening single quote that starts the word just before the cursor, if there is one. */
function openWord(before: string): { at: number; word: string } | null {
  const m = /(^|[\s([{—–“])‘(\p{L}+)$/u.exec(before);
  return m
    ? { at: before.length - (m[2] ?? '').length - 1, word: (m[2] ?? '').toLowerCase() }
    : null;
}

/** What typing `ch` at `pos` should become, or null to leave it alone. */
export function smartSubstitution(
  state: EditorState,
  pos: number,
  ch: string,
): Substitution | null {
  const line = state.doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  const prev = before.slice(-1);
  const start = pos - before.length;
  const smart = ['"', "'", '-', '.'].includes(ch);
  const ending = /[\s.,;:!?)\]]/.test(ch) && openWord(before) !== null;
  const digitAfterQuote = /\d/.test(ch) && prev === '‘';
  if (!(smart || ending || digitAfterQuote) || !plainText(state, pos)) return null;
  if (digitAfterQuote) return { from: pos - 1, to: pos, insert: `’${ch}`, isolate: true };
  if (ending) {
    const open = openWord(before);
    if (!open || !ELISIONS.has(open.word)) return null;
    return {
      from: start + open.at,
      to: pos,
      insert: `’${before.slice(open.at + 1)}${ch}`,
      isolate: true,
    };
  }
  if (ch === '"' || ch === "'") {
    if (ch === "'") {
      const open = openWord(before);
      if (open?.word === 'n')
        return { from: start + open.at, to: pos, insert: '’n’', isolate: true };
    }
    // Emphasis marks and an ellipsis do not change what comes before them.
    let i = before.length;
    while (i > 0 && /[*_~…]/.test(before[i - 1] ?? '')) i--;
    const context = before[i - 1] ?? '';
    const open = i === 0 || OPENING.test(context);
    const word = i === before.length && /[\p{L}\p{N}]/u.test(prev);
    const insert = ch === '"' ? (open ? '“' : '”') : open && !word ? '‘' : '’';
    return { from: pos, to: pos, insert, isolate: true };
  }
  if (ch === '-') {
    if (prev === '—') return { from: pos - 1, to: pos, insert: '---', isolate: false };
    if (prev !== '-' || before.slice(-2, -1) === '-') return null;
    // `<!--` and addresses keep their dashes.
    if (before.endsWith('<!-')) return null;
    if ((before.split(/\s/).pop() ?? '').includes('://')) return null;
    return { from: pos - 1, to: pos, insert: '—', isolate: true };
  }
  if (before.endsWith('..') && before.slice(-3, -2) !== '.')
    return { from: pos - 2, to: pos, insert: '…', isolate: true };
  return null;
}

type Target = { state: EditorState; dispatch: (tr: Transaction) => void };

/**
 * Types `ch` at every selection range with its substitution, keeping all cursors; a selection is
 * replaced, as in a word processor. False when nothing smart applies and the editor should type.
 * (`pos` is the main cursor and kept for callers that pass it.)
 */
export function typeSmart(target: Target, _pos: number, ch: string): boolean {
  const { state } = target;
  const quote = ch === '"' || ch === "'";
  const subs = state.selection.ranges.map((range) =>
    range.empty || quote ? smartSubstitution(state, range.from, ch) : null,
  );
  if (subs.every((sub) => !sub)) return false;
  const direct = subs.every((sub) => !sub || !sub.isolate);
  if (direct) {
    target.dispatch(
      state.update(
        state.changeByRange((range) => {
          const sub = subs[state.selection.ranges.indexOf(range)];
          const from = sub ? sub.from : range.from;
          const insert = sub ? sub.insert : ch;
          return {
            changes: { from, to: sub ? sub.to : range.to, insert },
            range: EditorSelection.cursor(from + insert.length),
          };
        }),
        { userEvent: 'input.type' },
      ),
    );
    return true;
  }
  const typed = state.update(
    state.changeByRange((range) => {
      const next = range.from + 1;
      return {
        changes: { from: range.from, to: range.to, insert: ch },
        range: EditorSelection.cursor(next),
      };
    }),
    { userEvent: 'input.type' },
  );
  target.dispatch(typed);
  // Each cursor now sits just after its literal character; swap that for the substitution.
  const heads = typed.state.selection.ranges.map((range) => range.head);
  const specs = heads.flatMap((head, i) => {
    const sub = subs[i];
    const old = state.selection.ranges[i];
    if (!sub || !old) return [];
    return [{ from: head - 1 - (old.from - sub.from), to: head, insert: sub.insert }];
  });
  const changes = ChangeSet.of(specs, typed.state.doc.length);
  target.dispatch(
    typed.state.update({
      changes,
      // A cursor sits at the end of what was replaced; mapping puts it after the new text.
      selection: EditorSelection.create(
        heads.map((head) => EditorSelection.cursor(changes.mapPos(head, 1))),
        typed.state.selection.mainIndex,
      ),
      annotations: isolateHistory.of('full'),
      userEvent: 'input.type',
    }),
  );
  return true;
}

export const smartTypography: Extension = EditorView.inputHandler.of((view, from, to, text) => {
  if (text.length !== 1 || view.composing || view.state.readOnly) return false;
  const main = view.state.selection.main;
  if (main.from !== from || main.to !== to) return false;
  return typeSmart(view, from, text);
});
