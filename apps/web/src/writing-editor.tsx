import { autocompletion, type CompletionContext } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState, Prec, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  hoverTooltip,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { classHighlighter } from '@lezer/highlight';
import { type RefObject, useEffect, useRef } from 'react';
import { formatExtensions } from './writing-format';
import {
  findLinks,
  linkAt,
  linkQuery,
  linkTextFor,
  matchNotes,
  type NoteRef,
} from './writing-links';
import { livePreview } from './writing-preview';
import { refreshToolbar, selectionToolbar, type ToolbarActions } from './writing-toolbar';
import { smartTypography } from './writing-typography';

const linkMark = Decoration.mark({ class: 'cm-wikilink' });

/** Marks `[[links]]` in the visible lines. */
const wikilinks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view);
    }
    build(view: EditorView) {
      const marks = [];
      for (const { from, to } of view.visibleRanges) {
        for (const link of findLinks(view.state.doc.sliceString(from, to), from))
          marks.push(linkMark.range(link.from, link.to));
      }
      return Decoration.set(marks, true);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

/** Text an AI draft would add at the cursor, shown dimmed until it is accepted or dropped. */
type Ghost = { pos: number; text: string } | null;
const setGhost = StateEffect.define<Ghost>();
class GhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(other: GhostWidget) {
    return other.text === this.text;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-ghost';
    span.textContent = this.text;
    return span;
  }
}
const ghostField = StateField.define<Ghost>({
  create: () => null,
  // Any edit drops the ghost: it was written for the text as it stood.
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setGhost)) return effect.value;
    return transaction.docChanged ? null : value;
  },
  provide: (field) => [
    // Nothing can be typed while a draft is waiting at the cursor; it was written for this text.
    EditorState.readOnly.from(field, (ghost) => ghost !== null),
    EditorView.decorations.from(field, (ghost) =>
      ghost
        ? Decoration.set([
            Decoration.widget({ widget: new GhostWidget(ghost.text), side: 1 }).range(ghost.pos),
          ])
        : Decoration.none,
    ),
  ],
});

/** The passage a rewrite is about, marked like a commented range; it follows edits around it. */
type Range = { from: number; to: number } | null;
const setSuggestion = StateEffect.define<Range>();
const suggestMark = Decoration.mark({ class: 'cm-suggest' });
const suggestionField = StateField.define<Range>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setSuggestion)) return effect.value;
    if (!value || !transaction.docChanged) return value;
    const from = transaction.changes.mapPos(value.from, 1);
    const to = transaction.changes.mapPos(value.to, -1);
    return from < to ? { from, to } : null;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (range) =>
      range ? Decoration.set([suggestMark.range(range.from, range.to)]) : Decoration.none,
    ),
});

/** What the page can ask of the editor. */
export type WritingEditorHandle = {
  /** The main selection; `head` is the cursor. */
  selection: () => { from: number; to: number; head: number };
  setGhost: (text: string | null, pos?: number) => void;
  /** The text in the editor now. */
  text: () => string;
  /** Selects a range and scrolls it into view. */
  select: (from: number, to: number) => void;
  /** Marks the passage a suggestion is about, or clears the mark. */
  setSuggestion: (range: { from: number; to: number } | null) => void;
  /** The marked passage now, after any edits around it. */
  suggestion: () => { from: number; to: number } | null;
  /** Replaces a range as one editor transaction (one undo step). */
  replace: (from: number, to: number, insert: string) => void;
  /** The top of the line holding `pos`, in pixels from the top of the editor box. */
  topOf: (pos: number) => number;
};

