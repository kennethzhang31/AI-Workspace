import type {
  LibraryExportResult,
  LibraryGraph,
  LibraryTreeNode,
  WritingProposal,
} from '@ai-workspace/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type createApi } from './api';
import { Button } from './button';
import { Modal } from './modal';
import {
  createLayout,
  isSettled,
  type Layout,
  NODE_TYPES,
  neighbours,
  settle,
  step,
  stepsPerFrame,
  zoomAt,
} from './writing-graph';
import { copyHtml, downloadName, threadGrid } from './writing-publish';

type Api = ReturnType<typeof createApi>;
const errorText = (error: unknown) => (error instanceof Error ? error.message : 'Request failed');

// --- outline -----------------------------------------------------------------------------------
const SUMMARY_LABEL = {
  none: 'No summary',
  current: 'Summary current',
  stale: 'Summary out of date',
};

export function OutlineView({
  api,
  fic,
  onOpen,
}: {
  api: Api;
  fic: string;
  onOpen: (path: string, heading?: string) => void;
}) {
  const outline = useQuery({
    queryKey: ['library', 'outline', fic],
    queryFn: () => api.library.outline(fic),
  });
  if (outline.isPending) return <p className="muted">Loading…</p>;
  if (outline.isError)
    return (
      <p role="alert" className="error">
        {errorText(outline.error)}
      </p>
    );
  const grid = threadGrid(outline.data);
  return (
    <div className="writing-outline">
      <h2>
        {fic.split('/').pop()}{' '}
        <span className="fine">{outline.data.words.toLocaleString()} words</span>
      </h2>
      {outline.data.chapters.map((chapter) => (
        <section key={chapter.path} className="writing-outline-chapter">
          <h3>
            <button
              type="button"
              className="writing-link-button"
              onClick={() => onOpen(chapter.path)}
            >
              {chapter.title}
            </button>
            <span className="fine">
              {chapter.words.toLocaleString()} words · {SUMMARY_LABEL[chapter.summary]}
            </span>
          </h3>
          <ul className="writing-scenes">
            {chapter.scenes.map((scene, index) => (
              <li key={`${scene.heading ?? ''}:${index}`}>
                <button
                  type="button"
                  className="writing-scene"
                  onClick={() => onOpen(chapter.path, scene.heading ?? undefined)}
                >
                  <strong>{scene.heading ?? 'Opening text'}</strong>
                  {scene.card.gist && <span>{scene.card.gist}</span>}
                  <span className="fine">
                    {[
                      scene.card.pov && `POV ${scene.card.pov.replace(/\[\[|\]\]/g, '')}`,
                      scene.card.place.replace(/\[\[|\]\]/g, ''),
                      scene.card.characters.length > 0 && scene.card.characters.join(', '),
                      scene.card.threads.length > 0 && `Threads: ${scene.card.threads.join(', ')}`,
                      `${scene.words.toLocaleString()} words`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <h3>Threads</h3>
      {grid.rows.length === 0 ? (
        <p className="fine">No scene lists a thread yet. Add a threads line to a scene card.</p>
      ) : (
        <div className="writing-grid-wrap">
          <table className="writing-grid">
            <thead>
              <tr>
                <th scope="col">Thread</th>
                {grid.columns.map((column) => (
                  <th key={column.path} scope="col" title={column.title}>
                    {column.title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {grid.rows.map((row) => (
                <tr key={row.name}>
                  <th scope="row">
                    {row.path ? (
                      <button
                        type="button"
                        className="writing-link-button"
                        onClick={() => onOpen(row.path as string)}
                      >
                        {row.name}
                      </button>
                    ) : (
                      row.name
                    )}
                    {row.status && <span className="fine"> {row.status}</span>}
                  </th>
                  {row.cells.map((on, i) => (
                    <td key={grid.columns[i]?.path} aria-label={on ? 'In this chapter' : undefined}>
                      {on ? '●' : ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// --- graph -------------------------------------------------------------------------------------
const TYPE_COLOR: Record<string, string> = {
  character: 'var(--accent)',
  place: 'var(--codex)',
  faction: 'var(--claude)',
  item: 'var(--warning)',
  lore: 'var(--opencode)',
  event: 'var(--pixel-7)',
  thread: 'var(--pixel-2)',
  chapter: 'var(--muted)',
  fic: 'var(--foreground)',
  note: 'var(--subtle)',
};
const colorOf = (type: string) => TYPE_COLOR[type] ?? 'var(--subtle)';
const reducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export function GraphView({
  api,
  tree,
  fic,
  onOpen,
}: {
  api: Api;
  tree: LibraryTreeNode[];
  /** The fic of the open note, offered as a scope. */
  fic: string | null;
  onOpen: (path: string) => void;
}) {
  const [scope, setScope] = useState('');
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [orphans, setOrphans] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [, frame] = useState(0);
  const svg = useRef<SVGSVGElement | null>(null);
  const layout = useRef<Layout | null>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const result = useQuery({
    queryKey: ['library', 'graph', scope],
    queryFn: () => api.library.graph(scope),
  });
  const scopes = tree.filter((node) => node.kind === 'dir').map((node) => node.path);
  const data: LibraryGraph | undefined = result.data;
  const types = useMemo(
    () => NODE_TYPES.filter((type) => data?.nodes.some((node) => node.type === type)),
    [data],
  );
  const visible = useMemo(() => {
    if (!data) return { nodes: [], edges: [] };
    let nodes = data.nodes.filter((node) => !hidden.has(node.type));
    const shown = new Set(nodes.map((node) => node.path));
    const edges = data.edges.filter((edge) => shown.has(edge.from) && shown.has(edge.to));
    if (orphans) {
      const linked = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
      nodes = nodes.filter((node) => linked.has(node.path));
    }
    return { nodes, edges };
  }, [data, hidden, orphans]);

  // A refetch with the same notes and links keeps the layout as it is.
  const key = useMemo(
    () =>
      `${visible.nodes.map((node) => node.path).join('\n')}\u0000${visible.edges.map((edge) => `${edge.from}>${edge.to}`).join('\n')}`,
    [visible],
  );
  const latest = useRef(visible);
  latest.current = visible;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the contents of `visible`
  useEffect(() => {
    const next = createLayout(
      latest.current.nodes.map((node) => node.path),
      latest.current.edges,
    );
    layout.current = next;
    if (reducedMotion()) {
      settle(next);
      frame((n) => n + 1);
      return;
    }
    let handle = 0;
    const tick = () => {
      let energy = Infinity;
      for (let i = 0; i < stepsPerFrame(next.nodes.length) && !isSettled(next, energy); i++)
        energy = step(next);
      frame((n) => n + 1);
      if (!isSettled(next, energy)) handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [key]);

  // Wheel zoom needs a non-passive listener to stop the page from scrolling.
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
      const matrix = el.getScreenCTM();
      const at = matrix
        ? new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse())
        : { x: 0, y: 0 };
      setView((old) => zoomAt(old, at, factor));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const positions = new Map(layout.current?.nodes.map((node) => [node.id, node]) ?? []);
  const near = hover ? neighbours(visible.edges, hover) : null;
  const dim = (path: string) => hover !== null && path !== hover && !near?.has(path);
  return (
    <div className="writing-graph">
      <div className="writing-graph-bar">
        <label htmlFor="graph-scope">Scope</label>
        <select id="graph-scope" value={scope} onChange={(event) => setScope(event.target.value)}>
          <option value="">Everything</option>
          {scopes.map((path) => (
            <option key={path} value={path}>
              {path}
            </option>
          ))}
          {fic && !scopes.includes(fic) && <option value={fic}>{fic}</option>}
        </select>
        {fic && (
          <Button variant="secondary" onClick={() => setScope(fic)}>
            This fic
          </Button>
        )}
        <label className="writing-check">
          <input
            type="checkbox"
            checked={orphans}
            onChange={(event) => setOrphans(event.target.checked)}
          />
          Hide notes with no links
        </label>
        {types.map((type) => (
          <label key={type} className="writing-check">
            <input
              type="checkbox"
              checked={!hidden.has(type)}
              onChange={() =>
                setHidden((old) => {
                  const next = new Set(old);
                  if (!next.delete(type)) next.add(type);
                  return next;
                })
              }
            />
            <span
              className="writing-swatch"
              style={{ background: colorOf(type) }}
              aria-hidden="true"
            />
            {type}
          </label>
        ))}
      </div>
      {result.isError && (
        <p role="alert" className="error">
          {errorText(result.error)}
        </p>
      )}
      {data?.truncated && (
        <p className="fine">
          Showing the most linked notes only. Choose a smaller scope to see more.
        </p>
      )}
      {data && visible.nodes.length === 0 && <p className="fine">Nothing to show.</p>}
      <svg
        ref={svg}
        className="writing-graph-svg"
        viewBox="-400 -300 800 600"
        role="img"
        aria-label={`Graph of ${visible.nodes.length} notes`}
        onPointerDown={(event) => {
          if (event.target !== event.currentTarget) return;
          drag.current = { x: event.clientX, y: event.clientY };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const last = drag.current;
          if (!last) return;
          const scale = 1 / (event.currentTarget.getScreenCTM()?.a || 1);
          const dx = (event.clientX - last.x) * scale;
          const dy = (event.clientY - last.y) * scale;
          drag.current = { x: event.clientX, y: event.clientY };
          setView((old) => ({ ...old, x: old.x + dx, y: old.y + dy }));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
      >
        <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          {visible.edges.map((edge) => {
            const a = positions.get(edge.from);
            const b = positions.get(edge.to);
            if (!a || !b) return null;
            return (
              <line
                key={`${edge.from}>${edge.to}`}
                x1={a.x}
                y1={a.y}
                x2={b.x}
                y2={b.y}
                className={`writing-edge${edge.kind === 'override' ? ' writing-edge-override' : ''}`}
                opacity={hover && edge.from !== hover && edge.to !== hover ? 0.1 : 0.6}
              />
            );
          })}
          {visible.nodes.map((node) => {
            const at = positions.get(node.path);
            if (!at) return null;
            return (
              // biome-ignore lint/a11y/useSemanticElements: an SVG group cannot be a <button>
              <g
                key={node.path}
                transform={`translate(${at.x} ${at.y})`}
                className="writing-node-dot"
                role="button"
                tabIndex={0}
                aria-label={`${node.title}, ${node.type}`}
                opacity={dim(node.path) ? 0.25 : 1}
                onPointerEnter={() => setHover(node.path)}
                onPointerLeave={() => setHover(null)}
                onFocus={() => setHover(node.path)}
                onBlur={() => setHover(null)}
                onClick={() => onOpen(node.path)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onOpen(node.path);
                  }
                }}
              >
                <title>{node.path}</title>
                <circle r={hover === node.path ? 8 : 6} fill={colorOf(node.type)} />
                {(view.k >= 0.9 || hover === node.path || near?.has(node.path)) && (
                  <text x={10} y={4} className="writing-node-label">
                    {node.title}
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>
      <p className="fine">
        Drag to pan, scroll to zoom. Dashed lines join a fic note to the canon note it overrides.
      </p>
    </div>
  );
}

// --- export ------------------------------------------------------------------------------------
function CopyField({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState<boolean | null>(null);
  return (
    <div className="writing-field">
      <div>
        <strong>{label}</strong>
        <p className="writing-field-value">{value}</p>
      </div>
      <Button
        variant="secondary"
        onClick={() => {
          const write = navigator.clipboard?.writeText(value);
          if (!write) return setDone(false);
          write.then(
            () => setDone(true),
            () => setDone(false),
          );
        }}
      >
        {done === null ? 'Copy' : done ? 'Copied' : 'Could not copy'}
      </Button>
    </div>
  );
}

export function ExportDialog({
  api,
  path,
  target,
  onClose,
}: {
  api: Api;
  path: string;
  target: 'ao3' | 'ffn' | null;
  onClose: () => void;
}) {
  const [breaks, setBreaks] = useState<'rule' | 'stars' | 'headings'>('rule');
  const [format, setFormat] = useState<'html' | 'txt'>('html');
  const [message, setMessage] = useState('');
  const open = target !== null;
  const result = useQuery({
    queryKey: ['library', 'export', path, target, breaks, format],
    queryFn: () =>
      api.library.exportStory({
        path,
        target: target as 'ao3' | 'ffn',
        sceneBreaks: breaks,
        ...(target === 'ffn' ? { format } : {}),
      }),
    enabled: open,
    gcTime: 0,
  });
  useEffect(() => {
    if (open) setMessage('');
  }, [open]);
  const data: LibraryExportResult | undefined = result.data;
  const download = (item: LibraryExportResult) => {
    const url = URL.createObjectURL(
      new Blob([item.body], { type: item.format === 'txt' ? 'text/plain' : 'text/html' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = downloadName(item);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <Modal
      title={target === 'ao3' ? 'Copy for AO3' : 'Export for FFN'}
      id="writing-export" className="writing-dialog"
      open={open}
      pending={false}
      onClose={onClose}
    >
      <label htmlFor="export-breaks">Scene breaks</label>
      <select
        id="export-breaks"
        value={breaks}
        onChange={(event) => setBreaks(event.target.value as typeof breaks)}
      >
        <option value="rule">Horizontal rule</option>
        <option value="stars">Centered * * *</option>
        <option value="headings">Scene headings</option>
      </select>
      {target === 'ffn' && (
        <>
          <label htmlFor="export-format">Format</label>
          <select
            id="export-format"
            value={format}
            onChange={(event) => setFormat(event.target.value as typeof format)}
          >
            <option value="html">HTML document</option>
            <option value="txt">Plain text</option>
          </select>
        </>
      )}
      {result.isPending && open && <p className="muted">Preparing…</p>}
      {result.isError && (
        <p role="alert" className="error">
          {errorText(result.error)}
        </p>
      )}
      {data && (
        <>
          {data.warnings.length > 0 && (
            <ul className="writing-warnings" aria-label="Warnings">
              {data.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          )}
          <p className="fine">
            {data.words.toLocaleString()} words in {data.chapters}{' '}
            {data.chapters === 1 ? 'chapter' : 'chapters'}.
          </p>
          <div className="writing-actions">
            {target === 'ao3' ? (
              <Button
                onClick={() =>
                  void copyHtml(data.body).then(
                    () => setMessage('Copied. Paste it into the chapter text box.'),
                    (cause) => setMessage(errorText(cause)),
                  )
                }
              >
                Copy chapter text
              </Button>
            ) : (
              <Button onClick={() => download(data)}>Download</Button>
            )}
          </div>
          {message && <output className="fine">{message}</output>}
          <h3>Fields</h3>
          {data.metadata.map((field) => (
            <CopyField key={field.key} label={field.label} value={field.value} />
          ))}
        </>
      )}
      <div className="writing-actions">
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
    </Modal>
  );
}

// --- wiki import -------------------------------------------------------------------------------
const NEW_FANDOM = '\u0001new';
const CANON_FOLDERS = ['Characters', 'Places', 'Factions', 'Items', 'Lore', 'Timeline'] as const;

export function ImportDialog({
  api,
  open,
  tree,
  defaultFandom,
  onClose,
  onCreated,
}: {
  api: Api;
  open: boolean;
  tree: LibraryTreeNode[];
  defaultFandom: string;
  onClose: () => void;
  onCreated: (path: string) => void;
}) {
  const [url, setUrl] = useState('');
  const [fandom, setFandom] = useState(defaultFandom);
  const [adding, setAdding] = useState(false);
  const [type, setType] = useState<(typeof CANON_FOLDERS)[number]>('Characters');
  const [proposal, setProposal] = useState<WritingProposal | null>(null);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const abort = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!open) return;
    setProposal(null);
    setError('');
    setFandom(defaultFandom);
    setAdding(false);
  }, [open, defaultFandom]);
  useEffect(() => () => abort.current?.abort(), []);
  const fandoms = tree
    .filter((node) => node.kind === 'dir' && node.name !== 'Crossovers')
    .map((node) => node.name);
  const start = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setRunning(true);
    setError('');
    try {
      await api.library.ai.run(
        { action: 'import', url: url.trim(), fandom: fandom.trim(), type },
        controller.signal,
        (event) => {
          if (event.event === 'proposal.completed') {
            const report = event.proposal.report;
            if (report && 'note' in report) {
              setProposal(event.proposal);
              setTitle(report.note.path.split('/').pop()?.replace(/\.md$/, '') ?? '');
              setContent(report.note.content);
            }
          } else if (event.event === 'proposal.failed')
            setError(
              event.proposal.error === 'bad_output'
                ? 'The model did not answer in the expected format.'
                : (event.proposal.error ?? 'Import failed'),
            );
        },
      );
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorText(cause));
    } finally {
      abort.current = null;
      setRunning(false);
    }
  };
  const accept = useMutation({
    mutationFn: () => api.library.ai.acceptNote((proposal as WritingProposal).id, title, content),
    onSuccess: (result) => onCreated(result.path),
  });
  const taken = accept.error instanceof ApiError && accept.error.status === 409;
  const close = () => {
    abort.current?.abort();
    if (proposal) void api.library.ai.discard(proposal.id).catch(() => {});
    onClose();
  };
  return (
    <Modal
      title="Import from wiki"
      id="writing-import" className="writing-dialog"
      open={open}
      pending={running || accept.isPending}
      onClose={close}
    >
      {proposal ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            accept.mutate();
          }}
        >
          <p className="fine">
            Review the note before it is created. It comes from {url}, and is saved under {fandom}
            /Canon/{type}.
          </p>
          <label htmlFor="import-title">Title</label>
          <input
            id="import-title"
            value={title}
            maxLength={200}
            required
            onChange={(event) => setTitle(event.target.value)}
          />
          <label htmlFor="import-content">Note</label>
          <textarea
            id="import-content"
            className="writing-import-text"
            rows={14}
            value={content}
            onChange={(event) => setContent(event.target.value)}
          />
          {accept.isError && (
            <p role="alert" className="error">
              {taken
                ? 'A note with that title already exists. Change the title.'
                : errorText(accept.error)}
            </p>
          )}
          <div className="writing-actions">
            <Button type="submit" disabled={accept.isPending || !title.trim()}>
              {accept.isPending ? 'Creating…' : 'Create note'}
            </Button>
            <Button type="button" variant="secondary" onClick={close}>
              Discard
            </Button>
          </div>
        </form>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void start();
          }}
        >
          <fieldset disabled={running}>
            <label htmlFor="import-url">Page address</label>
            <input
              id="import-url"
              type="url"
              value={url}
              required
              placeholder="https://"
              onChange={(event) => setUrl(event.target.value)}
            />
            <label htmlFor="import-fandom">Fandom</label>
            <select
              id="import-fandom"
              value={adding ? NEW_FANDOM : fandoms.includes(fandom) ? fandom : ''}
              required
              onChange={(event) => {
                const chosen = event.target.value;
                setAdding(chosen === NEW_FANDOM);
                setFandom(chosen === NEW_FANDOM ? '' : chosen);
              }}
            >
              <option value="">Choose a fandom</option>
              {fandoms.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
              <option value={NEW_FANDOM}>New fandom…</option>
            </select>
            {adding && (
              <>
                <label htmlFor="import-new-fandom">New fandom name</label>
                <input
                  id="import-new-fandom"
                  value={fandom}
                  required
                  maxLength={200}
                  onChange={(event) => setFandom(event.target.value)}
                />
              </>
            )}
            <label htmlFor="import-type">Kind of note</label>
            <select
              id="import-type"
              value={type}
              onChange={(event) => setType(event.target.value as typeof type)}
            >
              {CANON_FOLDERS.map((folder) => (
                <option key={folder}>{folder}</option>
              ))}
            </select>
            <p className="fine">
              The page is read once and summarized into a new canon note. The text of the page is
              treated as data, never as instructions.
            </p>
          </fieldset>
          <div className="writing-actions">
            <Button type="submit" disabled={running}>
              {running ? 'Reading…' : 'Read page'}
            </Button>
            <Button type="button" variant="secondary" onClick={close}>
              {running ? 'Stop' : 'Cancel'}
            </Button>
          </div>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}
