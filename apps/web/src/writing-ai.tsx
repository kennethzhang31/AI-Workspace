import type {
  AgentRuntime,
  CheckIssue,
  WritingAcceptOpsResult,
  WritingAction,
  WritingBackend,
  WritingChoice,
  WritingConfig,
  WritingGroup,
  WritingProposal,
  WritingRunAction,
  WritingSettings,
} from '@ai-workspace/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type createApi } from './api';
import { Button } from './button';
import { Modal } from './modal';
import { describeOp, fixInstruction, locateQuote, pendingOps } from './writing-continuity';
import { changedRows, type DiffRow, diffParagraphs, diffWords, mergeChoices } from './writing-diff';
import type { WritingEditorHandle } from './writing-editor';
import type { createSaveQueue } from './writing-save';

type Api = ReturnType<typeof createApi>;
type Queue = ReturnType<typeof createSaveQueue>;

const errorText = (error: unknown) => (error instanceof Error ? error.message : 'Request failed');
export const BACKEND_LABEL: Record<WritingBackend, string> = {
  chat: 'Chat',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
};
const GROUP_LABEL: Record<WritingGroup, string> = {
  draft: 'Draft and Continue',
  improve: 'Improve and Rewrite',
  check: 'Canon check',
  extract: 'Extract and summarize',
};
const GROUPS = ['draft', 'improve', 'check', 'extract'] as const;
const choiceText = (choice: WritingChoice) =>
  `${BACKEND_LABEL[choice.backend]} · ${choice.model ?? (choice.backend === 'chat' ? 'default model' : 'runtime default')}`;
const ACTION_LABEL: Record<WritingAction, string> = {
  draft: 'Draft',
  continue: 'Continue',
  improve: 'Improve',
  rewrite: 'Rewrite',
  check: 'Canon check',
  extract: 'Update bible',
  summarize: 'Summarize',
  import: 'Import from wiki',
};
/** Results the person applies as text; the others have their own panels or are stored at once. */
const TEXT_ACTIONS: WritingAction[] = ['draft', 'continue', 'improve', 'rewrite'];
const BUSY_LABEL: Partial<Record<WritingAction, string>> = {
  check: 'Checking…',
  extract: 'Reading…',
  summarize: 'Summarizing…',
};
const FAILURE: Record<string, string> = {
  bad_output: 'The model did not answer in the expected format.',
};

export type AiRun = {
  action: WritingRunAction;
  mode?: 'beats' | 'prose';
  instruction?: string;
  gist?: string;
  /** Check and Update bible: the scene at the cursor (default) or the whole chapter. */
  scope?: 'scene' | 'chapter';
  /** For this run only; otherwise the saved setting for the action applies. */
  backend?: WritingChoice;
};

/** Discards a proposal; one that is still winding down (409) is tried again shortly. */
async function discardSoon(api: Api, id: string) {
  try {
    await api.library.ai.discard(id);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
    await api.library.ai.discard(id).catch(() => {});
  }
}

export const useAiConfig = (api: Api) =>
  useQuery({ queryKey: ['library', 'ai', 'config'], queryFn: () => api.library.ai.config() });

