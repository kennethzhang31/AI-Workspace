import type {
  LibraryNote,
  LibraryTreeNode,
  WritingChoice,
  WritingConfig,
} from '@ai-workspace/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronRight,
  FileText,
  Folder,
  List,
  Maximize2,
  Network,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Settings,
} from 'lucide-react';
import {
  type FormEvent,
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { ApiError, type createApi } from './api';
import { Button } from './button';
import { DirectoryField } from './directory-field';
import { Modal } from './modal';
import {
  AiBar,
  AiPanel,
  type AiRun,
  AiSettingsDialog,
  isReview,
  RewriteComposer,
  RunBackendPicker,
  useAiConfig,
  useSummarizeStale,
  useWritingAi,
} from './writing-ai';
import { WritingEditor, type WritingEditorHandle } from './writing-editor';
import { ficFolders, matchNotes, type NoteRef, noteRefs } from './writing-links';
import { live } from './writing-live';
import { ficOfPath, headingOffset } from './writing-publish';
import { createSaveQueue, type SaveState, saveAsCopy } from './writing-save';
import { SceneOutline } from './writing-scenes';
import { StatusLine } from './writing-status';
import { ExportDialog, GraphView, ImportDialog, OutlineView } from './writing-views';
import './writing.css';

type Api = ReturnType<typeof createApi>;

const CHAPTER = /(^|\/)Chapters\/[^/]+\.md$/;
const errorText = (error: unknown) => (error instanceof Error ? error.message : 'Request failed');
const SAVE_LABEL: Record<SaveState, string> = {
  saved: 'Saved',
  dirty: 'Unsaved changes',
  saving: 'Saving…',
  conflict: 'Changed on disk',
  error: 'Save failed',
};

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

export function WritingView({ api }: { api: Api }) {
  const config = useQuery({
    queryKey: ['library', 'config'],
    queryFn: () => api.library.config(),
  });
  if (config.isPending) return <p className="muted">Loading the Library…</p>;
  if (config.isError)
    return (
      <div role="alert" className="error">
        Writing is unavailable: {errorText(config.error)}
      </div>
    );
  if (!config.data.root || !config.data.available)
    return <LibrarySetup api={api} root={config.data.root} />;
  return <Workspace api={api} root={config.data.root} />;
}

export function LibrarySetup({ api, root }: { api: Api; root: string | null }) {
  const client = useQueryClient();
  const [path, setPath] = useState(root ?? '');
  const save = useMutation({
    mutationFn: () => api.library.setRoot(path.trim()),
    onSuccess: () => client.invalidateQueries({ queryKey: ['library'] }),
  });
  return (
    <section className="panel writing-setup">
      <h2>Choose your Library folder</h2>
      <p className="muted">
        Your fandoms, canon notes and fics live here as plain Markdown files. The app writes only
        inside this folder, plus a hidden <code>.studio</code> folder for history.
      </p>
      {root && (
        <p role="alert" className="error">
          The saved folder {root} is not available.
        </p>
      )}
      <form
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (path.trim()) save.mutate();
        }}
      >
        <DirectoryField id="library-root" label="Library folder" value={path} onChange={setPath}>
          An existing absolute folder on the workstation. It can be empty.
        </DirectoryField>
        <Button type="submit" disabled={!path.trim() || save.isPending}>
          {save.isPending ? 'Saving…' : 'Use this folder'}
        </Button>
        {save.isError && (
          <p role="alert" className="error">
            {errorText(save.error)}
          </p>
        )}
      </form>
    </section>
  );
}

