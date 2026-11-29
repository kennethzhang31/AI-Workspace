import { type EditorState, type Extension, Prec, StateEffect, StateField } from '@codemirror/state';
import {
  type EditorView,
  keymap,
  showTooltip,
  type Tooltip,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import { toggleBold, toggleItalic, toggleStrike } from './writing-format';

/** A small bar above selected text: bold, italic, strike, and the AI actions. */
export type ToolbarActions = {
  /** An AI run is under way for this note: the bar stays away. */
  busy: boolean;
  onImprove: () => void;
  onRewrite: () => void;
  onCheck: () => void;
};

const SETTLE_MS = 150;
const show = StateEffect.define<boolean>();
const refresh = StateEffect.define<null>();

/** True once the selection has stopped changing; any edit or new selection hides the bar again. */
const settled = StateField.define<{ on: boolean; n: number }>({
  create: () => ({ on: false, n: 0 }),
  update(value, tr) {
    let next = value;
    if (tr.docChanged || tr.selection) next = { ...next, on: false };
    for (const effect of tr.effects) {
      if (effect.is(show)) next = { ...next, on: effect.value };
      else if (effect.is(refresh)) next = { ...next, n: next.n + 1 };
    }
    return next.on === value.on && next.n === value.n ? value : next;
  },
});

function inFrontmatter(state: EditorState, pos: number): boolean {
  const { doc } = state;
  if (doc.line(1).text.trimEnd() !== '---') return false;
  for (let n = 2; n <= Math.min(doc.lines, 200); n++)
    if (doc.line(n).text.trimEnd() === '---') return pos <= doc.line(n).to;
  return false;
}

const mod = () => (/Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '') ? '⌘' : 'Ctrl+');

function build(view: EditorView, actions: ToolbarActions): HTMLElement {
  const dom = document.createElement('div');
  dom.className = 'writing-selbar';
  dom.setAttribute('role', 'toolbar');
  dom.setAttribute('aria-label', 'Format selection');
  const add = (label: string, text: string, tip: string, run: () => void, extra = '') => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.className = extra;
    button.title = tip;
    button.setAttribute('aria-label', tip.replace(/ \(.*\)$/, ''));
    button.dataset.action = label;
    // Pressing a button must not take the selection away from the text.
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => {
      run();
      view.focus();
    });
    dom.append(button);
  };
  add('bold', 'B', `Bold (${mod()}B)`, () => toggleBold(view), 'is-bold');
  add('italic', 'I', `Italic (${mod()}I)`, () => toggleItalic(view), 'is-italic');
  add('strike', 'S', `Strikethrough (${mod()}Shift+X)`, () => toggleStrike(view), 'is-strike');
  const rule = document.createElement('span');
  rule.className = 'writing-selbar-rule';
  dom.append(rule);
  add('improve', 'Improve', 'Improve this passage', actions.onImprove);
  add('rewrite', 'Rewrite…', 'Rewrite this passage', actions.onRewrite);
  add('check', 'Check canon', 'Check this passage against canon', actions.onCheck);
  return dom;
}

/** The bar as an editor extension; `get` supplies the actions (none: no bar). */
export function selectionToolbar(get: () => ToolbarActions | undefined): Extension {
  const tooltip = showTooltip.compute([settled, 'selection'], (state): Tooltip | null => {
    const actions = get();
    const range = state.selection.main;
    if (!state.field(settled).on || range.empty || !actions || actions.busy) return null;
    if (inFrontmatter(state, range.from)) return null;
    return {
      pos: range.from,
      above: true,
      create: (view) => ({ dom: build(view, actions) }),
    };
  });
  const timer = ViewPlugin.fromClass(
    class {
      timeout: ReturnType<typeof setTimeout> | undefined;
      down = false;
      up = (event: MouseEvent) => {
        // A button released elsewhere ends the press, but only a release in the editor can settle.
        const wasDown = this.down;
        this.down = false;
        if (wasDown || this.view.dom.contains(event.target as Node)) this.schedule();
      };
      constructor(readonly view: EditorView) {
        document.addEventListener('mouseup', this.up);
      }
      schedule() {
        clearTimeout(this.timeout);
        if (this.down || this.view.state.selection.main.empty) return;
        this.timeout = setTimeout(() => {
          if (!this.view.state.selection.main.empty) this.view.dispatch({ effects: show.of(true) });
        }, SETTLE_MS);
      }
      update(update: ViewUpdate) {
        if (update.selectionSet || update.docChanged) this.schedule();
      }
      destroy() {
        clearTimeout(this.timeout);
        document.removeEventListener('mouseup', this.up);
      }
    },
    {
      eventHandlers: {
        mousedown() {
          this.down = true;
          clearTimeout(this.timeout);
        },
      },
    },
  );
  return [
    settled,
    tooltip,
    timer,
    Prec.high(
      keymap.of([
        {
          key: 'Escape',
          run: (view) => {
            if (!view.state.field(settled).on) return false;
            view.dispatch({ effects: show.of(false) });
            return true;
          },
        },
      ]),
    ),
  ];
}

/** Re-evaluates the bar after the actions it was given changed. */
export const refreshToolbar = (view: EditorView) => view.dispatch({ effects: refresh.of(null) });