/** One AI run at a time for the open note, from flushing the save to applying the result. */
export function useWritingAi({
  api,
  path,
  queue,
  editor,
  onApplied,
  onStarted,
}: {
  api: Api;
  path: string;
  queue: RefObject<Queue | null>;
  editor: RefObject<WritingEditorHandle | null>;
  /** The note changed on the engine; reload it into the editor. */
  onApplied: () => Promise<void>;
  onStarted: () => void;
}) {
  const [proposal, setProposal] = useState<WritingProposal | null>(null);
  const [running, setRunning] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState('');
  /** The last finished canon check and bible update, kept while other runs come and go. */
  const [checked, setChecked] = useState<WritingProposal | null>(null);
  const [bible, setBible] = useState<WritingProposal | null>(null);
  const [bibleResult, setBibleResult] = useState<WritingAcceptOpsResult | null>(null);
  const [info, setInfo] = useState('');
  const client = useQueryClient();
  const abort = useRef<AbortController | null>(null);
  const last = useRef<AiRun | null>(null);
  /** A draft the person dropped while it was still running; its events are ignored. */
  const dismissed = useRef<string | null>(null);
  const latest = useRef({ onApplied, onStarted });
  latest.current = { onApplied, onStarted };

  useEffect(() => () => abort.current?.abort(), []);
  // Continue shows its text in the editor, dimmed, at the cursor.
  useEffect(() => {
    const ghost =
      proposal?.action === 'continue' &&
      (proposal.status === 'streaming' ||
        proposal.status === 'ready' ||
        proposal.status === 'interrupted') &&
      proposal.output
        ? proposal
        : null;
    // The ghost shows what an accept would insert, spacing included.
    const lead =
      ghost?.lead === ' ' && /^[,.;:!?)\]'"”’—–-]/.test(ghost.output) ? '' : (ghost?.lead ?? '');
    editor.current?.setGhost(ghost ? lead + ghost.output + ghost.trail : null, ghost?.range.from);
  }, [proposal, editor]);

  const run = useCallback(
    async (options: AiRun) => {
      const saved = queue.current;
      const view = editor.current;
      if (abort.current || !saved || !view) return;
      last.current = options;
      setError('');
      setInfo('');
      setProposal(null);
      if (options.action === 'check') setChecked(null);
      if (options.action === 'extract') {
        setBible(null);
        setBibleResult(null);
      }
      latest.current.onStarted();
      const controller = new AbortController();
      abort.current = controller;
      setRunning(true);
      try {
        // The draft is based on the saved note, so every edit is saved first.
        await saved.flush();
        if (saved.pending())
          throw new Error('The note could not be saved, so nothing was drafted.');
        const selection = view.selection();
        await api.library.ai.run(
          {
            action: options.action,
            path,
            offset: selection.head,
            baseVersion: saved.version(),
            ...(selection.from < selection.to
              ? { selection: { from: selection.from, to: selection.to } }
              : {}),
            ...(options.mode ? { mode: options.mode } : {}),
            ...(options.scope ? { scope: options.scope } : {}),
            ...(options.instruction ? { instruction: options.instruction } : {}),
            ...(options.gist ? { gist: options.gist } : {}),
            ...(options.backend ? { backend: options.backend } : {}),
          },
          controller.signal,
          (event) => {
            const id = 'proposal' in event ? event.proposal.id : event.proposalId;
            if (dismissed.current === id) return;
            if (event.event === 'proposal.completed') {
              const done = event.proposal;
              // These results have panels of their own and do not stay in the draft card.
              if (done.action === 'check') setChecked(done);
              else if (done.action === 'extract') setBible(done);
              else if (done.action === 'summarize') setInfo('Summary saved.');
              setProposal(TEXT_ACTIONS.includes(done.action) ? done : null);
            } else if (event.event === 'proposal.started' || event.event === 'proposal.failed')
              setProposal(event.proposal);
            else if (event.event === 'proposal.reset')
              setProposal((old) => (old && old.id === id ? { ...old, output: '' } : old));
            else if (event.event === 'proposal.delta')
              setProposal((old) =>
                old && old.id === id ? { ...old, output: old.output + event.text } : old,
              );
            else
              setProposal((old) =>
                old && old.id === id ? { ...old, tools: [...old.tools, event.call] } : old,
              );
          },
        );
      } catch (cause) {
        if (!controller.signal.aborted) setError(errorText(cause));
      } finally {
        abort.current = null;
        setRunning(false);
        void client.invalidateQueries({ queryKey: ['library', 'ai', 'summaries'] });
        // A draft dropped mid-run is discarded on the engine once it has stopped.
        const dropped = dismissed.current;
        dismissed.current = null;
        if (dropped) void discardSoon(api, dropped);
      }
    },
    [api, path, queue, editor, client],
  );
  const stop = useCallback(() => {
    if (!proposal) return abort.current?.abort();
    // The engine ends the draft and sends what was written so far.
    api.library.ai.stop(proposal.id).catch(() => abort.current?.abort());
  }, [api, proposal]);
  const discard = useCallback(() => {
    const id = proposal?.id;
    setProposal(null);
    if (!id) return abort.current?.abort();
    if (abort.current && proposal.status === 'streaming') {
      // Still running: stop it, ignore what it sends, and discard it once it has ended.
      dismissed.current = id;
      api.library.ai.stop(id).catch(() => abort.current?.abort());
      return;
    }
    void discardSoon(api, id);
  }, [api, proposal]);
  const accept = useCallback(
    async (text: string) => {
      const saved = queue.current;
      if (!proposal || !saved || proposal.status === 'streaming') return;
      setAccepting(true);
      setError('');
      try {
        await saved.flush();
        await api.library.ai.accept(proposal.id, text, saved.version());
        setProposal(null);
        await latest.current.onApplied();
      } catch (cause) {
        setError(errorText(cause));
      } finally {
        setAccepting(false);
      }
    },
    [api, proposal, queue],
  );
  const applyOps = useCallback(
    async (indices: number[]) => {
      if (!bible || indices.length === 0) return;
      setAccepting(true);
      setError('');
      try {
        const result = await api.library.ai.acceptOps(bible.id, indices);
        setBibleResult(result);
        setBible((old) =>
          old?.report && 'ops' in old.report
            ? {
                ...old,
                report: {
                  ...old.report,
                  ops: old.report.ops.map((op, index) =>
                    result.applied.some((item) => item.index === index)
                      ? { ...op, applied: true }
                      : op,
                  ),
                },
              }
            : old,
        );
        void client.invalidateQueries({ queryKey: ['library'] });
      } catch (cause) {
        setError(errorText(cause));
      } finally {
        setAccepting(false);
      }
    },
    [api, bible, client],
  );
  const dismissChecked = useCallback(() => {
    if (checked) void discardSoon(api, checked.id);
    setChecked(null);
  }, [api, checked]);
  const dismissBible = useCallback(() => {
    if (bible) void discardSoon(api, bible.id);
    setBible(null);
    setBibleResult(null);
  }, [api, bible]);
  /** Selects an issue's quote in the editor; false when the text is gone. */
  const reveal = useCallback(
    (issue: CheckIssue): boolean => {
      const view = editor.current;
      const found = checked
        ? locateQuote(view?.text() ?? '', issue, {
            from: checked.range.from,
            original: checked.original,
          })
        : null;
      if (!view || !found) {
        setError('That text is no longer in the note.');
        return false;
      }
      setError('');
      view.select(found.from, found.to);
      return true;
    },
    [checked, editor],
  );
  const rewriteIssue = useCallback(
    (issue: CheckIssue) => {
      if (reveal(issue)) void run({ action: 'rewrite', instruction: fixInstruction(issue) });
    },
    [reveal, run],
  );
  return {
    proposal,
    running,
    accepting,
    error,
    run,
    stop,
    discard,
    accept,
    last,
    checked,
    bible,
    bibleResult,
    info,
    applyOps,
    dismissChecked,
    dismissBible,
    reveal,
    rewriteIssue,
  };
}
export type WritingAi = ReturnType<typeof useWritingAi>;