function Workspace({ api, root }: { api: Api; root: string }) {
  const client = useQueryClient();
  const [path, setPath] = useState<string | null>(null);
  const [left, setLeft] = useState(true);
  const [right, setRight] = useState(true);
  const [focus, setFocus] = useState(false);
  /** A suggestion is open in the margin beside the text, so the details panel steps aside. */
  const [margin, setMargin] = useState(false);
  const [search, setSearch] = useState('');
  const [palette, setPalette] = useState(false);
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [save, setSave] = useState<SaveState>('saved');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  const [aiHost, setAiHost] = useState<HTMLElement | null>(null);
  const [aiSettings, setAiSettings] = useState(false);
  const [view, setView] = useState<'note' | 'outline' | 'graph'>('note');
  /** A scene heading to scroll to in the note just opened; the nonce makes a repeat count. */
  const [reveal, setReveal] = useState<{ heading: string; nonce: number } | null>(null);
  const [exporting, setExporting] = useState<'ao3' | 'ffn' | null>(null);
  const [importing, setImporting] = useState(false);
  const aiCommands = useRef<((run: AiRun) => void) | null>(null);
  const flushSave = useRef<(() => Promise<boolean>) | null>(null);
  const aiConfig = useAiConfig(api);
  /** The chapter whose draft was just applied: offer to update the bible from it. */
  const [offer, setOffer] = useState<string | null>(null);
  const summarize = useSummarizeStale(api, setNotice);
  const chapter = path !== null && CHAPTER.test(path);
  const tree = useQuery({ queryKey: ['library', 'tree'], queryFn: () => api.library.tree() });
  const notes = useMemo(() => noteRefs(tree.data ?? []), [tree.data]);
  const refresh = () => void client.invalidateQueries({ queryKey: ['library'] });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPalette(true);
      }
      // Ctrl+S saves the open note now, instead of the browser saving the page as HTML.
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        const flush = flushSave.current;
        if (flush)
          void flush().then((saved) => {
            if (!saved) setNotice('The note could not be saved.');
          });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const open = (next: string, heading?: string) => {
    setNotice('');
    setPath(next);
    setView('note');
    setReveal(heading ? { heading, nonce: Date.now() } : null);
  };
  const ficFolder = path ? ficOfPath(path) : null;
  const showLeft = left && !focus && !margin;
  const showRight = right && !focus && !margin && path !== null;
  return (
    <div className={`writing-view${showLeft ? ' with-left' : ''}${showRight ? ' with-right' : ''}`}>
      <header className="writing-toolbar">
        <button
          type="button"
          className="icon-button"
          aria-label="Toggle files"
          aria-pressed={left}
          onClick={() => setLeft(!left)}
        >
          <PanelLeft size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <Crumbs path={path} root={root} />
        {path && (
          <output className={`writing-save writing-save-${save}`} aria-live="polite">
            {SAVE_LABEL[save]}
          </output>
        )}
        <span className="writing-sep" aria-hidden="true" />
        <button
          type="button"
          className="icon-button"
          aria-label="Outline"
          aria-pressed={view === 'outline'}
          disabled={!ficFolder}
          onClick={() => setView(view === 'outline' ? 'note' : 'outline')}
        >
          <List size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Graph"
          aria-pressed={view === 'graph'}
          onClick={() => setView(view === 'graph' ? 'note' : 'graph')}
        >
          <Network size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <span className="writing-sep" aria-hidden="true" />
        <button
          type="button"
          className="icon-button"
          aria-label="Open note (Ctrl+K)"
          onClick={() => setPalette(true)}
        >
          <Search size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="AI settings"
          title="AI settings: backend and model"
          onClick={() => setAiSettings(true)}
        >
          <Settings size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <span className="writing-sep" aria-hidden="true" />
        <button
          type="button"
          className="icon-button"
          aria-label="Focus mode"
          aria-pressed={focus}
          onClick={() => setFocus(!focus)}
        >
          <Maximize2 size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Toggle note details"
          aria-pressed={right}
          onClick={() => setRight(!right)}
        >
          <PanelRight size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </header>
      {showLeft && (
        <nav className="writing-left" aria-label="Library files">
          <div className="writing-search">
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search notes"
              aria-label="Search notes"
            />
            <button
              type="button"
              className="icon-button"
              aria-label="New fic or note"
              onClick={() => setCreating(true)}
            >
              <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </div>
          {search.trim() ? (
            <SearchResults api={api} query={search} current={path} onOpen={open} />
          ) : tree.isPending ? (
            <p className="muted">Loading…</p>
          ) : tree.isError ? (
            <p role="alert" className="error">
              {errorText(tree.error)}
            </p>
          ) : tree.data.length === 0 ? (
            <p className="muted">Empty. Use + to start a fic or a canon note.</p>
          ) : (
            <Tree nodes={tree.data} current={path} onOpen={open} />
          )}
        </nav>
      )}
      <main className="writing-center">
        {notice && <output className="writing-notice">{notice}</output>}
        {summarize.running && (
          <div className="writing-notice writing-offer">
            <span>Summarizing chapters…</span>
            <Button variant="secondary" onClick={summarize.stop}>
              Stop
            </Button>
          </div>
        )}
        {offer !== null && offer === path && chapter && (
          <div className="writing-notice writing-offer">
            <span>Draft applied. Record what it established in your notes?</span>
            <Button
              variant="secondary"
              onClick={() => {
                setOffer(null);
                aiCommands.current?.({ action: 'extract', scope: 'chapter' });
              }}
            >
              Update bible from this chapter
            </Button>
            <Button variant="secondary" onClick={() => setOffer(null)}>
              Not now
            </Button>
          </div>
        )}
        {view === 'outline' && ficFolder && <OutlineView api={api} fic={ficFolder} onOpen={open} />}
        {view === 'graph' && (
          <GraphView api={api} tree={tree.data ?? []} fic={ficFolder} onOpen={open} />
        )}
        {path ? (
          <div hidden={view !== 'note'}>
            <NoteEditor
              key={`${path}:${reload}`}
              api={api}
              path={path}
              notes={notes}
              onOpen={open}
              onNotice={setNotice}
              onSave={setSave}
              aiHost={aiHost}
              aiCommands={aiCommands}
              onAiStart={() => setRight(true)}
              onAiApplied={() => setOffer(path)}
              onAiSettings={() => setAiSettings(true)}
              reveal={reveal}
              flushSave={flushSave}
              onMargin={setMargin}
            />
          </div>
        ) : (
          view === 'note' && (
            <div className="writing-empty">
              <FileText size={28} strokeWidth={1.25} aria-hidden="true" />
              <p>Open a note from the list</p>
              <p className="muted">
                or press <kbd>Ctrl</kbd> <kbd>K</kbd> to find one
              </p>
            </div>
          )
        )}
      </main>
      {showRight && path && (
        <aside className="writing-right" aria-label="Note details">
          {chapter && (
            <section>
              <h2>AI</h2>
              <div ref={setAiHost} />
            </section>
          )}
          <Details
            api={api}
            path={path}
            tree={tree.data ?? []}
            save={save}
            onOpen={open}
            onRename={() => setRenaming(true)}
            onDelete={() => setDeleting(true)}
            onRestored={() => setReload((value) => value + 1)}
            onNotice={setNotice}
            onSummarize={() => aiCommands.current?.({ action: 'summarize', scope: 'chapter' })}
            onExport={(target) =>
              void (async () => {
                // The export reads the saved note, so pending edits are saved first.
                if (flushSave.current && !(await flushSave.current()))
                  return setNotice('The note could not be saved, so nothing was exported.');
                setExporting(target);
              })()
            }
          />
        </aside>
      )}
      <AiSettingsDialog api={api} open={aiSettings} onClose={() => setAiSettings(false)} />
      {path && (
        <ExportDialog api={api} path={path} target={exporting} onClose={() => setExporting(null)} />
      )}
      <ImportDialog
        api={api}
        open={importing}
        tree={tree.data ?? []}
        defaultFandom={path?.split('/')[0] ?? ''}
        onClose={() => setImporting(false)}
        onCreated={(next) => {
          setImporting(false);
          refresh();
          open(next);
        }}
      />
      <Palette
        open={palette}
        notes={notes}
        views={{
          outline: ficFolder ? () => setView('outline') : null,
          graph: () => setView('graph'),
          importWiki: () => setImporting(true),
          aiSettings: () => setAiSettings(true),
        }}
        ai={
          chapter && path
            ? {
                run: aiCommands,
                config: aiConfig.data,
                summarizing: summarize.running,
                stopSummarizing: summarize.stop,
                summarizeStale: (backend) => void summarize.start(path, backend),
              }
            : null
        }
        onClose={() => setPalette(false)}
        onOpen={(next) => {
          setPalette(false);
          open(next);
        }}
      />
      <CreateDialog
        api={api}
        open={creating}
        tree={tree.data ?? []}
        onClose={() => setCreating(false)}
        onCreated={(next) => {
          setCreating(false);
          refresh();
          open(next);
        }}
      />
      {path && (
        <RenameDialog
          api={api}
          open={renaming}
          path={path}
          onClose={() => setRenaming(false)}
          onRenamed={(next, updated) => {
            setRenaming(false);
            refresh();
            open(next);
            setNotice(
              updated.length
                ? `Renamed. Updated links in ${updated.length} ${updated.length === 1 ? 'note' : 'notes'}.`
                : 'Renamed.',
            );
          }}
        />
      )}
      {path && (
        <DeleteDialog
          api={api}
          open={deleting}
          path={path}
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            setDeleting(false);
            setPath(null);
            refresh();
            setNotice('Deleted. Its last version is kept in the note history folder.');
          }}
        />
      )}
    </div>
  );
}

