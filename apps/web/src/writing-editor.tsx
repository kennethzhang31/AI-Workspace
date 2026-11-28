import { autocompletion, type CompletionContext } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxHighlighting } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  keymap,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import { classHighlighter } from '@lezer/highlight';
import { useEffect, useRef } from 'react';
import {
  findLinks,
  linkAt,
  linkQuery,
  linkTextFor,
  matchNotes,
  type NoteRef,
} from './writing-links';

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

export type WritingEditorProps = {
  /** The text loaded into the editor; remount (change `key`) to load other text. */
  initial: string;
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
          keymap.of([...defaultKeymap, ...historyKeymap]),
          markdown(),
          syntaxHighlighting(classHighlighter),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ 'aria-label': 'Note text', spellcheck: 'true' }),
          wikilinks,
          autocompletion({ override: [complete], icons: false }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onChange(update.state.doc.toString());
          }),
          EditorView.domEventHandlers({
            mousedown: (event, editor) => {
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
    return () => view.destroy();
  }, []);
  return <div className="writing-editor" ref={host} />;
}