export type WritingEditorProps = {
  /** Filled while the editor is mounted. */
  handle?: RefObject<WritingEditorHandle | null>;
  onGhostAccept?: () => void;
  onGhostDiscard?: () => void;
  onContinue?: () => void;
  /** Right-click on selected text: the page shows its own menu at these coordinates. */
  onSelectionMenu?: (x: number, y: number) => void;
  /** Line heights or positions changed, so anything aligned to the text should re-measure. */
  onGeometry?: () => void;
  /** The text loaded into the editor; remount (change `key`) to load other text. */
  initial: string;
  /** Hide Markdown marks away from the cursor (default on). */
  livePreview?: boolean;
  /** `smart` turns quotes, dashes and ellipses into typographic ones as you type. */
  typography?: 'smart' | 'straight';
  /** Actions for the bar above a selection; leave out for none. */
  toolbar?: ToolbarActions;
  /** The text and selection, shortly after they change (and once when the editor opens). */
  onSnapshot?: (state: { text: string; from: number; to: number; head: number }) => void;
  notes: NoteRef[];
  onChange: (text: string) => void;
  onOpenLink: (target: string) => void;
  /** First lines of the note a link points at, or null when it does not resolve. */
  preview: (target: string) => Promise<string | null>;
};

export function WritingEditor(props: WritingEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const viewRef = useRef<EditorView | null>(null);
  const previewSlot = useRef(new Compartment());
  const typingSlot = useRef(new Compartment());
  // biome-ignore lint/correctness/useExhaustiveDependencies: the editor is made once; later props reach it through `latest` and the slots below
  useEffect(() => {
    if (!host.current) return;
    const lineLink = (view: EditorView, pos: number) => {
      const line = view.state.doc.lineAt(pos);
      const link = linkAt(line.text, pos - line.from);
      return link && { ...link, from: line.from + link.from, to: line.from + link.to };
    };
    const complete = (context: CompletionContext) => {
      const line = context.state.doc.lineAt(context.pos);
      const typed = linkQuery(line.text.slice(0, context.pos - line.from));
      if (!typed) return null;
      const { notes } = latest.current;
      return {
        from: line.from + typed.from,
        filter: false,
        options: matchNotes(notes, typed.query).map((note) => {
          const text = linkTextFor(note, notes);
          return {
            label: text,
            detail: note.path.replace(/\.md$/, ''),
            apply: (view: EditorView, _: unknown, from: number, to: number) => {
              const closed = view.state.doc.sliceString(to, to + 2) === ']]';
              const insert = closed ? text : `${text}]]`;
              view.dispatch({
                changes: { from, to, insert },
                selection: { anchor: from + text.length + 2 },
              });
            },
          };
        }),
      };
    };
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: latest.current.initial,
        extensions: [
          history(),
          // Draws the selection itself, so it stays visible while a rewrite box has focus.
          drawSelection(),
          ghostField,
          suggestionField,
          Prec.highest(
            keymap.of([
              {
                key: 'Tab',
                run: (editor) => {
                  if (!editor.state.field(ghostField)) return false;
                  latest.current.onGhostAccept?.();
                  return true;
                },
              },
              {
                key: 'Escape',
                run: (editor) => {
                  if (!editor.state.field(ghostField)) return false;
                  latest.current.onGhostDiscard?.();
                  return true;
                },
              },
              {
                key: 'Mod-Enter',
                run: () => {
                  latest.current.onContinue?.();
                  return true;
                },
              },
            ]),
          ),
          formatExtensions,
          previewSlot.current.of(props.livePreview === false ? [] : livePreview),
          typingSlot.current.of(props.typography === 'smart' ? smartTypography : []),
          selectionToolbar(() => latest.current.toolbar),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          markdown({ base: markdownLanguage }),
          syntaxHighlighting(classHighlighter),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ 'aria-label': 'Note text', spellcheck: 'true' }),
          wikilinks,
          autocompletion({ override: [complete], icons: false }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onChange(update.state.doc.toString());
            if (update.docChanged || update.selectionSet) schedule();
            if (update.docChanged || update.geometryChanged || update.viewportChanged)
              latest.current.onGeometry?.();
          }),
          EditorView.domEventHandlers({
            // A right-click inside the selection keeps it: the browser would otherwise move
            // the caret there, and the menu acts on the selected text.
            contextmenu: (event, editor) => {
              const { from, to } = editor.state.selection.main;
              const pos = editor.posAtCoords({ x: event.clientX, y: event.clientY });
              if (from === to || pos === null || pos < from || pos > to) return false;
              if (!latest.current.onSelectionMenu) return false;
              event.preventDefault();
              latest.current.onSelectionMenu(event.clientX, event.clientY);
              return true;
            },
            mousedown: (event, editor) => {
              if (event.button === 2) {
                const { from, to } = editor.state.selection.main;
                const pos = editor.posAtCoords({ x: event.clientX, y: event.clientY });
                if (from < to && pos !== null && pos >= from && pos <= to) {
                  event.preventDefault();
                  return true;
                }
                return false;
              }
              if (!(event.metaKey || event.ctrlKey)) return false;
              const pos = editor.posAtCoords({ x: event.clientX, y: event.clientY });
              const link = pos === null ? null : lineLink(editor, pos);
              if (!link) return false;
              event.preventDefault();
              latest.current.onOpenLink(link.target);
              return true;
            },
          }),
          hoverTooltip(async (editor, pos) => {
            const link = lineLink(editor, pos);
            if (!link) return null;
            const text = await latest.current.preview(link.target).catch(() => null);
            return {
              pos: link.from,
              end: link.to,
              above: true,
              create: () => {
                const dom = document.createElement('div');
                dom.className = 'writing-hovercard';
                dom.textContent = text ?? 'No note with that name yet';
                return { dom };
              },
            };
          }),
        ],
      }),
    });
    viewRef.current = view;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const emit = () => {
      const { from, to, head } = view.state.selection.main;
      latest.current.onSnapshot?.({ text: view.state.doc.toString(), from, to, head });
    };
    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(emit, 250);
    }
    emit();
    const handle = latest.current.handle;
    if (handle)
      handle.current = {
        selection: () => {
          const { from, to, head } = view.state.selection.main;
          return { from, to, head };
        },
        text: () => view.state.doc.toString(),
        select: (from, to) => {
          const end = view.state.doc.length;
          view.dispatch({
            selection: { anchor: Math.min(from, end), head: Math.min(to, end) },
            effects: EditorView.scrollIntoView(Math.min(from, end), { y: 'center' }),
          });
          view.focus();
        },
        setSuggestion: (range) => {
          const end = view.state.doc.length;
          view.dispatch({
            effects: setSuggestion.of(
              range && range.from < range.to
                ? { from: Math.min(range.from, end), to: Math.min(range.to, end) }
                : null,
            ),
          });
        },
        replace: (from, to, insert) =>
          view.dispatch({
            changes: { from, to, insert },
            userEvent: 'input.move',
            annotations: isolateHistory.of('full'),
          }),
        suggestion: () => view.state.field(suggestionField),
        topOf: (pos) => {
          const at = Math.min(pos, view.state.doc.length);
          const box = host.current?.getBoundingClientRect().top ?? 0;
          // Read from the live layout; documentTop is cached until the editor next measures.
          const coords = view.coordsAtPos(at, 1);
          if (coords) return coords.top - box;
          const content = view.contentDOM.getBoundingClientRect().top;
          return view.lineBlockAt(at).top + content - box;
        },
        setGhost: (text, pos) =>
          view.dispatch({
            effects: setGhost.of(
              text
                ? {
                    pos: Math.min(pos ?? view.state.selection.main.head, view.state.doc.length),
                    text,
                  }
                : null,
            ),
          }),
      };
    return () => {
      if (handle) handle.current = null;
      clearTimeout(timer);
      viewRef.current = null;
      view.destroy();
    };
  }, []);
  const { livePreview: preview, typography, toolbar } = props;
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: [
        previewSlot.current.reconfigure(preview === false ? [] : livePreview),
        typingSlot.current.reconfigure(typography === 'smart' ? smartTypography : []),
      ],
    });
  }, [preview, typography]);
  const hasToolbar = toolbar !== undefined;
  const busy = toolbar?.busy;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the bar reads the latest actions
  useEffect(() => {
    if (viewRef.current) refreshToolbar(viewRef.current);
  }, [hasToolbar, busy]);
  return <div className="writing-editor" ref={host} />;
}