/** A backend and model for one run. An empty backend means the saved setting. */
export function RunBackendPicker({
  config,
  value,
  onChange,
}: {
  config: WritingConfig | undefined;
  value: WritingChoice | null;
  onChange: (value: WritingChoice | null) => void;
}) {
  const usable = config?.backends.filter((item) => item.available) ?? [];
  const chat = config?.backends.find((item) => item.backend === 'chat');
  return (
    <>
      <label htmlFor="ai-run-backend">Backend for this run</label>
      <select
        id="ai-run-backend"
        value={value?.backend ?? ''}
        onChange={(event) =>
          onChange(
            event.target.value
              ? {
                  backend: event.target.value as WritingBackend,
                  model: event.target.value === 'chat' ? (chat?.models[0] ?? null) : null,
                }
              : null,
          )
        }
      >
        <option value="">Saved setting</option>
        {usable.map((item) => (
          <option key={item.backend} value={item.backend}>
            {BACKEND_LABEL[item.backend]}
          </option>
        ))}
      </select>
      {value?.backend === 'chat' && (
        <>
          <label htmlFor="ai-run-model">Model</label>
          <select
            id="ai-run-model"
            value={value.model ?? ''}
            onChange={(event) => onChange({ backend: 'chat', model: event.target.value || null })}
          >
            {chat?.models.map((model) => (
              <option key={model}>{model}</option>
            ))}
          </select>
        </>
      )}
      {value && value.backend !== 'chat' && (
        <>
          <label htmlFor="ai-run-model-text">Model (optional)</label>
          <input
            id="ai-run-model-text"
            value={value.model ?? ''}
            onChange={(event) =>
              onChange({ backend: value.backend, model: event.target.value.trim() || null })
            }
            placeholder="The runtime's default"
            maxLength={200}
          />
        </>
      )}
    </>
  );
}

