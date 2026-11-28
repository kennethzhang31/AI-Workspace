import type {
  AgentEvent,
  AgentItem,
  AgentPermission,
  AgentRuntime,
  AgentRuntimeStatus,
  AgentSession,
  WorkspaceState,
} from '@ai-workspace/shared';
import { runtimeName, SKILL_ERROR_CODE } from '@ai-workspace/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Brain,
  Check,
  Copy,
  FileText,
  Folder,
  Plus,
  Send,
  Square,
  SquareTerminal,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type createApi } from './api';
import { MessageMarkdown } from './markdown';
import {
  AgentActivity,
  ModelChip,
  type ModelChoice,
  NeedsYou,
  rememberedSingle,
  rememberSingle,
  WorktreePanel,
} from './orchestration';
import {
  closedPicker,
  itemSkill,
  matchingSkills,
  type PickedSkill,
  type PickerState,
  pickableSkills,
  pickerInput,
  pickerKey,
  skillSendBody,
  staleSkill,
} from './skill-picker';

type Api = ReturnType<typeof createApi>;
export const runtimeLabel = (runtime: AgentRuntime | null) => runtimeName(runtime ?? 'codex');
/** The letter on a runtime's planet: Claude Code, Codex (X) or OpenCode. */
export const runtimeInitial = (runtime: AgentRuntime) =>
  runtime === 'claude' ? 'C' : runtime === 'opencode' ? 'O' : 'X';
export const permissionLabel = (permission: AgentPermission) =>
  permission === 'ask' ? 'Ask before changes' : 'Auto-edit project';
const message = (error: unknown) => (error instanceof Error ? error.message : 'Request failed.');

/** Drafts outlive navigation between sessions for the lifetime of the page. */
const drafts = new Map<string, string>();
/** A picked skill waits with its session's draft, so navigation does not drop the chip. */
const pickedSkills = new Map<string, PickedSkill>();

const glyphs = {
  send: Send,
  stop: Square,
  terminal: SquareTerminal,
  file: FileText,
  tool: Wrench,
  thought: Brain,
  alert: TriangleAlert,
  check: Check,
  copy: Copy,
  folder: Folder,
  plus: Plus,
} as const;
export function AgentGlyph({ name }: { name: keyof typeof glyphs }) {
  const Icon = glyphs[name];
  return <Icon className="ui-icon" size={16} strokeWidth={1.5} aria-hidden="true" />;
}

function apply(state: { session: AgentSession; items: AgentItem[] } | null, event: AgentEvent) {
  if (event.type === 'snapshot') return { session: event.session, items: event.items };
  if (!state) return state;
  if (event.type === 'session') return { ...state, session: event.session };
  if (event.type === 'item') {
    const index = state.items.findIndex((item) => item.id === event.item.id);
    const items =
      index === -1
        ? [...state.items, event.item].sort((a, b) => a.sequence - b.sequence)
        : state.items.map((item, i) => (i === index ? event.item : item));
    return { ...state, items };
  }
  return {
    ...state,
    items: state.items.map((item) =>
      item.id !== event.itemId
        ? item
        : item.kind === 'command'
          ? { ...item, detail: (item.detail ?? '') + event.text }
          : { ...item, text: item.text + event.text },
    ),
  };
}

export function useAgentSession(api: Api, sessionId: string) {
  const [state, setState] = useState<{ session: AgentSession; items: AgentItem[] } | null>(null);
  const [live, setLive] = useState(false);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    setState(null);
    setLive(false);
    setMissing(false);
    const controller = new AbortController();
    let checked = false;
    const close = api.agentEvents(
      sessionId,
      (event) => setState((current) => apply(current, event)),
      (connected) => {
        setLive(connected);
        if (connected || checked) return;
        // EventSource hides HTTP status; one snapshot read tells a missing route from a blip.
        checked = true;
        api.agentSnapshot(sessionId, controller.signal).then(
          (snapshot) => setState((current) => current ?? snapshot),
          (error) => {
            if (error instanceof ApiError && error.status === 404) {
              close();
              setMissing(true);
            }
          },
        );
      },
    );
    return () => {
      controller.abort();
      close();
    };
  }, [api, sessionId]);
  return { state, live, missing };
}