function Tree({
  nodes,
  current,
  onOpen,
}: {
  nodes: LibraryTreeNode[];
  current: string | null;
  onOpen: (path: string) => void;
}) {
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const render = (list: LibraryTreeNode[], depth: number) => (
    <ul className="writing-tree" style={{ ['--depth' as string]: depth }}>
      {list.map((node) => {
        if (node.kind === 'note')
          return (
            <li key={node.path}>
              <button
                type="button"
                className="writing-node"
                aria-current={node.path === current ? 'page' : undefined}
                onClick={() => onOpen(node.path)}
              >
                <FileText size={14} strokeWidth={1.5} aria-hidden="true" />
                <span title={node.name}>{node.name}</span>
              </button>
            </li>
          );
        const collapsed = closed.has(node.path);
        return (
          <li key={node.path}>
            <button
              type="button"
              className="writing-node writing-dir"
              aria-expanded={!collapsed}
              onClick={() =>
                setClosed((value) => {
                  const next = new Set(value);
                  if (!next.delete(node.path)) next.add(node.path);
                  return next;
                })
              }
            >
              <ChevronRight
                className="writing-chevron"
                size={14}
                strokeWidth={1.5}
                aria-hidden="true"
              />
              <Folder size={14} strokeWidth={1.5} aria-hidden="true" />
              <span title={node.name}>{node.name}</span>
            </button>
            {!collapsed && render(node.children ?? [], depth + 1)}
          </li>
        );
      })}
    </ul>
  );
  return render(nodes, 0);
}

/** The open note as a breadcrumb: folders muted, the note itself named, no extension. */
function Crumbs({ path, root }: { path: string | null; root: string }) {
  if (!path)
    return (
      <span className="writing-path" title={root}>
        <span className="writing-crumb-current">Library</span>
      </span>
    );
  const parts = path.replace(/\.md$/, '').split('/');
  const name = parts.pop() as string;
  return (
    <span className="writing-path" title={path}>
      {parts.map((part, index) => (
        <span key={`${index}:${part}`} className="writing-crumb">
          {part}
          <ChevronRight size={12} strokeWidth={1.5} aria-hidden="true" />
        </span>
      ))}
      <span className="writing-crumb-current">{name}</span>
    </span>
  );
}

