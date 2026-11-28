import type {
  AgentRuntime,
  WritingAction,
  WritingBackend,
  WritingChoice,
  WritingConfig,
  WritingGroup,
  WritingProposal,
  WritingSettings,
} from '@ai-workspace/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type createApi } from './api';
import { Button } from './button';
import { Modal } from './modal';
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
const ACTION_LABEL: Record<WritingAction, string> = {
  draft: 'Draft',
  continue: 'Continue',
  improve: 'Improve',
  rewrite: 'Rewrite',
};

export type AiRun = {
  action: WritingAction;
  mode?: 'beats' | 'prose';
  instruction?: string;
  gist?: string;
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
      setProposal(null);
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
            ...(options.instruction ? { instruction: options.instruction } : {}),
            ...(options.gist ? { gist: options.gist } : {}),
            ...(options.backend ? { backend: options.backend } : {}),
          },
          controller.signal,
          (event) => {
            const id = 'proposal' in event ? event.proposal.id : event.proposalId;
            if (dismissed.current === id) return;
            if (
              event.event === 'proposal.started' ||
              event.event === 'proposal.completed' ||
              event.event === 'proposal.failed'
            )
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
        // A draft dropped mid-run is discarded on the engine once it has stopped.
        const dropped = dismissed.current;
        dismissed.current = null;
        if (dropped) void discardSoon(api, dropped);
      }
    },
    [api, path, queue, editor],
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
  return { proposal, running, accepting, error, run, stop, discard, accept, last };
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
export function AiBar({
  ai,
  config,
  onSettings,
}: {
  ai: WritingAi;
  config: WritingConfig | undefined;
  onSettings: () => void;
}) {
  const [rewriting, setRewriting] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [override, setOverride] = useState<WritingChoice | null>(null);
  const busy = ai.running || ai.accepting;
  const go = (options: AiRun) =>
    void ai.run({ ...options, ...(override ? { backend: override } : {}) });
  return (
    <div className="writing-ai-bar">
      <div className="writing-actions" role="toolbar" aria-label="AI drafting">
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => go({ action: 'draft', mode: 'beats' })}
        >
          Draft beats
        </Button>
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => go({ action: 'draft', mode: 'prose' })}
        >
          Draft prose
        </Button>
        <Button
          variant="secondary"
          disabled={busy}
          title="Ctrl+Enter"
          onClick={() => go({ action: 'continue' })}
        >
          Continue
        </Button>
        <Button variant="secondary" disabled={busy} onClick={() => go({ action: 'improve' })}>
          Improve
        </Button>
        <Button
          variant="secondary"
          aria-expanded={rewriting}
          disabled={busy}
          onClick={() => setRewriting(!rewriting)}
        >
          Rewrite…
        </Button>
        <Button variant="secondary" onClick={onSettings}>
          AI settings
        </Button>
      </div>
      {rewriting && (
        <form
          className="writing-ai-rewrite"
          onSubmit={(event) => {
            event.preventDefault();
            if (!instruction.trim()) return;
            go({ action: 'rewrite', instruction: instruction.trim() });
            setRewriting(false);
          }}
        >
          <label htmlFor="ai-rewrite">Select a passage, then say how to rewrite it</label>
          <input
            id="ai-rewrite"
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            maxLength={2000}
            placeholder="Make it colder and shorter"
          />
          <RunBackendPicker config={config} value={override} onChange={setOverride} />
          <Button type="submit" disabled={busy || !instruction.trim()}>
            Rewrite
          </Button>
        </form>
      )}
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

/** The proposal card: the result, what to do with it, and what the AI saw. */
export function AiPanel({ ai, config }: { ai: WritingAi; config: WritingConfig | undefined }) {
  const { proposal } = ai;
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

  if (!proposal)
    return (
      <div className="writing-ai-panel">
        {ai.running && <p className="fine">Preparing the draft…</p>}
        {ai.error && (
          <p role="alert" className="error">
            {ai.error}
          </p>
        )}
        {!ai.running && !ai.error && (
          <p className="fine">
            Draft beats or prose from the scene card, continue at the cursor, or improve a
            selection. Nothing changes until you accept.
          </p>
        )}
      </div>
    );

  const streaming = proposal.status === 'streaming';
  const done = proposal.status === 'ready' || proposal.status === 'interrupted';
  const review = proposal.action === 'improve' || proposal.action === 'rewrite';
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
          rows.length > 0 && (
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
          )
        )
      ) : (
        <pre className="writing-ai-output">{proposal.output}</pre>
      )}
      {done && (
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
                ? `The draft failed${proposal.error ? `: ${proposal.error}` : ''}. Try another backend.`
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
            {!done && (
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
      <details className="writing-ai-sees">
        <summary>What the AI sees</summary>
        <ul>
          {proposal.context.map((section) => (
            <li key={section.label}>
              <strong>{section.label}</strong> <span className="fine">{section.chars} chars</span>
              {section.sources.length > 0 && (
                <span className="fine writing-ai-sources">{section.sources.join(', ')}</span>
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
    </div>
  );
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
      id="writing-ai-settings"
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
            {(['draft', 'improve', 'check', 'extract'] as const).map((group) => (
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
              temporary folder. Canon check and Extract take effect in a later update.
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
    </div>
  );
}