/** Codex wraps commands in a login shell; show the command the agent actually chose. */
export function displayCommand(command: string) {
  const wrapped = /^\/(?:usr\/)?bin\/(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/.exec(command.trim());
  return wrapped?.[2] ?? command;
}

export function relativePath(path: string, root: string | null) {
  if (root && path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  return path;
}

export function AgentComposer({
  id,
  value,
  onChange,
  onSubmit,
  onStop,
  running,
  disabled,
  runtime,
  onRuntime,
  runtimeLocked,
  permission,
  onPermission,
  runtimes,
  placeholder,
  inputRef,
  label,
  configId,
  lockedLabel,
  agentChip,
  autoUnavailable,
  api,
  skillScope,
  settled = true,
  repickRequest,
  picked,
  onPicked,
}: {
  /** The skill picker needs the API and a way to hold the chip; without them there is no `/`. */
  api?: Api;
  skillScope?: { sessionId: string; restricted: boolean };
  /** False until the session has loaded: a chip is judged against the real runtime, not a default. */
  settled?: boolean;
  /** Each change asks the composer to reopen the list over the kept draft. */
  repickRequest?: number;
  picked?: PickedSkill | null;
  onPicked?: (skill: PickedSkill | null) => void;
  /** Replaces the agent or runtime choice, as the multi-agent worker picker does. */
  agentChip?: ReactNode;
  /** Why Auto-edit cannot be chosen here; it stays listed but disabled. */
  autoUnavailable?: string;
  /** The agent file a coordinated or older session runs under; skill picks are scoped to it. */
  configId?: string;
  /** Coordinated sessions keep their config and permission; shown instead of the selects. */
  lockedLabel?: string;
  id: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop?: () => void;
  running: boolean;
  disabled: boolean;
  runtime: AgentRuntime;
  onRuntime: (runtime: AgentRuntime) => void;
  runtimeLocked: boolean;
  permission: AgentPermission;
  onPermission: (permission: AgentPermission) => void;
  runtimes: AgentRuntimeStatus[] | undefined;
  placeholder: string;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  label: string;
}) {
  const status = runtimes?.find((item) => item.runtime === runtime);
  const unavailable = status && !status.available;
  const canSend = !disabled && !running && !unavailable && value.trim().length > 0;
  const picking = !!api && !!onPicked;
  const configKey = configId ?? null;
  const [picker, setPicker] = useState<PickerState>(closedPicker);
  const [note, setNote] = useState('');
  // True while the list is open over a kept draft (after a refused pick): choosing keeps the text.
  const [repicking, setRepicking] = useState(false);
  const repickSeen = useRef(repickRequest ?? 0);
  useEffect(() => {
    if ((repickRequest ?? 0) === repickSeen.current) return;
    repickSeen.current = repickRequest ?? 0;
    setRepicking(true);
    setPicker({ open: true, query: '', active: 0 });
    inputRef?.current?.focus();
  }, [repickRequest, inputRef]);
  const skills = useQuery({
    queryKey: ['skills', 'session', skillScope?.sessionId ?? null],
    queryFn: ({ signal }) =>
      api && skillScope ? api.sessionSkills(skillScope.sessionId, signal) : Promise.resolve([]),
    enabled: picking && picker.open,
    staleTime: 30_000,
  });
  const choices = picking
    ? matchingSkills(
        pickableSkills(skills.data ?? [], {
          runtime,
          restricted: skillScope?.restricted ?? false,
        }),
        picker.query,
      )
    : [];
  const listOpen = picker.open && choices.length > 0;
  const active = Math.min(picker.active, Math.max(choices.length - 1, 0));
  const choose = (skill: {
    id: string;
    name: string;
    runtime: AgentRuntime;
    contentHash: string;
  }) => {
    onPicked?.({
      id: skill.id,
      name: skill.name,
      runtime: skill.runtime,
      contentHash: skill.contentHash,
      configId: configKey,
    });
    setNote('');
    setPicker(closedPicker);
    setRepicking(false);
    // A kept draft after a refused pick is not a /query, so it stays as written.
    if (!repicking) onChange('');
  };
  // A runtime or agent change ends the chip: it no longer runs in this session.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a runtime or agent change is checked.
  useEffect(() => {
    if (!settled) return;
    const reason = staleSkill(picked ?? null, { runtime, configId: configKey });
    if (!reason || !picked) return;
    setNote(
      reason === 'runtime'
        ? `Removed /${picked.name}: it runs only in ${runtimeLabel(picked.runtime)}.`
        : `Removed /${picked.name}: the agent changed.`,
    );
    onPicked?.(null);
  }, [runtime, configKey, settled]);
  // Keeps the highlighted option in view while the arrow keys move it.
  useEffect(() => {
    if (listOpen)
      document.getElementById(`${id}-skill-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [id, active, listOpen]);
  return (
    <form
      className="agent-composer"
      aria-label={label}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSend) onSubmit();
      }}
    >
      <label className="visually-hidden" htmlFor={id}>
        {label}
      </label>
      {picking && (picked || note) && (
        <div className="composer-skill">
          {picked && (
            <span className="skill-chip">
              /{picked.name}
              <button
                type="button"
                aria-label={`Remove skill ${picked.name}`}
                onClick={() => {
                  onPicked?.(null);
                  setNote('');
                }}
              >
                ×
              </button>
            </span>
          )}
          {note && <output className="composer-skill-note">{note}</output>}
          {picked && !value.trim() && (
            <output className="composer-skill-note">Type your message after /{picked.name}.</output>
          )}
        </div>
      )}
      {picking && picker.open && skills.isPending && (
        <output className="composer-skill-note">Loading skills…</output>
      )}
      {picking && picker.open && skills.isError && (
        <output className="composer-skill-note">
          Skills could not load, so this sends as typed.
        </output>
      )}
      {picking && picker.open && skills.isSuccess && choices.length === 0 && (
        <output className="composer-skill-note">
          {picker.query
            ? `No skill matches /${picker.query}; it sends as plain text.`
            : 'No skills can be picked in this session.'}
        </output>
      )}
      {listOpen && (
        // Focus stays in the textarea; aria-activedescendant points at the highlighted option.
        <div id={`${id}-skills`} role="listbox" aria-label="Skills" className="skill-picker">
          {choices.map((skill, index) => (
            // biome-ignore lint/a11y/useFocusableInteractive: Options are chosen through the focused textarea (aria-activedescendant), so they are never focused.
            <div
              key={skill.id}
              id={`${id}-skill-${index}`}
              role="option"
              aria-selected={index === active}
              className="skill-option"
              onMouseDown={(event) => {
                // Keeps focus in the composer.
                event.preventDefault();
                choose(skill);
              }}
            >
              <span className="skill-option-name">/{skill.name}</span>
              {skill.description && (
                <span className="skill-option-description">{skill.description}</span>
              )}
            </div>
          ))}
        </div>
      )}
      <textarea
        id={id}
        ref={inputRef}
        value={value}
        rows={2}
        maxLength={16000}
        placeholder={placeholder}
        disabled={disabled}
        // A textarea takes the combobox role only while it can offer skills.
        {...(picking
          ? {
              role: 'combobox',
              'aria-autocomplete': 'list',
              'aria-haspopup': 'listbox',
              'aria-expanded': listOpen,
              'aria-controls': listOpen ? `${id}-skills` : undefined,
              'aria-activedescendant': listOpen ? `${id}-skill-${active}` : undefined,
            }
          : {})}
        onChange={(event) => {
          if (picking) {
            const next = pickerInput(picker, value, event.target.value);
            setPicker(next);
            if (!next.open) setRepicking(false);
          }
          onChange(event.target.value);
        }}
        onKeyDown={(event) => {
          // While the list loads, Enter must not send a skill-looking draft as plain text.
          if (
            picker.open &&
            skills.isPending &&
            event.key === 'Enter' &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            return;
          }
          if (listOpen && !event.nativeEvent.isComposing) {
            const result = pickerKey(picker, event.key, choices.length);
            if (result.handled) {
              event.preventDefault();
              setPicker(result.state);
              if (!result.state.open) setRepicking(false);
              const chosen = result.choose === null ? undefined : choices[result.choose];
              if (chosen) choose(chosen);
              return;
            }
          }
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            if (canSend) onSubmit();
          }
        }}
      />
      <div className="composer-bar">
        <div className="composer-chips">
          {agentChip ? (
            agentChip
          ) : lockedLabel ? (
            <span
              className="composer-chip runtime-mark"
              data-runtime={runtime}
              title="Set when this coordinated session started"
            >
              {lockedLabel}
            </span>
          ) : runtimeLocked ? (
            <span
              className="composer-chip runtime-mark"
              data-runtime={runtime}
              title="This session continues its native thread"
            >
              {runtimeLabel(runtime)}
            </span>
          ) : (
            <label className="composer-chip">
              <span className="visually-hidden">Runtime</span>
              <span className="runtime-mark" data-runtime={runtime} aria-hidden="true" />
              <select
                value={runtime}
                disabled={disabled || running}
                onChange={(event) => onRuntime(event.target.value as AgentRuntime)}
              >
                {(['codex', 'claude', 'opencode'] as const).map((item) => {
                  const known = runtimes?.find((entry) => entry.runtime === item);
                  return (
                    <option key={item} value={item}>
                      {runtimeLabel(item)}
                      {known && !known.available ? ' · unavailable' : ''}
                    </option>
                  );
                })}
              </select>
            </label>
          )}
          {!lockedLabel && (
            <label className="composer-chip">
              <span className="visually-hidden">Permissions</span>
              <select
                value={permission}
                disabled={disabled || running}
                onChange={(event) => onPermission(event.target.value as AgentPermission)}
              >
                <option value="ask">{permissionLabel('ask')}</option>
                <option value="auto" disabled={!!autoUnavailable} title={autoUnavailable}>
                  {permissionLabel('auto')}
                </option>
              </select>
            </label>
          )}
        </div>
        {running && onStop ? (
          <button type="button" className="composer-send stop" aria-label="Stop" onClick={onStop}>
            <AgentGlyph name="stop" />
          </button>
        ) : (
          <button type="submit" className="composer-send" aria-label="Send" disabled={!canSend}>
            <AgentGlyph name="send" />
          </button>
        )}
      </div>
      {unavailable && (
        <output className="composer-note block">
          {runtimeLabel(runtime)} is unavailable: {status.detail}
        </output>
      )}
    </form>
  );
}

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="quiet-action"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      <AgentGlyph name={copied ? 'check' : 'copy'} />
      <span>{copied ? 'Copied' : label}</span>
    </button>
  );
}

export function Diff({ text }: { text: string }) {
  return (
    <pre className="agent-diff">
      {text.split('\n').map((line, index) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: Diff lines are static for a given item.
          key={index}
          className={
            line.startsWith('+') && !line.startsWith('+++')
              ? 'added'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'removed'
                : line.startsWith('@@')
                  ? 'hunk'
                  : undefined
          }
        >
          {line || ' '}
        </span>
      ))}
    </pre>
  );
}

function statusText(item: AgentItem) {
  if (item.status === 'failed') return 'Failed';
  if (item.status === 'declined' || item.status === 'denied') return 'Declined';
  if (item.status === 'interrupted') return 'Stopped';
  if (item.status === 'running') return 'Running';
  return null;
}

function WorkItem({ item, root }: { item: AgentItem; root: string | null }) {
  const badge = statusText(item);
  const icon =
    item.kind === 'command'
      ? 'terminal'
      : item.kind === 'fileChange'
        ? 'file'
        : item.kind === 'reasoning'
          ? 'thought'
          : 'tool';
  const label =
    item.kind === 'command'
      ? displayCommand(item.text)
      : item.kind === 'fileChange'
        ? item.text
            .split(', ')
            .map((path) => relativePath(path, root))
            .join(', ')
        : item.kind === 'reasoning'
          ? 'Thinking'
          : item.kind === 'approval'
            ? `${item.status === 'approved' ? 'Approved' : item.status === 'pending' ? 'Waiting for you' : item.status === 'expired' ? 'Expired' : 'Declined'} · ${item.text}`
            : root
              ? item.text.replaceAll(`${root}/`, '')
              : item.text;
  const detail = item.kind === 'reasoning' ? item.text : item.detail;
  const exitCode = typeof item.data.exitCode === 'number' ? item.data.exitCode : null;
  const summary = (
    <>
      <AgentGlyph
        name={item.kind === 'approval' ? (item.status === 'approved' ? 'check' : 'alert') : icon}
      />
      <span className={`work-label ${item.kind === 'command' ? 'mono' : ''}`}>
        {label || 'Working'}
      </span>
      {badge && <span className={`work-badge ${item.status}`}>{badge}</span>}
      {exitCode !== null && exitCode !== 0 && (
        <span className="work-badge failed">exit {exitCode}</span>
      )}
    </>
  );
  if (!detail || item.kind === 'approval') return <li className="work-item static">{summary}</li>;
  return (
    <li className="work-item">
      <details>
        <summary>{summary}</summary>
        {item.kind === 'fileChange' ? (
          <Diff text={detail} />
        ) : item.kind === 'reasoning' ? (
          <div className="agent-reasoning">
            <MessageMarkdown>{detail}</MessageMarkdown>
          </div>
        ) : (
          <pre className="agent-output">{detail}</pre>
        )}
      </details>
    </li>
  );
}

const isWorkspaceTool = (item: AgentItem) => item.data.workspace === true;
const isDelegateCall = (item: AgentItem) =>
  item.kind === 'tool' && isWorkspaceTool(item) && item.data.tool === 'task_delegate';
// A failed call delegated nothing, so it stays an ordinary tool call in the summary.
const isDelegation = (item: AgentItem) => isDelegateCall(item) && item.status !== 'failed';

export function groupSummary(items: AgentItem[]) {
  const count = (kind: AgentItem['kind']) => items.filter((item) => item.kind === kind).length;
  const delegated = items.filter(isDelegation).length;
  const parts = [
    [delegated, 'task', 'tasks', 'Delegated'],
    [count('command'), 'command', 'commands', 'Ran'],
    [count('fileChange'), 'file change', 'file changes', 'Made'],
    [count('tool') - delegated, 'tool call', 'tool calls', 'Used'],
  ] as const;
  const text = parts
    .filter(([n]) => n > 0)
    .map(([n, one, many, verb]) => `${verb} ${n} ${n === 1 ? one : many}`)
    .join(' · ');
  return text || (count('reasoning') ? 'Thought it through' : 'Worked');
}

export function WorkGroup({
  items,
  live,
  root,
}: {
  items: AgentItem[];
  live: boolean;
  root: string | null;
}) {
  const failed = items.some((item) => item.status === 'failed');
  // Delegation plumbing stays collapsed while it runs; anything else opens as before.
  const open = live && !items.every(isWorkspaceTool) && !items.some(isDelegateCall);
  return (
    <details className={`work-group ${failed ? 'has-failure' : ''}`} open={open || undefined}>
      <summary>
        <AgentGlyph name="terminal" />
        <span>{live ? 'Working…' : groupSummary(items)}</span>
      </summary>
      <ol className="work-list">
        {items.map((item) => (
          <WorkItem key={item.id} item={item} root={root} />
        ))}
      </ol>
    </details>
  );
}

export function Turn({
  items,
  session,
  live,
  root,
}: {
  items: AgentItem[];
  session: AgentSession;
  live: boolean;
  root: string | null;
}) {
  const [user, ...rest] = items;
  const userSkill = itemSkill(user?.data);
  const origin = user?.data.origin;
  const segments: ReactNode[] = [];
  let work: AgentItem[] = [];
  const flushWork = (last: boolean) => {
    if (!work.length) return;
    segments.push(<WorkGroup key={work[0]?.id} items={work} live={live && last} root={root} />);
    work = [];
  };
  rest.forEach((item, index) => {
    if (item.kind === 'assistant') {
      flushWork(false);
      segments.push(
        <div
          key={item.id}
          className={`agent-message ${item.status === 'running' ? 'streaming' : ''}`}
        >
          <MessageMarkdown>{item.text}</MessageMarkdown>
        </div>,
      );
    } else if (item.kind === 'notice') {
      flushWork(false);
      segments.push(
        <p key={item.id} className={`agent-notice ${item.status === 'failed' ? 'failed' : ''}`}>
          <AgentGlyph name="alert" />
          {item.text}
        </p>,
      );
    } else {
      work.push(item);
    }
    if (index === rest.length - 1) flushWork(true);
  });
  const reply = rest
    .filter((item) => item.kind === 'assistant')
    .map((item) => item.text)
    .join('\n\n');
  return (
    <li className="agent-turn">
      {user && (origin === 'engine' || origin === 'coordinator') && (
        <details className="delegation-note">
          <summary>{origin === 'engine' ? 'Task update' : 'Task from coordinator'}</summary>
          <div className="delegation-note-text">{user.text}</div>
        </details>
      )}
      {user && origin !== 'engine' && origin !== 'coordinator' && (
        <div className="user-message">
          {userSkill && <span className="skill-mark">/{userSkill.name}</span>}
          <p>{user.text}</p>
          <CopyButton text={user.text} />
        </div>
      )}
      {rest.length > 0 && (
        <p className="turn-meta">
          <span className="runtime-mark" data-runtime={session.runtime ?? undefined}>
            {runtimeLabel(session.runtime)}
            {session.model ? ` · ${session.model}` : ''}
          </span>
        </p>
      )}
      {segments}
      {!live && reply && (
        <div className="turn-actions">
          <CopyButton text={reply} label="Copy reply" />
        </div>
      )}
    </li>
  );
}

export function ApprovalCard({
  item,
  root,
  decide,
}: {
  item: AgentItem;
  root: string | null;
  decide: (item: AgentItem, decision: 'approve' | 'deny') => Promise<void>;
}) {
  const [pending, setPending] = useState<'approve' | 'deny' | null>(null);
  const [error, setError] = useState('');
  const headingId = `approval-${item.id}`;
  const action = item.data.action;
  const reason = typeof item.data.reason === 'string' ? item.data.reason : null;
  const cwd = typeof item.data.cwd === 'string' ? item.data.cwd : null;
  return (
    <section className="approval-request" aria-labelledby={headingId}>
      <header>
        <AgentGlyph
          name={action === 'command' ? 'terminal' : action === 'fileChange' ? 'file' : 'tool'}
        />
        <h3 id={headingId}>{item.text}</h3>
      </header>
      {reason && <p className="fine">{reason}</p>}
      {item.detail &&
        (action === 'fileChange' ? (
          <Diff
            text={item.detail
              .split('\n')
              .map((line, index) => (index === 0 ? relativePath(line, root) : line))
              .join('\n')}
          />
        ) : (
          <pre className="agent-output">
            {action === 'command' ? displayCommand(item.detail) : item.detail}
          </pre>
        ))}
      {cwd && cwd !== root && <p className="fine mono">in {relativePath(cwd, root)}</p>}
      <div className="approval-actions">
        <button
          type="button"
          className="button button-secondary"
          disabled={pending !== null}
          onClick={async () => {
            setPending('deny');
            setError('');
            try {
              await decide(item, 'deny');
            } catch (cause) {
              setError(message(cause));
              setPending(null);
            }
          }}
        >
          {pending === 'deny' ? 'Declining…' : 'Decline'}
        </button>
        <button
          type="button"
          className="button button-primary"
          disabled={pending !== null}
          onClick={async () => {
            setPending('approve');
            setError('');
            try {
              await decide(item, 'approve');
            } catch (cause) {
              setError(message(cause));
              setPending(null);
            }
          }}
        >
          {pending === 'approve' ? 'Approving…' : 'Approve'}
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

const suggestions = [
  {
    title: 'Get a project overview',
    detail: 'Inspect the repository without changing files',
    prompt:
      "Give me an overview of this project: what it does, how it's structured, and how to run and test it. Don't change any files.",
  },
  {
    title: 'Review uncommitted changes',
    detail: 'Look for bugs and risks in the working tree',
    prompt:
      "Review the uncommitted changes in this project and point out bugs, risks or missing tests. Don't change any files.",
  },
  {
    title: 'Find a small improvement',
    detail: 'Propose one safe, focused change',
    prompt:
      'Find one small, safe improvement in this project. Explain it first, then make the change.',
  },
];

export function SessionAgent({
  api,
  sessionId,
  projectName,
  root,
  runtimes,
  defaultRuntime,
  onActivity,
  onShowContext,
  focusComposer,
  workspace,
  projectId,
  openSession,
  initialView,
  onSnapshot,
}: {
  /** Receives the session's agent snapshot so the details panel can show its team. */
  onSnapshot?: (session: AgentSession | null) => void;
  /** Workspace state for configs, tasks and nesting; optional for older fixtures. */
  workspace?: WorkspaceState;
  projectId?: string;
  openSession?: (sessionId: string, view?: 'diff') => void;
  initialView?: 'diff';
  api: Api;
  sessionId: string;
  projectName: string;
  root: string | null;
  runtimes: AgentRuntimeStatus[] | undefined;
  defaultRuntime: AgentRuntime;
  /** Called when a send may have renamed the session or changed its summary. */
  onActivity: () => void;
  onShowContext: () => void;
  focusComposer?: boolean;
}) {
  const { state, live, missing } = useAgentSession(api, sessionId);
  const [draft, setDraftState] = useState(() => drafts.get(sessionId) ?? '');
  const setDraft = (value: string) => {
    drafts.set(sessionId, value);
    setDraftState(value);
  };
  const queryClient = useQueryClient();
  // A refused pick keeps the draft; "Pick again" reopens the list over it.
  const [repickable, setRepickable] = useState(false);
  const [repickRequest, setRepickRequest] = useState(0);
  const [picked, setPickedState] = useState<PickedSkill | null>(
    () => pickedSkills.get(sessionId) ?? null,
  );
  const setPicked = (value: PickedSkill | null) => {
    if (value) pickedSkills.set(sessionId, value);
    else pickedSkills.delete(sessionId);
    setPickedState(value);
  };
  const [runtimeChoice, setRuntime] = useState<AgentRuntime | null>(null);
  // The built-in coordinator's model and effort for the next turn; null keeps the session's.
  const [pickedChoice, setModelChoice] = useState<ModelChoice | null>(null);
  const [startingChoice] = useState(rememberedSingle);
  const [permissionChoice, setPermission] = useState<AgentPermission | null>(null);
  const [diffOpen, setDiffOpen] = useState(initialView === 'diff');
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const session = state?.session;
  useEffect(() => {
    onSnapshot?.(session ?? null);
  }, [session, onSnapshot]);
  const locked = !!session?.threadId && !!session.runtime;
  const role = session?.role ?? 'single';
  const allConfigs = workspace?.agentConfigs ?? [];
  const project = workspace?.projects.find((item) => item.id === projectId);
  // The name the session ran under, even if the agent was renamed or removed since.
  const lockedConfig = session?.agent ?? allConfigs.find((item) => item.id === session?.configId);
  const runtime =
    locked && session?.runtime
      ? session.runtime
      : (runtimeChoice ?? session?.runtime ?? defaultRuntime);
  const tasks = (workspace?.tasks ?? []).filter((task) => task.coordinatorSessionId === sessionId);
  const ownTask = workspace?.tasks?.find((task) => task.workerSessionId === sessionId);
  const coordinatorTitle = workspace?.sessions.find(
    (item) => item.id === ownTask?.coordinatorSessionId,
  )?.title;
  const liveTasks = tasks.filter(
    (task) => !['completed', 'failed', 'cancelled'].includes(task.status),
  );
  const permission = permissionChoice ?? session?.permission ?? 'ask';
  // A coordinator with no agent file is the built-in one: its model and effort can change per turn.
  const builtIn = role === 'coordinator' && !session?.configId && !!session?.agent;
  // A session that has not run yet starts from the last single-agent choice.
  const remembered =
    role === 'single' && !session?.runtime && !session?.agent ? startingChoice : null;
  const modelChoice: ModelChoice = pickedChoice ??
    (remembered &&
    runtimes?.find((item) => item.runtime === remembered.runtime)?.available !== false
      ? remembered
      : null) ?? {
      runtime: (role === 'single' ? null : session?.agent?.runtime) ?? runtime,
      model: session?.agent?.model ?? '',
      effort: session?.agent?.effort ?? '',
    };
  const chosenRuntime = builtIn || (role === 'single' && !locked) ? modelChoice.runtime : runtime;
  const running = session?.status === 'running' || session?.status === 'awaiting';

  useEffect(() => {
    if (focusComposer) inputRef.current?.focus();
  }, [focusComposer]);

  const turns = useMemo(() => {
    const grouped: AgentItem[][] = [];
    for (const item of state?.items ?? []) {
      const last = grouped.at(-1);
      if (last && last[0]?.turnId === item.turnId) last.push(item);
      else grouped.push([item]);
    }
    return grouped;
  }, [state?.items]);
  const pending = (state?.items ?? []).filter(
    (item) => item.kind === 'approval' && item.status === 'pending',
  );

  // Follow the conversation while the reader is already at the end.
  const following = useRef(true);
  useEffect(() => {
    const update = () => {
      following.current =
        window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160;
    };
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Scroll whenever rendered transcript content changes.
  useLayoutEffect(() => {
    if (following.current) endRef.current?.scrollIntoView({ block: 'end' });
  }, [state?.items, pending.length]);

  const send = async (text: string) => {
    setSending(true);
    setError('');
    try {
      await api.sendAgent(sessionId, {
        ...(role !== 'single'
          ? pickedChoice && builtIn
            ? {
                text,
                model: pickedChoice.model,
                effort: pickedChoice.effort,
                // Switching runtime rebuilds the coordinator from the session record.
                ...(pickedChoice.runtime !== session?.runtime
                  ? { runtime: pickedChoice.runtime }
                  : {}),
              }
            : { text }
          : {
              text,
              runtime: chosenRuntime,
              permission,
              model: modelChoice.model,
              effort: modelChoice.effort,
            }),
        ...skillSendBody(picked),
      });
      setDraft('');
      setPicked(null);
      following.current = true;
      onActivity();
    } catch (cause) {
      // A pick the engine refused (changed, missing, invalid, or not in this folder) drops the chip
      // and refetches the list. The draft stays, so "Pick again" can send the same text. A busy
      // session is not a pick problem: the chip stays as it is.
      if (cause instanceof ApiError && cause.code === SKILL_ERROR_CODE) {
        setPicked(null);
        void queryClient.invalidateQueries({ queryKey: ['skills'] });
        setError(message(cause));
        setRepickable(true);
      } else setError(message(cause));
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="agent-session" aria-label="Session conversation">
      <output className="visually-hidden" aria-live="polite">
        {session?.status === 'awaiting'
          ? 'Waiting for your approval'
          : session?.status === 'running'
            ? `${runtimeLabel(runtime)} is working`
            : ''}
      </output>
      {role === 'worker' && ownTask && (
        <p className="worker-banner">
          Worker for{' '}
          <button
            type="button"
            className="link-button"
            onClick={() => openSession?.(ownTask.coordinatorSessionId)}
          >
            {coordinatorTitle ?? 'its coordinator'}
          </button>{' '}
          · {ownTask.status}
          {ownTask.outcome ? ` (${ownTask.outcome})` : ''}. It reports only to its coordinator; you
          approve its edits and commands here.
        </p>
      )}
      {role === 'coordinator' && workspace && (
        <div className="coordinator-panels">
          <NeedsYou
            api={api}
            scope={{ sessionId }}
            root={root}
            openSession={(id) => openSession?.(id)}
          />
          {!running && liveTasks.length > 0 && (
            <button
              type="button"
              className="quiet-action"
              onClick={() =>
                void api
                  .stopAgent(sessionId, { workers: true })
                  .then(onActivity)
                  .catch((cause) => setError(message(cause)))
              }
            >
              <AgentGlyph name="stop" />
              Stop all workers
            </button>
          )}
        </div>
      )}
      {session?.worktree && (
        <WorktreePanel
          api={api}
          sessionId={sessionId}
          session={session}
          open={diffOpen}
          onToggle={setDiffOpen}
          onChange={onActivity}
        />
      )}
      {role === 'single' && !session?.worktree && !session?.threadId && project?.path && (
        <p className="worktree-offer fine">
          <button
            type="button"
            className="quiet-action"
            disabled={sending}
            onClick={async () => {
              setError('');
              try {
                await api.createWorktree(sessionId);
                onActivity();
              } catch (cause) {
                setError(message(cause));
              }
            }}
          >
            <AgentGlyph name="plus" />
            Work in a separate worktree
          </button>
          A new branch from the current commit, so the checkout stays untouched
        </p>
      )}
      {!state && !missing ? (
        <p className="agent-loading fine">Loading conversation…</p>
      ) : !state || turns.length === 0 ? (
        <div className="agent-empty">
          <h2>
            Ask {runtimeLabel(runtime)} about {projectName}
          </h2>
          {missing && (
            <p className="agent-notice failed">
              <AgentGlyph name="alert" />
              This engine can't load the conversation. If it was recently updated, restart it and
              reload the page.
            </p>
          )}
          <p className="muted">
            {root ? (
              <>
                It works in <span className="mono">{root}</span>
              </>
            ) : (
              'This project has no directory, so it works in a private scratch folder'
            )}
          </p>
          <button type="button" className="quiet-action" onClick={onShowContext}>
            View project context
          </button>
          <ul className="suggestion-list">
            {suggestions.map((item) => (
              <li key={item.title}>
                <button
                  type="button"
                  className="suggestion"
                  onClick={() => {
                    setDraft(item.prompt);
                    inputRef.current?.focus();
                  }}
                >
                  <span className="suggestion-text">
                    <strong>{item.title}</strong>
                    <span>{item.detail}</span>
                  </span>
                  <AgentGlyph name="plus" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <ol className="agent-transcript" aria-label="Conversation">
          {turns.map((items, index) => (
            <Turn
              key={items[0]?.turnId}
              items={items}
              session={state.session}
              live={running && index === turns.length - 1}
              root={root}
            />
          ))}
        </ol>
      )}
      {running && (
        <p className="agent-status">
          <span className="pulse" aria-hidden="true" />
          {session?.status === 'awaiting'
            ? 'Waiting for your approval'
            : role === 'coordinator'
              ? 'Coordinator is working…'
              : 'Working…'}
        </p>
      )}
      <div ref={endRef} />
      <div className="agent-dock">
        {role === 'coordinator' && liveTasks.length > 0 && (
          <AgentActivity
            tasks={liveTasks}
            configs={allConfigs}
            root={root}
            openSession={(id) => openSession?.(id)}
          />
        )}
        {pending.map((item) => (
          <ApprovalCard
            key={item.id}
            item={item}
            root={root}
            decide={async (target, decision) => {
              await api.decideAgent(sessionId, target.id, decision);
            }}
          />
        ))}
        {session?.hidden ? (
          <p className="composer-note">
            This is an evaluation session. It is read-only: nobody can message it.
          </p>
        ) : (
          <AgentComposer
            id={`composer-${sessionId}`}
            label="Message"
            inputRef={inputRef}
            value={draft}
            onChange={setDraft}
            onSubmit={() => void send(draft.trim())}
            api={api}
            skillScope={{ sessionId, restricted: role !== 'single' }}
            settled={!!session}
            repickRequest={repickRequest}
            picked={picked}
            onPicked={setPicked}
            agentChip={
              builtIn || role === 'single' ? (
                <ModelChip
                  name={builtIn ? 'Coordinator' : undefined}
                  {...(builtIn
                    ? {}
                    : {
                        lockedReason: 'This session continues its native thread on this runtime',
                        unlockedHint: 'The next message runs on this runtime',
                      })}
                  api={api}
                  value={modelChoice}
                  onChange={(choice) => {
                    setModelChoice(choice);
                    if (role === 'single') rememberSingle(choice);
                  }}
                  runtimes={runtimes}
                  runtimeLocked={builtIn ? running : locked}
                  disabled={!state || missing || sending}
                />
              ) : undefined
            }
            onStop={() => {
              if (role === 'coordinator' && liveTasks.length) setStopping(true);
              else void api.stopAgent(sessionId).catch((cause) => setError(message(cause)));
            }}
            running={running}
            disabled={!state || missing || sending}
            // The chip's runtime is the one the next send runs on.
            runtime={chosenRuntime}
            onRuntime={setRuntime}
            runtimeLocked={locked}
            permission={permission}
            onPermission={setPermission}
            runtimes={runtimes}
            placeholder={
              running
                ? `${runtimeLabel(chosenRuntime)} is working…`
                : `Message ${runtimeLabel(chosenRuntime)}`
            }
            configId={session?.configId ?? undefined}
            lockedLabel={
              role === 'coordinator'
                ? `Coordinator · ${lockedConfig?.name ?? runtimeLabel(runtime)}`
                : role === 'worker'
                  ? `Worker · ${lockedConfig?.name ?? runtimeLabel(runtime)} · ${permissionLabel(permission)}`
                  : undefined
            }
          />
        )}
        {stopping && (
          <fieldset className="stop-confirm">
            <legend>
              Also stop {liveTasks.length === 1 ? 'its worker' : `its ${liveTasks.length} workers`}?
            </legend>
            <button
              type="button"
              className="button button-danger"
              onClick={() => {
                setStopping(false);
                void api
                  .stopAgent(sessionId, { workers: true })
                  .catch((cause) => setError(message(cause)));
              }}
            >
              Stop all
            </button>
            <button
              type="button"
              className="button button-secondary"
              onClick={() => {
                setStopping(false);
                void api
                  .stopAgent(sessionId, { workers: false })
                  .catch((cause) => setError(message(cause)));
              }}
            >
              Only the coordinator
            </button>
            <button type="button" className="quiet-action" onClick={() => setStopping(false)}>
              Cancel
            </button>
          </fieldset>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
            {repickable && (
              <>
                {' '}
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setError('');
                    setRepickable(false);
                    setRepickRequest((count) => count + 1);
                  }}
                >
                  Pick again
                </button>
              </>
            )}
          </p>
        )}
        {!live && state && <p className="composer-note">Reconnecting to the engine…</p>}
      </div>
    </section>
  );
}