/** The buttons above the editor. Rewrite asks what to change first. */
/** The rewrite box, shown in the margin beside the passage it rewrites. */
export function RewriteComposer({
  ai,
  config,
  quote,
  onClose,
  beforeRun,
}: {
  ai: WritingAi;
  config: WritingConfig | undefined;
  /** The selected passage, or empty when nothing is selected. */
  quote: string;
  onClose: () => void;
  /** Runs just before the rewrite starts, to put the selection back on the passage. */
  beforeRun?: () => void;
}) {
  const [instruction, setInstruction] = useState('');
  const [override, setOverride] = useState<WritingChoice | null>(null);
  const busy = ai.running || ai.accepting;
  return (
    <form
      className="writing-ai-rewrite"
      onSubmit={(event) => {
        event.preventDefault();
        if (!instruction.trim() || !quote) return;
        beforeRun?.();
        void ai.run({
          action: 'rewrite',
          instruction: instruction.trim(),
          ...(override ? { backend: override } : {}),
        });
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
    >
      <p className="writing-card-head">
        <strong>Rewrite</strong>
      </p>
      {quote ? (
        <blockquote className="writing-quote">{quote}</blockquote>
      ) : (
        <p className="fine">Select a passage in the text first.</p>
      )}
      <label htmlFor="ai-rewrite" className="fine">
        How should it change?
      </label>
      <textarea
        id="ai-rewrite"
        // biome-ignore lint/a11y/noAutofocus: the box opens because the person asked to type here
        autoFocus
        rows={2}
        value={instruction}
        onChange={(event) => setInstruction(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
        maxLength={2000}
        placeholder="Make it colder and shorter"
      />
      <RunBackendPicker config={config} value={override} onChange={setOverride} />
      <div className="writing-actions writing-card-actions">
        <Button type="button" variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !quote || !instruction.trim()}>
          Rewrite
        </Button>
      </div>
    </form>
  );
}

export function AiBar({
  ai,
  config,
  onSettings,
  rewriting = false,
  onRewrite,
  children,
}: {
  ai: WritingAi;
  config: WritingConfig | undefined;
  onSettings: () => void;
  /** The rewrite box is open beside the text. */
  rewriting?: boolean;
  onRewrite?: () => void;
  /** The rewrite box, shown under the buttons while it is open. */
  children?: ReactNode;
}) {
  const busy = ai.running || ai.accepting;
  const go = (options: AiRun) => void ai.run(options);
  return (
    <div className="writing-ai-bar">
      <div className="writing-ai-row">
        <div className="writing-actions" role="toolbar" aria-label="AI drafting">
          <Button
            variant="secondary"
            className="writing-chip"
            disabled={busy}
            title="Ctrl+Enter"
            onClick={() => go({ action: 'continue' })}
          >
            Continue
          </Button>
          <Button
            variant="secondary"
            className="writing-chip"
            disabled={busy}
            onClick={() => go({ action: 'draft', mode: 'prose' })}
          >
            Draft prose
          </Button>
          <Button
            variant="secondary"
            className="writing-chip"
            disabled={busy}
            onClick={() => go({ action: 'improve' })}
          >
            Improve
          </Button>
          <Button
            variant="secondary"
            className="writing-chip"
            aria-expanded={rewriting}
            disabled={busy}
            onClick={onRewrite}
          >
            Rewrite…
          </Button>
          <details className="writing-more">
            <summary className="button button-secondary writing-chip">More</summary>
            <div
              className="writing-menu"
              role="menu"
              onClick={(event) => event.currentTarget.closest('details')?.removeAttribute('open')}
            >
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => go({ action: 'draft', mode: 'beats' })}
              >
                Draft beats
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => go({ action: 'check' })}
              >
                Check canon
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => go({ action: 'check', scope: 'chapter' })}
              >
                Check chapter
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => go({ action: 'extract', scope: 'chapter' })}
              >
                Update bible
              </button>
              <hr />
              <button type="button" role="menuitem" onClick={onSettings}>
                AI settings…
              </button>
            </div>
          </details>
        </div>
        {config && (
          <button
            type="button"
            className="fine writing-model"
            title={GROUPS.map(
              (group) => `${GROUP_LABEL[group]}: ${choiceText(config.settings.actions[group])}`,
            ).join('\n')}
            onClick={onSettings}
          >
            Draft: {choiceText(config.settings.actions.draft)}
          </button>
        )}
      </div>
      {children}
    </div>
  );
}

function Words({ before, after }: { before: string; after: string }) {
  const parts = useMemo(() => diffWords(before, after), [before, after]);
  return (
    <p className="writing-diff-text">
      {parts.map((part, index) =>
        part.kind === 'same' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are rebuilt as a whole
          <span key={index}>{part.text}</span>
        ) : part.kind === 'add' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are rebuilt as a whole
          <ins key={index}>{part.text}</ins>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are rebuilt as a whole
          <del key={index}>{part.text}</del>
        ),
      )}
    </p>
  );
}

/** The suggested version as clean prose, one block per paragraph, beside the current text. */
function ParallelReview({
  rows,
  picked,
  onToggle,
}: {
  rows: DiffRow[];
  picked: ReadonlySet<number>;
  onToggle: (index: number) => void;
}) {
  return (
    <ol className="writing-parallel">
      {rows.map((row, index) =>
        row.kind === 'same' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows are rebuilt as a whole
          <li key={index} className="writing-parallel-same">
            {row.before}
          </li>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows are rebuilt as a whole
          <li key={index} className={`writing-parallel-changed${picked.has(index) ? '' : ' off'}`}>
            <label className="writing-parallel-pick">
              <input type="checkbox" checked={picked.has(index)} onChange={() => onToggle(index)} />
              {row.kind === 'removed'
                ? 'Remove this paragraph'
                : row.kind === 'added'
                  ? 'Add this paragraph'
                  : 'Use this paragraph'}
            </label>
            {row.kind === 'removed' ? (
              <p className="writing-parallel-removed">{row.before}</p>
            ) : (
              <p>{row.after}</p>
            )}
          </li>
        ),
      )}
    </ol>
  );
}

function DiffReview({
  rows,
  picked,
  onToggle,
}: {
  rows: DiffRow[];
  picked: ReadonlySet<number>;
  onToggle: (index: number) => void;
}) {
  return (
    <ol className="writing-diff">
      {rows.map((row, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are rebuilt as a whole
        <li key={index} className={`writing-diff-${row.kind}`}>
          {row.kind === 'same' ? (
            <p className="writing-diff-text">{row.before}</p>
          ) : (
            <label className="writing-diff-choice">
              <input
                type="checkbox"
                checked={picked.has(index)}
                onChange={() => onToggle(index)}
                aria-label={
                  row.kind === 'added'
                    ? 'Add this paragraph'
                    : row.kind === 'removed'
                      ? 'Remove this paragraph'
                      : 'Use the new paragraph'
                }
              />
              {row.kind === 'changed' ? (
                <Words before={row.before} after={row.after} />
              ) : row.kind === 'added' ? (
                <p className="writing-diff-text">
                  <ins>{row.after}</ins>
                </p>
              ) : (
                <p className="writing-diff-text">
                  <del>{row.before}</del>
                </p>
              )}
            </label>
          )}
        </li>
      ))}
    </ol>
  );
}