function SearchResults({
  api,
  query,
  current,
  onOpen,
}: {
  api: Api;
  query: string;
  current: string | null;
  onOpen: (path: string) => void;
}) {
  const q = useDebounced(query.trim(), 250);
  const hits = useQuery({
    queryKey: ['library', 'search', q],
    queryFn: () => api.library.search(q),
    enabled: q !== '',
  });
  if (hits.isError)
    return (
      <p role="alert" className="error">
        {errorText(hits.error)}
      </p>
    );
  if (!hits.data) return <p className="muted">Searching…</p>;
  if (hits.data.length === 0) return <p className="muted">No notes match.</p>;
  return (
    <ul className="writing-hits">
      {hits.data.map((hit) => (
        <li key={hit.path}>
          <button
            type="button"
            className="writing-hit"
            aria-current={hit.path === current ? 'page' : undefined}
            onClick={() => onOpen(hit.path)}
          >
            <strong>{hit.title}</strong>
            <span className="fine">{hit.path}</span>
            {hit.snippet && <span className="writing-snippet">{hit.snippet}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Saves still running for notes that were closed, so reopening one waits for them. */
const savesInFlight = new Map<string, Promise<unknown>>();

const noteQuery = (api: Api, path: string) => ({
  queryKey: ['library', 'note', path],
  queryFn: async () => {
    await savesInFlight.get(path)?.catch(() => {});
    return api.library.note(path);
  },
  // Always read the file when a note opens, so a save that just finished is never missed.
  staleTime: 0,
  refetchOnMount: 'always' as const,
  refetchOnWindowFocus: false,
});
const isConflict = (error: unknown) =>
  error instanceof ApiError && (error.code === 'conflict' || error.status === 404);
const isTaken = (error: unknown) => error instanceof ApiError && error.code === 'exists';

/** What the editor needs from the page to show the AI panel and take its commands. */
type AiHooks = {
  aiHost: HTMLElement | null;
  aiCommands: MutableRefObject<((run: AiRun) => void) | null>;
  onAiStart: () => void;
  onAiSettings: () => void;
  /** A draft was applied to the note. */
  onAiApplied: () => void;
  /** Saves the open note's pending edits; resolves false when they could not be saved. */
  flushSave: MutableRefObject<(() => Promise<boolean>) | null>;
  /** Scrolls to a scene heading once the note is open. */
  reveal: { heading: string; nonce: number } | null;
  /** A suggestion card is open beside the text and needs the room the details panel takes. */
  onMargin: (open: boolean) => void;
};

function NoteEditor({
  api,
  path,
  notes,
  onOpen,
  onNotice,
  onSave,
  ...ai
}: {
  api: Api;
  path: string;
  notes: NoteRef[];
  onOpen: (path: string) => void;
  onNotice: (text: string) => void;
  onSave: (state: SaveState) => void;
} & AiHooks) {
  const note = useQuery(noteQuery(api, path));
  const [nonce, setNonce] = useState(0);
  if (note.isPending) return <p className="muted">Loading…</p>;
  if (note.isError)
    return (
      <p role="alert" className="error">
        {errorText(note.error)}
      </p>
    );
  return (
    <EditorHost
      key={nonce}
      api={api}
      path={path}
      note={note.data}
      notes={notes}
      onOpen={onOpen}
      onNotice={onNotice}
      onSave={onSave}
      {...ai}
      onReload={async () => {
        await note.refetch();
        setNonce((value) => value + 1);
      }}
    />
  );
}

function EditorHost({
  api,
  path,
  note,
  notes,
  onOpen,
  onNotice,
  onSave,
  onReload,
  aiHost,
  aiCommands,
  onAiStart,
  onAiSettings,
  onAiApplied,
  reveal,
  flushSave,
  onMargin,
}: {
  api: Api;
  path: string;
  note: LibraryNote;
  notes: NoteRef[];
  onOpen: (path: string) => void;
  onNotice: (text: string) => void;
  onSave: (state: SaveState) => void;
  onReload: () => Promise<void>;
} & AiHooks) {
  const client = useQueryClient();
  const editor = useRef<WritingEditorHandle | null>(null);
  const isChapter = CHAPTER.test(path);
  const aiConfig = useAiConfig(api);
  const [initial] = useState(note.content);
  useEffect(() => {
    if (!reveal) return;
    const at = headingOffset(editor.current?.text() ?? '', reveal.heading);
    if (at !== null) editor.current?.select(at, at);
  }, [reveal]);
  const [state, setState] = useState<SaveState>('saved');
  const [message, setMessage] = useState('');
  const queue = useRef<ReturnType<typeof createSaveQueue> | null>(null);
  const latest = useRef({ onSave, onNotice, onOpen, api });
  latest.current = { onSave, onNotice, onOpen, api };
  // The queue is made once per mount; later saves update the cache, never the queue.
  const start = useRef({ content: note.content, version: note.version });
  const copyOf = useCallback(
    (text: string) =>
      saveAsCopy(
        (copy, content) => latest.current.api.library.write(copy, content, null),
        isTaken,
        path,
        text,
      ),
    [path],
  );

  useEffect(() => {
    const label = path.replace(/\.md$/, '').split('/').pop();
    const created = createSaveQueue({
      text: start.current.content,
      version: start.current.version,
      send: (text, base) => latest.current.api.library.write(path, text, base),
      isConflict,
      onState: (next) => {
        setState(next);
        latest.current.onSave(next);
      },
      onSaved: (text, version) => {
        client.setQueryData<LibraryNote>(['library', 'note', path], (old) =>
          old ? { ...old, content: text, version } : old,
        );
        void client.invalidateQueries({ queryKey: ['library', 'note', path] });
      },
      onFailure: (error, text, conflict) => {
        if (!closed.current) {
          setMessage(errorText(error));
          return;
        }
        // The note was closed before its save finished: keep the words, say which note.
        const { onNotice: notice } = latest.current;
        if (conflict)
          void copyOf(text).then(
            (copy) => {
              void client.invalidateQueries({ queryKey: ['library'] });
              notice(`"${label}" changed on disk, so your last edits were saved as ${copy}.`);
            },
            (cause) => notice(`Could not save your last edits to "${label}": ${errorText(cause)}`),
          );
        else notice(`Could not save your last edits to "${label}": ${errorText(error)}`);
      },
    });
    const closed = { current: false };
    queue.current = created;
    latest.current.onSave('saved');
    // Hiding the tab saves with a normal request. Closing it sends a keepalive request, which
    // browsers cap at 64 KiB; a larger unsaved note asks the person to stay instead.
    const hidden = () => {
      if (document.visibilityState === 'hidden') void created.flush();
    };
    const leaving = (event: BeforeUnloadEvent) => {
      if (!created.pending()) return;
      const body = JSON.stringify({
        path,
        content: created.text(),
        baseVersion: created.version(),
      });
      if (new TextEncoder().encode(body).length > 60 * 1024) {
        event.preventDefault();
        return;
      }
      void fetch('/api/v1/library/note', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body,
        credentials: 'omit',
      }).catch(() => {});
    };
    window.addEventListener('beforeunload', leaving);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('beforeunload', leaving);
      document.removeEventListener('visibilitychange', hidden);
      closed.current = true;
      const running = created.dispose();
      if (running) {
        savesInFlight.set(path, running);
        void running.finally(() => {
          if (savesInFlight.get(path) === running) savesInFlight.delete(path);
        });
      }
      queue.current = null;
    };
  }, [client, copyOf, path]);

  const ai = useWritingAi({
    api,
    path,
    queue,
    editor,
    onStarted: onAiStart,
    onApplied: async () => {
      await onReload();
      onNotice('Applied the draft. Undo it from History if you change your mind.');
      onAiApplied();
    },
  });
  useEffect(() => {
    flushSave.current = async () => {
      await queue.current?.flush();
      return !queue.current?.pending();
    };
    return () => {
      flushSave.current = null;
    };
  }, [flushSave]);
  useEffect(() => {
    if (!isChapter) return;
    aiCommands.current = ai.run;
    return () => {
      aiCommands.current = null;
    };
  }, [ai.run, aiCommands, isChapter]);
  /** The rewrite box, open beside the passage it is about. */
  const [composer, setComposer] = useState<{ quote: string } | null>(null);
  /** The menu a right-click on selected text opens. */
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  /** Where the margin card sits, in pixels from the top of the editor. */
  const [top, setTop] = useState(0);
  const proposal = ai.proposal;
  const reviewing =
    proposal !== null &&
    isReview(proposal) &&
    proposal.status !== 'accepted' &&
    proposal.status !== 'discarded';
  const lastAction = ai.last.current?.action;
  const preparing =
    ai.running && !proposal && (lastAction === 'improve' || lastAction === 'rewrite');
  /** Review shows the suggested version side by side with the current text. */
  const margin = isChapter && (reviewing || preparing);
  const page = useRef<HTMLDivElement>(null);
  // Measured a frame later, once the editor and the page have finished laying out.
  const measure = useCallback(() => {
    requestAnimationFrame(() => {
      const view = editor.current;
      const range = view?.suggestion();
      if (view && range) setTop(Math.max(0, view.topOf(range.from)));
    });
  }, []);
  useEffect(() => {
    if (!margin || !page.current) return;
    const observer = new ResizeObserver(measure);
    observer.observe(page.current);
    return () => observer.disconnect();
  }, [margin, measure]);
  // The passage the margin card is about: the selection for a rewrite box or a run that has not
  // answered yet, then the range the result replaces. Set once per phase so edits can move it.
  const phase = composer ? 'compose' : reviewing ? `review:${proposal.id}` : preparing ? 'wait' : '';
  // biome-ignore lint/correctness/useExhaustiveDependencies: the mark is placed once per phase
  useEffect(() => {
    const view = editor.current;
    if (!view) return;
    if (phase === 'compose' || phase === 'wait') {
      const { from, to } = view.selection();
      // A run with nothing selected keeps the mark it had, if any.
      if (from < to) view.setSuggestion({ from, to });
    } else if (phase.startsWith('review:') && proposal) view.setSuggestion(proposal.range);
    else view.setSuggestion(null);
    measure();
  }, [phase]);
  useEffect(() => {
    onMargin(margin);
  }, [margin, onMargin]);
  useEffect(() => () => onMargin(false), [onMargin]);
  const openComposer = useCallback(() => {
    const view = editor.current;
    if (!view) return;
    const { from, to } = view.selection();
    setComposer({ quote: view.text().slice(from, to) });
  }, []);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && close();
    window.addEventListener('pointerdown', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);
  const busy = ai.running || ai.accepting;
  // Live preview is a per-browser choice; typography comes from the fic's Fic.md.
  const [livePreview, setLivePreview] = useState(() => {
    try {
      return window.localStorage.getItem('writing.livePreview') !== 'off';
    } catch {
      return true;
    }
  });
  const choosePreview = (on: boolean) => {
    setLivePreview(on);
    try {
      window.localStorage.setItem('writing.livePreview', on ? 'on' : 'off');
    } catch {}
  };
  const fic = ficOfPath(path);
  const ficNote = useQuery({
    ...noteQuery(api, `${fic}/Fic.md`),
    enabled: isChapter && fic !== null,
    staleTime: 60_000,
    refetchOnMount: true,
  });
  const typography =
    isChapter && ficNote.data?.frontmatter?.typography !== 'straight' ? 'smart' : 'straight';
  useEffect(() => {
    live.attach(path, editor);
    return () => live.detach(path);
  }, [path]);
  // A draft is under way or waiting for a decision: the text must stay as the draft expects.
  const pending =
    busy ||
    (proposal !== null && proposal.status !== 'accepted' && proposal.status !== 'discarded');
  useEffect(() => {
    live.setLocked(pending);
    return () => live.setLocked(false);
  }, [pending]);
  const panel = (
    <AiPanel ai={ai} config={aiConfig.data} onOpen={onOpen} placement={margin ? 'side' : 'all'} />
  );

  const preview = useCallback(
    async (target: string) => {
      const found = await client.fetchQuery({
        queryKey: ['library', 'resolve', target, path],
        queryFn: () => api.library.resolve(target, path),
        staleTime: 30_000,
      });
      if (!found.path) return null;
      const other = await client.fetchQuery({
        queryKey: ['library', 'preview', found.path],
        queryFn: () => api.library.note(found.path as string),
        staleTime: 30_000,
      });
      return other.content
        .replace(/^---\n[\s\S]*?\n---\n/, '')
        .trim()
        .slice(0, 400);
    },
    [api, client, path],
  );
  const openLink = useCallback(
    async (target: string) => {
      try {
        const found = await api.library.resolve(target, path);
        if (found.path) onOpen(found.path);
        else onNotice(`No note named "${target}" yet.`);
      } catch (cause) {
        onNotice(errorText(cause));
      }
    },
    [api, path, onOpen, onNotice],
  );
  async function keepMine() {
    try {
      const copy = await copyOf(queue.current?.text() ?? initial);
      void client.invalidateQueries({ queryKey: ['library'] });
      onOpen(copy);
      onNotice(`Saved your version as ${copy}.`);
    } catch (cause) {
      setMessage(errorText(cause));
    }
  }
  return (
    <>
      {state === 'conflict' && (
        <div role="alert" className="writing-conflict">
          <span>Changed on disk or removed. Your edits were not saved.</span>
          <Button variant="secondary" onClick={() => void onReload()}>
            Reload
          </Button>
          <Button variant="secondary" onClick={() => void keepMine()}>
            Keep mine (save as copy)
          </Button>
        </div>
      )}
      {state === 'error' && (
        <p role="alert" className="error">
          {message}
        </p>
      )}
      {isChapter && (
        <AiBar
          ai={ai}
          config={aiConfig.data}
          onSettings={onAiSettings}
          rewriting={composer !== null}
          onRewrite={() => (composer ? setComposer(null) : openComposer())}
        >
          {composer && (
            <RewriteComposer
              ai={ai}
              config={aiConfig.data}
              quote={composer.quote}
              onClose={() => setComposer(null)}
              beforeRun={() => {
                const range = editor.current?.suggestion();
                if (range) editor.current?.select(range.from, range.to);
              }}
            />
          )}
        </AiBar>
      )}
      {isChapter && (aiHost ? createPortal(panel, aiHost) : !margin && panel)}
      <div ref={page} className={`writing-page${margin ? ' with-margin' : ''}`}>
        {margin && <p className="writing-col-label">Current</p>}
        {margin && <p className="writing-col-label">Suggested</p>}
        <WritingEditor
          handle={editor}
          onGhostAccept={() => void ai.accept(ai.proposal?.output.trim() ?? '')}
          onGhostDiscard={ai.discard}
          onContinue={() => void ai.run({ action: 'continue' })}
          onSelectionMenu={isChapter ? (x, y) => setMenu({ x, y }) : undefined}
          onGeometry={margin ? measure : undefined}
          livePreview={livePreview}
          typography={typography}
          onSnapshot={(snap) => live.set({ path, ...snap })}
          toolbar={
            isChapter
              ? {
                  busy: pending,
                  onImprove: () => void ai.run({ action: 'improve' }),
                  onRewrite: openComposer,
                  onCheck: () => void ai.run({ action: 'check' }),
                }
              : undefined
          }
          initial={initial}
          notes={notes}
          onChange={(text) => queue.current?.edit(text)}
          onOpenLink={(target) => void openLink(target)}
          preview={preview}
        />
        {margin && (
          <aside className="writing-margin" aria-label="Suggestion">
            <div className="writing-card" style={{ ['--card-top' as string]: `${top}px` }}>
              {reviewing ? (
                <AiPanel ai={ai} config={aiConfig.data} onOpen={onOpen} placement="margin" />
              ) : (
                <div className="writing-ai-panel">
                  <p className="writing-card-head">
                    <strong>{lastAction === 'rewrite' ? 'Rewrite' : 'Improve'}</strong>
                  </p>
                  <p className="fine" aria-live="polite">
                    Preparing the suggestion…
                  </p>
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
      {isChapter && (
        <StatusLine
          path={path}
          preview={livePreview}
          onPreview={choosePreview}
          typography={typography}
        />
      )}
      {menu && (
        <div
          className="writing-menu writing-context"
          role="menu"
          aria-label="Selected text"
          style={{
            left: Math.min(menu.x, window.innerWidth - 200),
            top: Math.min(menu.y, window.innerHeight - 180),
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => setMenu(null)}
        >
          <button
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => void ai.run({ action: 'improve' })}
          >
            Improve
          </button>
          <button type="button" role="menuitem" disabled={busy} onClick={openComposer}>
            Rewrite…
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => void ai.run({ action: 'check' })}
          >
            Check canon
          </button>
          <hr />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const view = editor.current;
              if (!view) return;
              const { from, to } = view.selection();
              void navigator.clipboard?.writeText(view.text().slice(from, to));
            }}
          >
            Copy
          </button>
        </div>
      )}
    </>
  );
}

function Details({
  api,
  path,
  tree,
  save,
  onOpen,
  onRename,
  onDelete,
  onRestored,
  onNotice,
  onSummarize,
  onExport,
}: {
  api: Api;
  path: string;
  tree: LibraryTreeNode[];
  save: SaveState;
  onOpen: (path: string) => void;
  onRename: () => void;
  onDelete: () => void;
  onRestored: () => void;
  onNotice: (text: string) => void;
  onSummarize: () => void;
  onExport: (target: 'ao3' | 'ffn') => void;
}) {
  const client = useQueryClient();
  const note = useQuery(noteQuery(api, path));
  const isChapter = CHAPTER.test(path);
  const summaries = useQuery({
    queryKey: ['library', 'ai', 'summaries', path, note.data?.version],
    queryFn: () => api.library.ai.summaries(path),
    enabled: isChapter,
  });
  const summary = summaries.data?.find((item) => item.path === path);
  const history = useQuery({
    queryKey: ['library', 'history', path, note.data?.version],
    queryFn: () => api.library.history(path),
  });
  const fandom = /^([^/]+)\/Canon\//.exec(path)?.[1];
  const fics = fandom ? ficFolders(tree, fandom) : [];
  const [fic, setFic] = useState('');
  const act = useMutation({
    mutationFn: async (job: () => Promise<string | null>) => job(),
    onSuccess: (next) => {
      void client.invalidateQueries({ queryKey: ['library'] });
      if (next) onOpen(next);
    },
    onError: (cause) => onNotice(errorText(cause)),
  });
  const idle = save === 'saved';
  return (
    <>
      <section>
        <h2>Note</h2>
        <div className="writing-actions">
          <Button variant="secondary" disabled={!idle} onClick={onRename}>
            Rename
          </Button>
          <Button variant="danger" disabled={!idle} onClick={onDelete}>
            Delete
          </Button>
        </div>
        {note.data && Object.keys(note.data.frontmatter).length > 0 && (
          <dl className="writing-info">
            {Object.entries(note.data.frontmatter).map(([key, value]) => (
              <div key={key}>
                <dt>{key}</dt>
                <dd>{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>
      {isChapter && (
        <section>
          <h2>Scenes</h2>
          <SceneOutline path={path} />
        </section>
      )}
      {isChapter && (
        <section>
          <h2>Summary</h2>
          <p className="fine">
            {summary
              ? {
                  none: 'No summary yet.',
                  current: 'Up to date.',
                  stale: 'Out of date: the chapter changed after it was written.',
                }[summary.status]
              : 'Checking…'}
          </p>
          {summary?.summary && (
            <details>
              <summary className="fine">Show summary</summary>
              <p className="writing-summary">{summary.summary}</p>
            </details>
          )}
          <Button
            variant="secondary"
            disabled={!idle || !summary || summary.status === 'current'}
            onClick={onSummarize}
          >
            {summary?.status === 'stale' ? 'Summarize again' : 'Summarize'}
          </Button>
        </section>
      )}
      {(isChapter || path.endsWith('/Fic.md')) && ficOfPath(path) && (
        <section>
          <h2>Publish</h2>
          <p className="fine">
            {isChapter ? 'This chapter.' : 'The whole fic, chapters in order.'} Nothing is changed
            in your notes.
          </p>
          <div className="writing-actions">
            <Button
              variant="secondary"
              disabled={save === 'conflict'}
              onClick={() => onExport('ao3')}
            >
              Copy for AO3
            </Button>
            <Button
              variant="secondary"
              disabled={save === 'conflict'}
              onClick={() => onExport('ffn')}
            >
              Export for FFN
            </Button>
          </div>
        </section>
      )}
      {fandom && (
        <section>
          <h2>Diverge</h2>
          {fics.length === 0 ? (
            <p className="fine">Create a fic in {fandom} to diverge this note in it.</p>
          ) : (
            <>
              <label htmlFor="diverge-fic">Fic</label>
              <select id="diverge-fic" value={fic} onChange={(event) => setFic(event.target.value)}>
                <option value="">Choose a fic</option>
                {fics.map((folder) => (
                  <option key={folder} value={folder}>
                    {folder.split('/').pop()}
                  </option>
                ))}
              </select>
              <Button
                variant="secondary"
                disabled={!fic || act.isPending}
                onClick={() => act.mutate(async () => (await api.library.diverge(path, fic)).path)}
              >
                Diverge in this fic
              </Button>
            </>
          )}
        </section>
      )}
      <section>
        <h2>Backlinks</h2>
        {note.data?.backlinks.length ? (
          <ul className="writing-links">
            {note.data.backlinks.map((link) => (
              <li key={link.path}>
                <button type="button" onClick={() => onOpen(link.path)}>
                  {link.title}
                </button>
                <span className="fine">{link.path}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="fine">No notes link here.</p>
        )}
      </section>
      <section>
        <h2>Links</h2>
        {note.data?.outgoing.length ? (
          <ul className="writing-links">
            {note.data.outgoing.map((link) => (
              <li key={link.target}>
                {link.path ? (
                  <button type="button" onClick={() => onOpen(link.path as string)}>
                    {link.target}
                  </button>
                ) : (
                  <span className="writing-unresolved">{link.target}</span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="fine">No outgoing links.</p>
        )}
      </section>
      <section>
        <h2>History</h2>
        {history.data?.length ? (
          <ul className="writing-links writing-history">
            {history.data.map((entry) => (
              <li key={entry.id}>
                <span className="fine">{new Date(entry.at).toLocaleString()}</span>
                <button
                  type="button"
                  disabled={!idle || !note.data || act.isPending}
                  onClick={() =>
                    act.mutate(async () => {
                      await api.library.restore(path, entry.id, note.data?.version ?? '');
                      await note.refetch();
                      onRestored();
                      return null;
                    })
                  }
                >
                  Restore
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="fine">Earlier versions appear here after you save.</p>
        )}
      </section>
    </>
  );
}

function Palette({
  open,
  notes,
  views,
  ai,
  onClose,
  onOpen,
}: {
  open: boolean;
  notes: NoteRef[];
  views: {
    outline: (() => void) | null;
    graph: () => void;
    importWiki: () => void;
    aiSettings: () => void;
  };
  /** The open chapter's AI commands, when a chapter is open. */
  ai: {
    run: MutableRefObject<((run: AiRun) => void) | null>;
    config: WritingConfig | undefined;
    summarizing: boolean;
    stopSummarizing: () => void;
    summarizeStale: (backend?: WritingChoice) => void;
  } | null;
  onClose: () => void;
  onOpen: (path: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [instruction, setInstruction] = useState('');
  const [override, setOverride] = useState<WritingChoice | null>(null);
  useEffect(() => {
    if (open) {
      setQuery('');
      setInstruction('');
    }
  }, [open]);
  const start = (run: AiRun) => {
    onClose();
    ai?.run.current?.({ ...run, ...(override ? { backend: override } : {}) });
  };
  const matches = matchNotes(notes, query, 12);
  return (
    <Modal title="Open note" id="writing-palette" className="writing-dialog" open={open} pending={false} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const first = matches[0];
          if (first) onOpen(first.path);
        }}
      >
        <label htmlFor="palette-query">Note title</label>
        <input
          id="palette-query"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          autoComplete="off"
        />
        <ul className="writing-hits">
          {matches.map((note) => (
            <li key={note.path}>
              <button type="button" className="writing-hit" onClick={() => onOpen(note.path)}>
                <strong>{note.title}</strong>
                <span className="fine">{note.path}</span>
              </button>
            </li>
          ))}
        </ul>
      </form>
      <fieldset className="writing-ai-palette">
        <legend>Views</legend>
        <div className="writing-actions">
          {views.outline && (
            <Button
              variant="secondary"
              onClick={() => {
                onClose();
                views.outline?.();
              }}
            >
              Open outline
            </Button>
          )}
          <Button
            variant="secondary"
            onClick={() => {
              onClose();
              views.graph();
            }}
          >
            Open graph
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              onClose();
              views.importWiki();
            }}
          >
            Import from wiki…
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              onClose();
              views.aiSettings();
            }}
          >
            AI settings…
          </Button>
        </div>
      </fieldset>
      {ai && (
        <fieldset className="writing-ai-palette">
          <legend>AI on this scene</legend>
          <div className="writing-actions">
            <Button variant="secondary" onClick={() => start({ action: 'draft', mode: 'beats' })}>
              Draft beats
            </Button>
            <Button variant="secondary" onClick={() => start({ action: 'draft', mode: 'prose' })}>
              Draft prose
            </Button>
            <Button variant="secondary" onClick={() => start({ action: 'continue' })}>
              Continue
            </Button>
            <Button variant="secondary" onClick={() => start({ action: 'improve' })}>
              Improve
            </Button>
          </div>
          <div className="writing-actions">
            <Button variant="secondary" onClick={() => start({ action: 'check' })}>
              Check canon (scene)
            </Button>
            <Button
              variant="secondary"
              onClick={() => start({ action: 'check', scope: 'chapter' })}
            >
              Check canon (chapter)
            </Button>
            <Button variant="secondary" onClick={() => start({ action: 'extract' })}>
              Update bible (scene)
            </Button>
            <Button
              variant="secondary"
              onClick={() => start({ action: 'extract', scope: 'chapter' })}
            >
              Update bible (chapter)
            </Button>
          </div>
          <div className="writing-actions">
            <Button
              variant="secondary"
              onClick={() => start({ action: 'summarize', scope: 'chapter' })}
            >
              Summarize chapter
            </Button>
            <Button
              variant="secondary"
              disabled={ai.summarizing}
              title="Includes chapters that have no summary yet"
              onClick={() => {
                onClose();
                ai.summarizeStale(override ?? undefined);
              }}
            >
              Summarize stale chapters
            </Button>
            {ai.summarizing && (
              <Button
                variant="secondary"
                onClick={() => {
                  ai.stopSummarizing();
                  onClose();
                }}
              >
                Stop summarizing
              </Button>
            )}
          </div>
          <label htmlFor="palette-rewrite">Rewrite the selection as…</label>
          <input
            id="palette-rewrite"
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            maxLength={2000}
          />
          <Button
            variant="secondary"
            disabled={!instruction.trim()}
            onClick={() => start({ action: 'rewrite', instruction: instruction.trim() })}
          >
            Rewrite
          </Button>
          <RunBackendPicker config={ai.config} value={override} onChange={setOverride} />
        </fieldset>
      )}
    </Modal>
  );
}

const CANON_FOLDERS = ['Characters', 'Places', 'Factions', 'Items', 'Lore', 'Timeline'] as const;

function CreateDialog({
  api,
  open,
  tree,
  onClose,
  onCreated,
}: {
  api: Api;
  open: boolean;
  tree: LibraryTreeNode[];
  onClose: () => void;
  onCreated: (path: string) => void;
}) {
  const [kind, setKind] = useState<'fic' | 'canon-note' | 'chapter'>('fic');
  const [fandom, setFandom] = useState('');
  const [title, setTitle] = useState('');
  const [type, setType] = useState<(typeof CANON_FOLDERS)[number]>('Characters');
  const [template, setTemplate] = useState<'major' | 'minor'>('major');
  const [fic, setFic] = useState('');
  const fandoms = tree.filter((node) => node.kind === 'dir').map((node) => node.name);
  const fics = ficFolders(tree, fandom.trim()).map((folder) => folder.split('/').pop() ?? '');
  const create = useMutation({
    mutationFn: () =>
      api.library.create({
        kind,
        fandom: fandom.trim(),
        ...(kind === 'chapter'
          ? { ficTitle: fic, ...(title.trim() ? { title: title.trim() } : {}) }
          : { title: title.trim() }),
        ...(kind === 'canon-note' ? { type, ...(type === 'Characters' ? { template } : {}) } : {}),
      }),
    onSuccess: (result) => onCreated(result.path),
  });
  return (
    <Modal title="New" id="writing-create" className="writing-dialog" open={open} pending={create.isPending} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
      >
        <fieldset disabled={create.isPending}>
          <label htmlFor="create-kind">What</label>
          <select
            id="create-kind"
            value={kind}
            onChange={(event) => setKind(event.target.value as typeof kind)}
          >
            <option value="fic">Fic</option>
            <option value="canon-note">Canon note</option>
            <option value="chapter">Chapter</option>
          </select>
          <label htmlFor="create-fandom">
            {kind === 'fic' ? 'Fandom (or Crossovers)' : 'Fandom'}
          </label>
          <input
            id="create-fandom"
            value={fandom}
            list="create-fandoms"
            onChange={(event) => setFandom(event.target.value)}
            required
          />
          <datalist id="create-fandoms">
            {fandoms.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          {kind === 'canon-note' && (
            <>
              <label htmlFor="create-type">Type</label>
              <select
                id="create-type"
                value={type}
                onChange={(event) => setType(event.target.value as typeof type)}
              >
                {CANON_FOLDERS.map((folder) => (
                  <option key={folder}>{folder}</option>
                ))}
              </select>
              {type === 'Characters' && (
                <>
                  <label htmlFor="create-template">Template</label>
                  <select
                    id="create-template"
                    value={template}
                    onChange={(event) => setTemplate(event.target.value as typeof template)}
                  >
                    <option value="major">Major (full profile)</option>
                    <option value="minor">Minor (short)</option>
                  </select>
                </>
              )}
            </>
          )}
          {kind === 'chapter' && (
            <>
              <label htmlFor="create-fic">Fic</label>
              <select
                id="create-fic"
                value={fic}
                onChange={(event) => setFic(event.target.value)}
                required
              >
                <option value="">Choose a fic</option>
                {fics.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </>
          )}
          <label htmlFor="create-title">
            {kind === 'chapter' ? 'Chapter title (optional)' : 'Title'}
          </label>
          <input
            id="create-title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            required={kind !== 'chapter'}
            maxLength={200}
          />
          <Button type="submit">{create.isPending ? 'Creating…' : 'Create'}</Button>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        </fieldset>
        {create.isError && (
          <p role="alert" className="error">
            {errorText(create.error)}
          </p>
        )}
      </form>
    </Modal>
  );
}

function RenameDialog({
  api,
  open,
  path,
  onClose,
  onRenamed,
}: {
  api: Api;
  open: boolean;
  path: string;
  onClose: () => void;
  onRenamed: (path: string, updated: string[]) => void;
}) {
  const [to, setTo] = useState(path);
  useEffect(() => {
    if (open) setTo(path);
  }, [open, path]);
  const rename = useMutation({
    mutationFn: () => api.library.rename(path, to.trim()),
    onSuccess: (result) => onRenamed(result.path, result.updated),
  });
  return (
    <Modal
      title="Rename"
      id="writing-rename" className="writing-dialog"
      open={open}
      pending={rename.isPending}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          rename.mutate();
        }}
      >
        <fieldset disabled={rename.isPending}>
          <label htmlFor="rename-to">Path in the Library</label>
          <input
            id="rename-to"
            value={to}
            onChange={(event) => setTo(event.target.value)}
            required
          />
          <p className="fine">Links to this note in other notes are updated.</p>
          <Button type="submit" disabled={!to.trim() || to.trim() === path}>
            {rename.isPending ? 'Renaming…' : 'Rename'}
          </Button>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        </fieldset>
        {rename.isError && (
          <p role="alert" className="error">
            {errorText(rename.error)}
          </p>
        )}
      </form>
    </Modal>
  );
}

function DeleteDialog({
  api,
  open,
  path,
  onClose,
  onDeleted,
}: {
  api: Api;
  open: boolean;
  path: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => api.library.remove(path),
    onSuccess: () => {
      client.removeQueries({ queryKey: ['library', 'note', path] });
      onDeleted();
    },
  });
  return (
    <Modal
      title="Delete note"
      id="writing-delete" className="writing-dialog"
      open={open}
      pending={remove.isPending}
      onClose={() => {
        remove.reset();
        onClose();
      }}
    >
      <p>
        Delete <strong>{path}</strong>? Links to it in other notes stop resolving.
      </p>
      <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
        {remove.isPending ? 'Deleting…' : 'Delete'}
      </Button>
      <Button
        type="button"
        variant="secondary"
        disabled={remove.isPending}
        onClick={() => {
          remove.reset();
          onClose();
        }}
      >
        Cancel
      </Button>
      {remove.isError && (
        <p role="alert" className="error">
          {errorText(remove.error)}
        </p>
      )}
    </Modal>
  );
}