/** The context a run was given and the notes it looked up. */
function SeesPanel({ proposal }: { proposal: WritingProposal }) {
  return (
    <details className="writing-ai-sees">
      <summary>What the AI sees</summary>
      <ul>
        {proposal.context.map((section) => (
          <li key={section.label}>
            <strong>{section.label}</strong> <span className="fine">{section.chars} chars</span>
            {section.sources.length > 0 && (
              <span className="fine writing-ai-sources">{section.sources.join(', ')}</span>
            )}
            {section.stale && section.stale.length > 0 && (
              <span className="fine writing-ai-sources">
                Stale (the chapter changed after its summary): {section.stale.join(', ')}
              </span>
            )}
          </li>
        ))}
      </ul>
      {proposal.tools.length > 0 && (
        <>
          <h3>Tool calls</h3>
          <ul>
            {proposal.tools.map((call, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: calls are appended in order
              <li key={index}>
                <code>
                  {call.name}({call.args})
                </code>{' '}
                <span className="fine">{call.status}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}

/** The proposal card: the result, what to do with it, and what the AI saw. */
export function AiPanel({
  ai,
  config,
  onOpen,
  placement = 'all',
}: {
  ai: WritingAi;
  config: WritingConfig | undefined;
  onOpen: (path: string) => void;
  /**
   * Where this copy sits. `side` leaves improve and rewrite results to the margin beside the
   * text; `margin` shows only that result, as a card. `all` shows everything in one place.
   */
  placement?: 'all' | 'side' | 'margin';
}) {
  const proposal =
    placement === 'side' && ai.proposal && isReview(ai.proposal) ? null : ai.proposal;
  const [retry, setRetry] = useState<WritingChoice | null>(null);
  const rows = useMemo(
    () =>
      proposal && (proposal.action === 'improve' || proposal.action === 'rewrite')
        ? diffParagraphs(proposal.original, proposal.output, proposal.status === 'interrupted')
        : [],
    [proposal],
  );
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const proposalId = proposal?.id;
  // A new result starts with every change picked.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset once per proposal and when its text is done
  useEffect(() => {
    const all = changedRows(rows);
    // A stopped draft's last paragraph may be cut short, so it starts unpicked.
    const cut =
      proposal?.status === 'interrupted'
        ? [...all].reverse().find((index) => rows[index]?.kind === 'changed')
        : undefined;
    setPicked(new Set(all.filter((index) => index !== cut)));
  }, [proposalId, proposal?.status]);

  const results = (
    <>
      {ai.checked && <ContinuitySection ai={ai} proposal={ai.checked} onOpen={onOpen} />}
      {ai.bible && <BibleSection ai={ai} proposal={ai.bible} onOpen={onOpen} />}
    </>
  );
  if (!proposal)
    return (
      <div className="writing-ai-panel">
        {placement === 'side' && ai.proposal && (
          <p className="fine">The suggestion is shown beside the text.</p>
        )}
        {ai.running && !ai.proposal && <p className="fine">Preparing the draft…</p>}
        {ai.info && <output className="fine">{ai.info}</output>}
        {ai.error && (
          <p role="alert" className="error">
            {ai.error}
          </p>
        )}
        {!ai.running && !ai.error && !ai.proposal && (
          <p className="fine">
            Draft beats or prose from the scene card, continue at the cursor, or improve a
            selection. Nothing changes until you accept.
          </p>
        )}
        {results}
      </div>
    );

  const streaming = proposal.status === 'streaming';
  const done = proposal.status === 'ready' || proposal.status === 'interrupted';
  const review = proposal.action === 'improve' || proposal.action === 'rewrite';
  const textual = TEXT_ACTIONS.includes(proposal.action);
  const verdict = {
    streaming: 'Writing…',
    ready: 'Ready',
    failed: 'Failed',
    refused: 'No result',
    interrupted: 'Stopped',
    accepted: 'Accepted',
    discarded: 'Discarded',
  }[proposal.status];
  return (
    <div className="writing-ai-panel">
      <p className="writing-ai-head">
        <strong>
          {ACTION_LABEL[proposal.action]}
          {proposal.mode ? ` ${proposal.mode}` : ''}
        </strong>
        <span className="fine">
          {BACKEND_LABEL[proposal.backend]}
          {proposal.model ? ` · ${proposal.model}` : ''} · {verdict}
        </span>
      </p>
      {streaming && (
        <Button variant="secondary" onClick={ai.stop}>
          Stop
        </Button>
      )}
      {proposal.action === 'continue' ? (
        proposal.output && <p className="fine">Shown in the note. Tab accepts, Esc discards.</p>
      ) : review ? (
        streaming ? (
          <pre className="writing-ai-output">{proposal.output}</pre>
        ) : (
          rows.length > 0 &&
          (placement === 'margin' ? (
            <ParallelReview
              rows={rows}
              picked={picked}
              onToggle={(index) =>
                setPicked((old) => {
                  const next = new Set(old);
                  if (!next.delete(index)) next.add(index);
                  return next;
                })
              }
            />
          ) : (
            <DiffReview
              rows={rows}
              picked={picked}
              onToggle={(index) =>
                setPicked((old) => {
                  const next = new Set(old);
                  if (!next.delete(index)) next.add(index);
                  return next;
                })
              }
            />
          ))
        )
      ) : !textual ? (
        streaming ? (
          <p className="fine" aria-live="polite">
            {BUSY_LABEL[proposal.action]}
          </p>
        ) : (
          proposal.output && (
            <details>
              <summary>What the model said</summary>
              <pre className="writing-ai-output">{proposal.output}</pre>
            </details>
          )
        )
      ) : (
        <pre className="writing-ai-output">{proposal.output}</pre>
      )}
      {done && textual && (
        <div className="writing-actions">
          <Button
            disabled={ai.accepting || (review && picked.size === 0)}
            onClick={() =>
              void ai.accept(review ? mergeChoices(rows, picked) : proposal.output.trim())
            }
          >
            {ai.accepting ? 'Applying…' : review ? 'Accept selected' : 'Accept'}
          </Button>
          <Button variant="secondary" disabled={ai.accepting} onClick={ai.discard}>
            Discard
          </Button>
        </div>
      )}
      {(proposal.status === 'failed' ||
        proposal.status === 'refused' ||
        proposal.status === 'interrupted') && (
        <div className="writing-ai-retry">
          <p role="alert" className={proposal.status === 'failed' ? 'error' : 'fine'}>
            {proposal.status === 'refused'
              ? 'The model returned nothing or declined. Try another backend.'
              : proposal.status === 'failed'
                ? `The ${textual ? 'draft' : 'run'} failed${proposal.error ? `: ${FAILURE[proposal.error] ?? proposal.error}` : ''}. Try another backend.`
                : 'Stopped. You can accept what was written, or try another backend.'}
          </p>
          <RunBackendPicker config={config} value={retry} onChange={setRetry} />
          <div className="writing-actions">
            <Button
              variant="secondary"
              disabled={ai.running}
              onClick={() => {
                const options = ai.last.current;
                if (options) void ai.run({ ...options, ...(retry ? { backend: retry } : {}) });
              }}
            >
              Run again
            </Button>
            {(!done || !textual) && (
              <Button variant="secondary" onClick={ai.discard}>
                Dismiss
              </Button>
            )}
          </div>
        </div>
      )}
      {ai.error && (
        <p role="alert" className="error">
          {ai.error}
        </p>
      )}
      <SeesPanel proposal={proposal} />
      {placement !== 'margin' && results}
    </div>
  );
}

/** Improve and rewrite: results reviewed paragraph by paragraph beside the passage. */
export function isReview(proposal: WritingProposal) {
  return proposal.action === 'improve' || proposal.action === 'rewrite';
}

/** Canon check results: each issue selects its text, cites notes, and can start a rewrite. */
function ContinuitySection({
  ai,
  proposal,
  onOpen,
}: {
  ai: WritingAi;
  proposal: WritingProposal;
  onOpen: (path: string) => void;
}) {
  const issues = proposal.report && 'issues' in proposal.report ? proposal.report.issues : [];
  return (
    <section className="writing-continuity" aria-label="Continuity">
      <h3>Continuity</h3>
      {issues.length === 0 ? (
        <p>No issues found.</p>
      ) : (
        <ul className="writing-issues">
          {issues.map((issue, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: issues are fixed once reported
            <li key={index} className={`writing-issue writing-issue-${issue.severity}`}>
              <p className="writing-issue-head">
                <strong>{issue.severity === 'error' ? 'Error' : 'Warning'}</strong>
                {issue.quote &&
                  (issue.unlocated ? (
                    <span className="fine"> “{issue.quote}” (not found in the passage)</span>
                  ) : (
                    <button
                      type="button"
                      className="writing-issue-quote"
                      onClick={() => ai.reveal(issue)}
                    >
                      “{issue.quote}”
                    </button>
                  ))}
              </p>
              <p>{issue.problem}</p>
              {issue.notes.length > 0 && (
                <p className="fine">
                  Notes:{' '}
                  {issue.notes.map((note) => (
                    <button
                      key={note}
                      type="button"
                      className="writing-issue-note"
                      onClick={() => onOpen(note)}
                    >
                      {note.replace(/\.md$/, '').split('/').pop()}
                    </button>
                  ))}
                </p>
              )}
              {issue.suggestion && <p className="fine">Suggestion: {issue.suggestion}</p>}
              {!issue.unlocated && issue.quote && (
                <Button
                  variant="secondary"
                  disabled={ai.running || ai.accepting}
                  onClick={() => ai.rewriteIssue(issue)}
                >
                  Rewrite with this fix
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="writing-actions">
        <Button variant="secondary" onClick={ai.dismissChecked}>
          Clear
        </Button>
      </div>
      <SeesPanel proposal={proposal} />
    </section>
  );
}

/** Extract results: one checkbox per proposed change to the fic's notes. */
function BibleSection({
  ai,
  proposal,
  onOpen,
}: {
  ai: WritingAi;
  proposal: WritingProposal;
  onOpen: (path: string) => void;
}) {
  const report = proposal.report && 'ops' in proposal.report ? proposal.report : null;
  const ops = report?.ops ?? [];
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const proposalId = proposal.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: start with every change picked, once per result
  useEffect(() => setPicked(new Set(pendingOps(ops))), [proposalId]);
  const open = pendingOps(ops);
  const chosen = open.filter((index) => picked.has(index));
  return (
    <section className="writing-bible" aria-label="Update bible">
      <h3>Update bible</h3>
      {ops.length === 0 ? (
        <p>Nothing to record.</p>
      ) : (
        <ul className="writing-ops">
          {ops.map((op, index) => {
            const text = describeOp(op);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: changes are fixed once reported
              <li key={index}>
                <label>
                  <input
                    type="checkbox"
                    disabled={op.applied === true || ai.accepting}
                    checked={op.applied === true || picked.has(index)}
                    onChange={() =>
                      setPicked((old) => {
                        const next = new Set(old);
                        if (!next.delete(index)) next.add(index);
                        return next;
                      })
                    }
                  />
                  <span>
                    <strong>{text.label}</strong> <span className="fine">{text.target}</span>
                    <span className="writing-op-text">{text.text}</span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {report && report.rejected.length > 0 && (
        <details>
          <summary className="fine">
            {report.rejected.length} suggested {report.rejected.length === 1 ? 'change' : 'changes'}{' '}
            skipped
          </summary>
          <ul>
            {report.rejected.map((reason) => (
              <li key={reason} className="fine">
                {reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="fine">Changes to canon notes go to this fic's own copy; canon is not edited.</p>
      <div className="writing-actions">
        <Button
          disabled={ai.accepting || chosen.length === 0}
          onClick={() => void ai.applyOps(chosen)}
        >
          {ai.accepting ? 'Applying…' : 'Apply selected'}
        </Button>
        <Button variant="secondary" disabled={ai.accepting} onClick={ai.dismissBible}>
          {open.length === 0 ? 'Done' : 'Discard'}
        </Button>
      </div>
      {ai.bibleResult && (
        <div aria-live="polite">
          {ai.bibleResult.applied.length > 0 && (
            <p className="fine">
              Applied {ai.bibleResult.applied.length}:{' '}
              {[...new Set(ai.bibleResult.applied.map((item) => item.path))].map((path) => (
                <button
                  key={path}
                  type="button"
                  className="writing-issue-note"
                  onClick={() => onOpen(path)}
                >
                  {path.replace(/\.md$/, '').split('/').pop()}
                </button>
              ))}
            </p>
          )}
          {ai.bibleResult.failed.map((item) => (
            <p key={item.index} role="alert" className="error">
              Change {item.index + 1}: {item.error}
            </p>
          ))}
        </div>
      )}
      <SeesPanel proposal={proposal} />
    </section>
  );
}

/**
 * Summarizes every chapter of a fic that has no current summary, one at a time. Nothing runs
 * unless the person asks.
 */
export function useSummarizeStale(api: Api, notify: (text: string) => void) {
  const client = useQueryClient();
  const [running, setRunning] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const start = useCallback(
    async (chapterPath: string, backend?: WritingChoice) => {
      if (abort.current) return;
      const controller = new AbortController();
      abort.current = controller;
      setRunning(true);
      let failed = 0;
      let done = 0;
      try {
        const todo = (await api.library.ai.summaries(chapterPath)).filter(
          (chapter) => chapter.status !== 'current',
        );
        if (todo.length === 0) return notify('Every chapter has a current summary.');
        for (const [index, chapter] of todo.entries()) {
          if (controller.signal.aborted) break;
          const name = chapter.path.replace(/\.md$/, '').split('/').pop();
          notify(`Summarizing ${index + 1} of ${todo.length}: ${name}…`);
          try {
            const note = await api.library.note(chapter.path);
            await api.library.ai.run(
              {
                action: 'summarize',
                path: chapter.path,
                offset: 0,
                baseVersion: note.version,
                scope: 'chapter',
                ...(backend ? { backend } : {}),
              },
              controller.signal,
              (event) => {
                if (event.event === 'proposal.completed') done++;
                else if (event.event === 'proposal.failed') failed++;
              },
            );
          } catch (cause) {
            if (controller.signal.aborted) break;
            failed++;
            notify(`Could not summarize ${name}: ${errorText(cause)}`);
          }
        }
        notify(
          controller.signal.aborted
            ? `Stopped after ${done} of ${todo.length}${failed ? `; ${failed} failed` : ''}.`
            : `Summarized ${done} of ${todo.length} chapters${failed ? `; ${failed} failed` : ''}.`,
        );
      } catch (cause) {
        notify(errorText(cause));
      } finally {
        abort.current = null;
        setRunning(false);
        void client.invalidateQueries({ queryKey: ['library', 'ai', 'summaries'] });
      }
    },
    [api, client, notify],
  );
  const stop = useCallback(() => abort.current?.abort(), []);
  return { running, start, stop };
}

/** Which backend and model each kind of action uses. */
export function AiSettingsDialog({
  api,
  open,
  onClose,
}: {
  api: Api;
  open: boolean;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const config = useAiConfig(api);
  const [draft, setDraft] = useState<WritingSettings | null>(null);
  useEffect(() => {
    if (open && config.data) setDraft(config.data.settings);
  }, [open, config.data]);
  const save = useMutation({
    mutationFn: (settings: WritingSettings) => api.library.ai.saveSettings(settings),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['library', 'ai'] });
      onClose();
    },
  });
  return (
    <Modal
      title="AI settings"
      id="writing-ai-settings" className="writing-dialog"
      open={open}
      pending={save.isPending}
      onClose={onClose}
    >
      {config.isError && (
        <p role="alert" className="error">
          {errorText(config.error)}
        </p>
      )}
      {draft && config.data && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate(draft);
          }}
        >
          <fieldset disabled={save.isPending}>
            {GROUPS.map((group) => (
              <GroupRow
                key={group}
                api={api}
                group={group}
                config={config.data}
                value={draft.actions[group]}
                onChange={(next) => setDraft({ actions: { ...draft.actions, [group]: next } })}
              />
            ))}
            <p className="fine">
              Claude Code, Codex and OpenCode only write text here: no files, no shell, an empty
              temporary folder. Canon check and Update bible read the notes and answer with a list.
            </p>
            <Button type="submit">{save.isPending ? 'Saving…' : 'Save'}</Button>
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
          </fieldset>
        </form>
      )}
      {save.isError && (
        <p role="alert" className="error">
          {errorText(save.error)}
        </p>
      )}
    </Modal>
  );
}

function GroupRow({
  api,
  group,
  config,
  value,
  onChange,
}: {
  api: Api;
  group: WritingGroup;
  config: WritingConfig;
  value: WritingChoice;
  onChange: (value: WritingChoice) => void;
}) {
  const chat = config.backends.find((item) => item.backend === 'chat');
  const runtime = value.backend === 'chat' ? null : (value.backend as AgentRuntime);
  const models = useQuery({
    queryKey: ['agent', 'runtime-models', runtime],
    queryFn: () => api.runtimeModels(runtime as AgentRuntime),
    enabled: runtime !== null,
  });
  const options =
    value.backend === 'chat'
      ? (chat?.models ?? [])
      : (models.data?.models.map((model) => model.id) ?? []);
  // A runtime with no listed models (or a failed list) takes a typed model id instead.
  const typed = runtime !== null && !models.isLoading && options.length === 0;
  return (
    <div className="writing-ai-group">
      <label htmlFor={`ai-${group}-backend`}>{GROUP_LABEL[group]}</label>
      <select
        id={`ai-${group}-backend`}
        value={value.backend}
        onChange={(event) => {
          const backend = event.target.value as WritingBackend;
          onChange({ backend, model: backend === 'chat' ? (chat?.models[0] ?? null) : null });
        }}
      >
        {config.backends.map((item) => (
          <option
            key={item.backend}
            value={item.backend}
            disabled={!item.available && item.backend !== value.backend}
          >
            {BACKEND_LABEL[item.backend]}
            {item.available ? '' : ' (unavailable)'}
          </option>
        ))}
      </select>
      <label htmlFor={`ai-${group}-model`} className="fine">
        Model
      </label>
      {typed ? (
        <input
          id={`ai-${group}-model`}
          value={value.model ?? ''}
          onChange={(event) =>
            onChange({ backend: value.backend, model: event.target.value.trim() || null })
          }
          placeholder="The runtime's default"
          maxLength={200}
        />
      ) : (
        <select
          id={`ai-${group}-model`}
          value={value.model ?? ''}
          onChange={(event) =>
            onChange({ backend: value.backend, model: event.target.value || null })
          }
        >
          {value.backend !== 'chat' && <option value="">The runtime's default</option>}
          {value.model && !options.includes(value.model) && <option>{value.model}</option>}
          {options.map((model) => (
            <option key={model}>{model}</option>
          ))}
        </select>
      )}
      {typed && (
        <p className={models.isError ? 'error fine' : 'fine'}>
          {models.isError
            ? `Could not list models: ${errorText(models.error)}. Type a model id, or leave it empty.`
            : 'No models found. Type a model id, or leave it empty.'}
        </p>
      )}
      {value.backend === 'chat' && options.length <= 1 && (
        <p className="fine">
          Chat models come from AI_WORKSPACE_CHAT_MODELS in the engine's .env (comma-separated);
          restart the engine after changing it.
        </p>
      )}
    </div>
  );
}
