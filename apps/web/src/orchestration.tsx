import type {
  AgentConfig,
  AgentListing,
  AgentPermission,
  AgentRuntime,
  AgentRuntimeStatus,
  AgentSession,
  AgentTask,
  CoordinatorGuidanceState,
  NeedsYouItem,
  Project,
  ProjectAgentSettings,
  ProjectMemory,
  RuntimeModel,
  Session,
  TaskOverlap,
  TeamMember,
  WorkerRole,
} from '@ai-workspace/shared';
import {
  COORDINATOR_GUIDANCE_BYTES,
  ORCHESTRATION_LIMITS,
  utf8Length,
  WORKER_ROLES,
} from '@ai-workspace/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  AgentGlyph,
  ApprovalCard,
  Diff,
  displayCommand,
  permissionLabel,
  relativePath,
  runtimeLabel,
} from './agent';
import type { createApi } from './api';
import { Button } from './button';
import { Modal } from './modal';
import { useDismissDetails } from './use-dismiss';

type Api = ReturnType<typeof createApi>;
/** Line icons beside text, at the text's colour. */
const ICON = { size: 16, strokeWidth: 1.5, className: 'ui-icon', 'aria-hidden': true } as const;

export const ROLE_LABEL: Record<WorkerRole, string> = {
  explorer: 'Explorer',
  implementer: 'Implementer',
  reviewer: 'Reviewer',
};
const ROLE_HELP: Record<WorkerRole, string> = {
  explorer:
    'Explorers read and report; they cannot edit files or run commands that change anything.',
  implementer: 'Implementers make changes in their own worktree.',
  reviewer:
    'Reviewers judge work against its acceptance criteria; they cannot edit files or run commands that change anything.',
};
export interface ModelChoice {
  runtime: AgentRuntime;
  model: string;
  effort: string;
}
const COORDINATOR_KEY = 'ai-workspace.coordinator';
/** The last runtime, model and effort picked for a coordinator; Claude Code defaults otherwise. */
export function rememberedCoordinator(): ModelChoice {
  try {
    const saved = JSON.parse(localStorage.getItem(COORDINATOR_KEY) ?? 'null') as ModelChoice;
    if (saved && (saved.runtime === 'claude' || saved.runtime === 'codex'))
      return { runtime: saved.runtime, model: saved.model ?? '', effort: saved.effort ?? '' };
  } catch {
    /* Storage can be unavailable or hold something else; fall back to the defaults. */
  }
  return { runtime: 'claude', model: '', effort: '' };
}
const SINGLE_KEY = 'ai-workspace.single-agent';
/** The last runtime, model and effort picked for a single-agent session, if any. */
export function rememberedSingle(): ModelChoice | null {
  try {
    const saved = JSON.parse(localStorage.getItem(SINGLE_KEY) ?? 'null') as ModelChoice;
    if (saved && (saved.runtime === 'claude' || saved.runtime === 'codex'))
      return { runtime: saved.runtime, model: saved.model ?? '', effort: saved.effort ?? '' };
  } catch {
    /* Storage can be unavailable or hold something else; fall back to the defaults. */
  }
  return null;
}
export function rememberSingle(choice: ModelChoice) {
  try {
    localStorage.setItem(SINGLE_KEY, JSON.stringify(choice));
  } catch {}
}
export function rememberCoordinator(choice: ModelChoice) {
  try {
    localStorage.setItem(COORDINATOR_KEY, JSON.stringify(choice));
  } catch {}
}

/**
 * A runtime, model and effort as a composer chip, for single-agent sessions and the built-in
 * coordinator. A running session keeps its runtime, so `runtimeLocked` leaves only model and effort.
 */
export function ModelChip({
  name,
  lockedReason = 'Switch runtime once the coordinator finishes its turn',
  unlockedHint = 'Switching mid-session rebuilds the coordinator from the session record',
  api,
  value,
  onChange,
  runtimes,
  runtimeLocked = false,
  disabled = false,
}: {
  /** What the chip is for, shown in front of a chosen model; the runtime's name when left out. */
  name?: string;
  lockedReason?: string;
  unlockedHint?: string;
  api: Api;
  value: ModelChoice;
  onChange: (value: ModelChoice) => void;
  runtimes?: AgentRuntimeStatus[];
  runtimeLocked?: boolean;
  disabled?: boolean;
}) {
  const summary = [
    runtimeLabel(value.runtime),
    value.model || 'default model',
    value.effort || null,
  ]
    .filter(Boolean)
    .join(' · ');
  const title = name ?? runtimeLabel(value.runtime);
  const label = value.model ? `${title} · ${value.model}` : title;
  const popover = useRef<HTMLDetailsElement>(null);
  useDismissDetails(popover);
  return (
    <details
      className="composer-chip composer-popover model-chip"
      name="composer-popover"
      ref={popover}
    >
      <summary aria-label={`${label}. ${summary}`} title={summary}>
        <span className="runtime-mark" data-runtime={value.runtime} aria-hidden="true" />
        <span className="composer-popover-label">{label}</span>
      </summary>
      <div className="composer-popover-panel model-chip-fields">
        <label>
          Runtime
          <select
            value={value.runtime}
            disabled={disabled || runtimeLocked}
            title={runtimeLocked ? lockedReason : unlockedHint}
            onChange={(event) =>
              onChange({ runtime: event.target.value as AgentRuntime, model: '', effort: '' })
            }
          >
            {(['claude', 'codex'] as const).map((runtime) => {
              const status = runtimes?.find((item) => item.runtime === runtime);
              return (
                <option key={runtime} value={runtime} disabled={status ? !status.available : false}>
                  {runtimeLabel(runtime)}
                  {status && !status.available ? ' (unavailable)' : ''}
                </option>
              );
            })}
          </select>
        </label>
        <ModelFields
          api={api}
          draft={value}
          disabled={disabled}
          onChange={(values) => onChange({ ...value, ...values })}
        />
      </div>
    </details>
  );
}

/** A first guess at an unconfirmed agent's role, from its name and description. */
export function guessRole(agent: Pick<AgentListing, 'id' | 'name' | 'description'>): WorkerRole {
  const text = `${agent.id} ${agent.name} ${agent.description}`.toLowerCase();
  if (/review|evaluat|audit|critic/.test(text)) return 'reviewer';
  if (/explor|research|investigat|search|scout/.test(text)) return 'explorer';
  return 'implementer';
}
// Shown once per app load, so dismissing it does not bring it back on every page.
let roleSetupDismissed = false;

/** One-time role setup for agents from before roles: confirm or change a guessed role each. */
export function RoleSetup({
  api,
  agents,
  onChange,
}: {
  api: Api;
  agents: AgentListing[];
  onChange: () => void;
}) {
  const unset = agents.filter((agent) => agent.status === 'ok' && agent.role === null);
  const [open, setOpen] = useState(!roleSetupDismissed && unset.length > 0);
  const [roles, setRoles] = useState<Record<string, WorkerRole>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  if (!unset.length) return null;
  const roleOf = (agent: AgentListing) => roles[agent.id] ?? guessRole(agent);
  const close = () => {
    roleSetupDismissed = true;
    setOpen(false);
  };
  return (
    <>
      <p className="notice block role-setup-banner">
        {unset.length} {unset.length === 1 ? 'agent has' : 'agents have'} no role yet and{' '}
        {unset.length === 1 ? 'runs' : 'run'} as{' '}
        {unset.length === 1 ? 'an implementer' : 'implementers'}.{' '}
        <button type="button" className="link-button" onClick={() => setOpen(true)}>
          Set roles
        </button>
      </p>
      <Modal title="Set agent roles" id="role-setup" open={open} pending={pending} onClose={close}>
        <form
          className="role-setup"
          onSubmit={async (event) => {
            event.preventDefault();
            setPending(true);
            setError('');
            try {
              for (const agent of unset)
                await api.updateAgent(agent.id, {
                  role: roleOf(agent),
                  sha256: agent.sha256 ?? '',
                });
              close();
            } catch (cause) {
              setError(message(cause));
            } finally {
              setPending(false);
              onChange();
            }
          }}
        >
          <p className="muted">
            Roles decide what each agent may do as a worker. Each role is guessed from the agent's
            name and description; change any that are wrong.
          </p>
          <ul className="role-setup-list">
            {unset.map((agent) => (
              <li key={agent.id}>
                <label>
                  <span>
                    <strong>{agent.name}</strong>
                    {agent.description && <span className="fine block">{agent.description}</span>}
                  </span>
                  <select
                    value={roleOf(agent)}
                    onChange={(event) =>
                      setRoles({ ...roles, [agent.id]: event.target.value as WorkerRole })
                    }
                  >
                    {WORKER_ROLES.map((role) => (
                      <option key={role} value={role}>
                        {ROLE_LABEL[role]}
                      </option>
                    ))}
                  </select>
                </label>
              </li>
            ))}
          </ul>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="actions">
            <Button type="submit" disabled={pending}>
              {pending ? 'Saving…' : 'Save roles'}
            </Button>
            <Button variant="secondary" disabled={pending} onClick={close}>
              Later
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
const message = (error: unknown) => (error instanceof Error ? error.message : 'Request failed.');
const EFFORTS = ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const DEFAULT_CAPS = {
  maxActiveWorkers: 3,
  maxTasks: 8,
  maxTurnsPerTask: 20,
  maxRevisions: 3,
  maxStalls: 3,
};
const CAP_LIMITS = {
  maxActiveWorkers: 6,
  maxTasks: 64,
  maxTurnsPerTask: 200,
  maxRevisions: 10,
  maxStalls: 10,
};
type Caps = typeof CAP_LIMITS;

/** Settings for a project that never saved any; mirrors the engine's defaults. */
export function agentSettingsFor(
  project: Project,
  saved: ProjectAgentSettings[] | undefined,
): ProjectAgentSettings {
  return (
    saved?.find((item) => item.projectId === project.id) ?? {
      projectId: project.id,
      teamId: null,
      setupCommand: '',
      instructions: '',
      workers: [],
      defaultWorkerConfigId: null,
      permission: 'ask',
      ...DEFAULT_CAPS,
      updatedAt: null,
    }
  );
}
/** Agents that can be selected or started. */
export const usableAgents = (configs: AgentListing[]) =>
  configs.filter((config) => config.status === 'ok');
/** The agent the composer starts with: the project's default, else the first available one. */
export function defaultConfig(
  configs: AgentListing[],
  settings: ProjectAgentSettings | undefined,
  runtimes: AgentRuntimeStatus[] | undefined,
) {
  const usable = usableAgents(configs);
  return (
    usable.find((config) => config.id === settings?.defaultWorkerConfigId) ??
    usable.find((config) =>
      runtimes?.some((item) => item.runtime === config.runtime && item.available),
    ) ??
    usable[0]
  );
}

type AgentDraft = Pick<
  AgentConfig,
  'name' | 'description' | 'role' | 'useFor' | 'runtime' | 'model' | 'effort' | 'prompt'
> & { id?: string; sha256?: string | null };
const blankAgent: AgentDraft = {
  name: '',
  description: '',
  role: 'implementer',
  useFor: '',
  runtime: 'claude',
  model: '',
  effort: '',
  prompt: '',
};

/** The shared agent library: a card per agent file, and a form to add, edit or remove one. */
export function AgentLibrary({
  api,
  agents,
  onChange,
}: {
  api: Api;
  agents: AgentListing[];
  onChange: () => void;
}) {
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  return (
    <section className="agent-library" aria-labelledby="agent-library-heading">
      <header className="section-title">
        <h2 id="agent-library-heading">Agents</h2>
        <span className="count">{agents.length}</span>
      </header>
      <p className="muted">
        One shared library. Each project picks its team in project settings. Agents are Markdown
        files you can also edit directly.
      </p>
      <RoleSetup api={api} agents={agents} onChange={onChange} />
      <ul className="agent-cards">
        <CoordinatorCard api={api} />
        {agents.map((agent) => (
          <li key={agent.id} className={`agent-card ${agent.status}`}>
            <button
              type="button"
              className="agent-card-button"
              onClick={() => setEditing(agent.id)}
              aria-label={`Edit ${agent.name}`}
            >
              <strong>{agent.name}</strong>
              {agent.status === 'ok' ? (
                <>
                  <span className="runtime-mark" data-runtime={agent.runtime}>
                    {[
                      agent.runtime === 'claude' ? 'Claude' : 'Codex',
                      agent.model || 'default model',
                      agent.effort || null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                  <span className={`agent-card-role ${agent.role ? '' : 'unset'}`}>
                    {agent.role ? ROLE_LABEL[agent.role] : 'No role yet'}
                  </span>
                  {agent.description && (
                    <span className="agent-card-description">{agent.description}</span>
                  )}
                </>
              ) : (
                <span className="fine">
                  {agent.status === 'missing' ? 'File removed' : 'Invalid file'}
                </span>
              )}
              {agent.status === 'invalid' && (
                <span className="agent-card-error">{agent.error}</span>
              )}
              <span className="agent-card-file">{agent.id}.md</span>
              <span className="agent-card-usage">
                {agent.usedBy
                  ? `Used by ${agent.usedBy} ${agent.usedBy === 1 ? 'project' : 'projects'}`
                  : 'Not on a team'}
              </span>
            </button>
          </li>
        ))}
        <li className="agent-card add">
          <button
            type="button"
            className="agent-card-button"
            onClick={() => setEditing('new')}
            aria-label="Add agent"
          >
            <Plus {...ICON} />
            <span>Add agent</span>
          </button>
        </li>
      </ul>
      <Modal
        title={editing === 'new' ? 'Add agent' : 'Edit agent'}
        id="agent-form"
        open={editing !== null}
        pending={false}
        onClose={() => setEditing(null)}
      >
        {editing !== null && (
          <AgentForm
            key={editing}
            api={api}
            id={editing === 'new' ? null : editing}
            listing={agents.find((agent) => agent.id === editing)}
            onDone={() => {
              setEditing(null);
              onChange();
            }}
            onChange={onChange}
          />
        )}
      </Modal>
    </section>
  );
}

/**
 * The one card that is not an agent file: the standing guidance every coordinator starts with.
 * It can be edited but not removed, and has no runtime or model (those are picked per session).
 */
export function CoordinatorCard({ api }: { api: Api }) {
  const [editing, setEditing] = useState(false);
  const guidance = useQuery({
    queryKey: ['coordinator-guidance'],
    queryFn: ({ signal }) => api.coordinatorGuidance(signal),
  });
  const body = guidance.data?.body ?? '';
  const problem = guidance.data?.problem ?? null;
  // Editing waits for the saved text, so a save can never replace it with a blank form.
  const ready = guidance.data !== undefined;
  return (
    <li className="agent-card coordinator-card">
      <button
        type="button"
        className="agent-card-button"
        onClick={() => setEditing(true)}
        disabled={!ready}
        aria-label="Edit coordinator guidance"
      >
        <strong>Coordinator</strong>
        <span className="agent-card-role">Built in · every coordinator</span>
        {guidance.isError ? (
          <span className="agent-card-error">
            Could not load the guidance: {message(guidance.error)}
          </span>
        ) : guidance.isPending ? (
          <span className="agent-card-description">Loading…</span>
        ) : (
          <>
            <span className="agent-card-description">
              {body.trim()
                ? body.trim().split('\n')[0]
                : 'No standing guidance yet. What you write here is added to the built-in coordinator rules for every new session.'}
            </span>
            {problem && <span className="agent-card-error">{problem}</span>}
          </>
        )}
        <span className="agent-card-file">coordinator.md</span>
        <span className="agent-card-usage">{guidanceSize(body)}</span>
      </button>
      {guidance.isError && (
        <button type="button" className="quiet-action" onClick={() => void guidance.refetch()}>
          Try again
        </button>
      )}
      <Modal
        title="Coordinator guidance"
        id="coordinator-guidance-form"
        open={editing}
        pending={false}
        onClose={() => setEditing(false)}
      >
        {editing && ready && (
          <CoordinatorGuidanceForm
            api={api}
            current={guidance.data}
            onDone={() => setEditing(false)}
          />
        )}
      </Modal>
    </li>
  );
}

/** Exact bytes, so just over the limit never reads as "8 of 8 KB". */
function guidanceSize(text: string) {
  const used = utf8Length(text);
  const count = (n: number) => n.toLocaleString('en-US');
  if (used > COORDINATOR_GUIDANCE_BYTES)
    return `${count(used)} bytes: ${count(used - COORDINATOR_GUIDANCE_BYTES)} over the ${count(COORDINATOR_GUIDANCE_BYTES)} byte limit`;
  return `${count(used)} of ${count(COORDINATOR_GUIDANCE_BYTES)} bytes`;
}

export function CoordinatorGuidanceForm({
  api,
  current,
  onDone,
}: {
  api: Api;
  current: CoordinatorGuidanceState | undefined;
  onDone: () => void;
}) {
  const client = useQueryClient();
  const [text, setText] = useState(current?.body ?? '');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const used = utf8Length(text);
  const over = used > COORDINATOR_GUIDANCE_BYTES;
  return (
    <form
      className="agent-form"
      aria-label="Coordinator guidance"
      onSubmit={async (event) => {
        event.preventDefault();
        setPending(true);
        setError('');
        try {
          const saved = await api.saveCoordinatorGuidance(text);
          client.setQueryData(['coordinator-guidance'], saved);
          onDone();
        } catch (cause) {
          setError(message(cause));
        } finally {
          setPending(false);
        }
      }}
    >
      <p className="fine">
        Standing guidance for every coordinator, saved as{' '}
        <span className="mono">coordinator.md</span> next to your agents. It adds to the built-in
        coordinator rules and cannot change them or grant permissions. It applies to sessions you
        start after saving, and has no runtime or model: those are chosen per session.
      </p>
      {current?.problem && <p className="error">{current.problem}</p>}
      <label>
        Guidance
        <textarea
          rows={12}
          value={text}
          placeholder="For example: prefer small tasks, always ask for tests, answer in short paragraphs."
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <p className={`fine ${over ? 'error' : ''}`}>
        {guidanceSize(text)}
        {over ? ': too long to save' : used === COORDINATOR_GUIDANCE_BYTES ? ' (at the limit)' : ''}
      </p>
      {error && <p className="error">{error}</p>}
      <div className="form-actions">
        <Button type="submit" disabled={pending || over}>
          Save
        </Button>
      </div>
    </form>
  );
}

const CUSTOM_MODEL = '\u0000custom';
const modelOption = (model: RuntimeModel) => (
  <option key={model.id} value={model.id} title={model.description || undefined}>
    {model.label === model.id ? model.id : `${model.label} · ${model.id}`}
  </option>
);

/**
 * Model and effort, offered from the runtime's own model list. Any model ID can still be typed,
 * and a saved ID the runtime no longer lists stays valid, with a warning.
 */
export function ModelFields({
  api,
  draft,
  disabled,
  onChange,
}: {
  api: Api;
  draft: Pick<AgentDraft, 'runtime' | 'model' | 'effort'>;
  disabled: boolean;
  onChange: (values: Pick<AgentDraft, 'model' | 'effort'>) => void;
}) {
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: ['runtime-models', draft.runtime],
    queryFn: ({ signal }) => api.runtimeModels(draft.runtime, false, signal),
    staleTime: 10 * 60_000,
  });
  const [typing, setTyping] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new runtime starts from its list.
  useEffect(() => setTyping(false), [draft.runtime]);
  const data = list.data;
  const models = data?.models ?? [];
  const known = models.find((model) => model.id === draft.model);
  const custom = typing || (!!draft.model && !!data && !known);
  const name = runtimeLabel(draft.runtime);
  const defaultModel = models.find((model) => model.id === data?.defaultModel);
  // Effort levels follow the chosen model, or the runtime default's model when none is chosen.
  const chosen = draft.model ? known : defaultModel;
  const efforts: string[] = chosen ? ['', ...chosen.efforts] : [...EFFORTS];
  const aliases = models.filter((model) => model.resolves);
  const pinned = models.filter((model) => !model.resolves);
  const refresh = async () => {
    setRefreshing(true);
    setRefreshError('');
    try {
      queryClient.setQueryData(
        ['runtime-models', draft.runtime],
        await api.runtimeModels(draft.runtime, true),
      );
    } catch (cause) {
      setRefreshError(message(cause));
    } finally {
      setRefreshing(false);
    }
  };
  const pick = (model: string) => {
    const next = models.find((item) => item.id === model);
    const allowed = next ? ['', ...next.efforts] : [...EFFORTS];
    onChange({ model, effort: allowed.includes(draft.effort) ? draft.effort : '' });
  };
  return (
    <>
      <label>
        Model
        <select
          value={custom ? CUSTOM_MODEL : draft.model}
          disabled={disabled}
          onChange={(event) => {
            if (event.target.value === CUSTOM_MODEL) setTyping(true);
            else {
              setTyping(false);
              pick(event.target.value);
            }
          }}
        >
          <option value="">
            {list.isPending
              ? 'Loading models…'
              : `Runtime default${defaultModel ? ` (${defaultModel.label})` : ''}`}
          </option>
          {!data && draft.model && <option value={draft.model}>{draft.model}</option>}
          {aliases.length > 0 && (
            <optgroup label="Follows the latest version">{aliases.map(modelOption)}</optgroup>
          )}
          {pinned.length > 0 &&
            (aliases.length > 0 ? (
              <optgroup label="Pinned versions">{pinned.map(modelOption)}</optgroup>
            ) : (
              pinned.map(modelOption)
            ))}
          <option value={CUSTOM_MODEL}>Custom model ID…</option>
        </select>
      </label>
      {custom && (
        <label>
          Model ID
          <input
            value={draft.model}
            maxLength={120}
            disabled={disabled}
            // biome-ignore lint/a11y/noAutofocus: Shown only after choosing to type an ID.
            autoFocus={typing}
            placeholder="Exact model ID"
            onChange={(event) =>
              onChange({ model: event.target.value.trim(), effort: draft.effort })
            }
          />
        </label>
      )}
      <label>
        Effort
        <select
          value={draft.effort}
          disabled={disabled || (!!chosen && chosen.efforts.length === 0)}
          onChange={(event) => onChange({ model: draft.model, effort: event.target.value })}
        >
          {efforts.map((effort) => (
            <option key={effort} value={effort}>
              {effort || (chosen?.defaultEffort ? `Default (${chosen.defaultEffort})` : 'Default')}
            </option>
          ))}
          {!efforts.includes(draft.effort) && (
            <option value={draft.effort}>{draft.effort} (not offered for this model)</option>
          )}
        </select>
      </label>
      <p className="fine agent-model-status" aria-live="polite">
        {list.isError
          ? `Model list unavailable: ${message(list.error)} `
          : data?.source === 'fallback'
            ? `Couldn't ask ${name} for its models (${data.error}). Showing built-in suggestions. `
            : data
              ? `${models.length} models from ${name}. `
              : ''}
        {custom && draft.model && data?.source === 'runtime' && (
          <span className="notice">
            {name} doesn't list “{draft.model}” right now; sessions may fail to start with it.{' '}
          </span>
        )}
        {chosen && chosen.efforts.length === 0 && 'This model takes no effort setting. '}
        {refreshError && <span className="notice">{refreshError} </span>}
        {(data || list.isError) && (
          <button
            type="button"
            className="link-button"
            disabled={refreshing}
            onClick={() => void refresh()}
          >
            {refreshing ? 'Asking…' : 'Refresh list'}
          </button>
        )}
      </p>
    </>
  );
}

function AgentForm({
  api,
  id,
  listing,
  onDone,
  onChange,
}: {
  api: Api;
  id: string | null;
  listing: AgentListing | undefined;
  onDone: () => void;
  onChange: () => void;
}) {
  const loaded = useQuery({
    queryKey: ['agent', id, listing?.sha256],
    queryFn: ({ signal }) => api.agent(id ?? '', signal),
    enabled: !!id,
  });
  const [draft, setDraft] = useState<AgentDraft>(blankAgent);
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const agent = loaded.data;
    if (agent)
      setDraft({
        id: agent.id,
        sha256: agent.sha256,
        name: agent.status === 'ok' ? agent.name : agent.name || agent.id,
        description: agent.description,
        role: agent.role,
        useFor: agent.useFor,
        runtime: agent.runtime,
        model: agent.model,
        effort: agent.effort,
        prompt: agent.prompt,
      });
  }, [loaded.data]);
  const run = async (fn: () => Promise<unknown>) => {
    setPending(true);
    setError('');
    setNotice('');
    try {
      await fn();
      onDone();
    } catch (cause) {
      const text = message(cause);
      if (text.includes('changed on disk')) {
        setNotice(text);
        await loaded.refetch();
        onChange();
      } else setError(text);
    } finally {
      setPending(false);
    }
  };
  if (id && loaded.isPending) return <p className="fine">Loading agent…</p>;
  if (id && loaded.isError) return <p className="error">{message(loaded.error)}</p>;
  const missing = loaded.data?.status === 'missing';
  return (
    <form
      className="agent-form"
      aria-label={id ? 'Edit agent' : 'Add agent'}
      onSubmit={(event) => {
        event.preventDefault();
        const { id: _, sha256, ...values } = draft;
        void run(() =>
          id ? api.updateAgent(id, { ...values, sha256: sha256 ?? '' }) : api.createAgent(values),
        );
      }}
    >
      {loaded.data?.status === 'invalid' && (
        <p className="error" role="alert">
          This file is invalid: {loaded.data.error}. Saving the form rewrites it.
        </p>
      )}
      {missing && (
        <p className="fine">
          The file for this agent was removed. Sessions that ran it still show its name.
        </p>
      )}
      <label>
        Name
        <input
          value={draft.name}
          maxLength={80}
          required
          disabled={missing}
          placeholder="Codex implementer"
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
        />
      </label>
      <label>
        Description
        <textarea
          rows={2}
          maxLength={500}
          value={draft.description}
          disabled={missing}
          placeholder="What it is for, shown on its card."
          onChange={(event) => setDraft({ ...draft, description: event.target.value })}
        />
      </label>
      <div className="agent-form-row">
        <label>
          Role
          <select
            value={draft.role ?? ''}
            disabled={missing}
            aria-describedby="agent-role-help"
            onChange={(event) =>
              setDraft({ ...draft, role: (event.target.value || null) as AgentDraft['role'] })
            }
          >
            {draft.role === null && <option value="">Not set (runs as implementer)</option>}
            {WORKER_ROLES.map((role) => (
              <option key={role} value={role}>
                {ROLE_LABEL[role]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Use for
          <input
            value={draft.useFor}
            maxLength={300}
            disabled={missing}
            placeholder="React UI work, SQL migrations…"
            onChange={(event) => setDraft({ ...draft, useFor: event.target.value })}
          />
        </label>
      </div>
      <p id="agent-role-help" className="fine">
        {ROLE_HELP[draft.role ?? 'implementer']} The coordinator routes tasks by "Use for", or by
        the description when it is empty.
      </p>
      <div className="agent-form-row">
        <label>
          Runtime
          <select
            value={draft.runtime}
            disabled={missing}
            onChange={(event) =>
              // Model IDs and effort levels belong to a runtime, so a new runtime starts at its defaults.
              setDraft({
                ...draft,
                runtime: event.target.value as AgentRuntime,
                model: '',
                effort: '',
              })
            }
          >
            <option value="claude">Claude Code</option>
            <option value="codex">Codex</option>
          </select>
        </label>
        <ModelFields
          api={api}
          draft={draft}
          disabled={missing}
          onChange={(values) => setDraft({ ...draft, ...values })}
        />
      </div>
      <label>
        Prompt
        <textarea
          className="agent-prompt mono"
          rows={12}
          value={draft.prompt}
          disabled={missing}
          placeholder="You implement exactly the task you are given…"
          onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
        />
      </label>
      <p className="fine">
        Write permission for implementers comes from each project's team settings.
      </p>
      {notice && <output className="notice block">{notice}</output>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        {!missing && (
          <Button type="submit" disabled={pending || !draft.name.trim()}>
            {pending ? 'Saving…' : id ? 'Save agent' : 'Add agent'}
          </Button>
        )}
        {id &&
          (confirming ? (
            <>
              <span className="fine">
                {missing ? 'Remove it from the library?' : `Delete ${id}.md?`}
              </span>
              <Button
                variant="danger"
                disabled={pending}
                onClick={() => void run(() => api.deleteAgent(id))}
              >
                Remove
              </Button>
              <Button variant="secondary" onClick={() => setConfirming(false)}>
                Keep
              </Button>
            </>
          ) : (
            <Button variant="secondary" disabled={pending} onClick={() => setConfirming(true)}>
              Remove
            </Button>
          ))}
      </div>
    </form>
  );
}

function CapFields({
  values,
  limits,
  onChange,
}: {
  values: Omit<Caps, 'maxRevisions' | 'maxStalls'> & { maxRevisions?: number; maxStalls?: number };
  limits: Caps;
  onChange: (values: Caps) => void;
}) {
  const current: Caps = {
    ...values,
    maxRevisions: values.maxRevisions ?? DEFAULT_CAPS.maxRevisions,
    maxStalls: values.maxStalls ?? DEFAULT_CAPS.maxStalls,
  };
  const field = (key: keyof Caps, label: string) => (
    <label>
      {label}
      <input
        type="number"
        min={1}
        max={limits[key]}
        value={current[key]}
        onChange={(event) =>
          onChange({
            ...current,
            [key]: Math.max(1, Math.min(limits[key], Number(event.target.value) || 1)),
          })
        }
      />
    </label>
  );
  return (
    <div className="cap-fields">
      {field('maxActiveWorkers', 'Active workers')}
      {field('maxTasks', 'Tasks per coordinator')}
      {field('maxTurnsPerTask', 'Turns per task')}
      {field('maxRevisions', 'Fix rounds before it comes to you')}
      {field('maxStalls', 'Wakes without progress before pausing')}
    </div>
  );
}

/** The project's team from the library, worker permission and caps. */
export function ProjectAgentSettingsForm({
  api,
  project,
  settings,
  configs,
  onSaved,
  onManageAgents,
  onEditTeam,
}: {
  api: Api;
  project: Project;
  settings: ProjectAgentSettings;
  configs: AgentListing[];
  onSaved: () => void;
  onManageAgents?: () => void;
  /** Opens the visual editor for this default team. */
  onEditTeam?: () => void;
}) {
  const [draft, setDraft] = useState(settings);
  const [adding, setAdding] = useState('');
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  // biome-ignore lint/correctness/useExhaustiveDependencies: A saved revision replaces the draft.
  useEffect(() => setDraft(settings), [settings.updatedAt, project.id]);
  const usable = usableAgents(configs);
  const agent = (id: string) => configs.find((config) => config.id === id);
  const label = (id: string) => {
    const found = agent(id);
    if (!found) return id;
    return found.status === 'ok' ? found.name : `${found.name} (${found.status})`;
  };
  const workers = draft.workers;
  const addable = usable.filter((config) => !workers.some((m) => m.configId === config.id));
  const setWorkers = (next: TeamMember[]) =>
    setDraft({
      ...draft,
      workers: next,
      defaultWorkerConfigId:
        draft.defaultWorkerConfigId && next.some((m) => m.configId === draft.defaultWorkerConfigId)
          ? draft.defaultWorkerConfigId
          : (next[0]?.configId ?? null),
    });
  return (
    <form
      className="agent-settings-form"
      aria-label="Team"
      onSubmit={async (event) => {
        event.preventDefault();
        setPending(true);
        setError('');
        setStatus('');
        try {
          const { projectId: _, updatedAt: __, ...values } = draft;
          await api.saveAgentSettings(project.id, values);
          setStatus('Team saved.');
          onSaved();
        } catch (cause) {
          setError(message(cause));
        } finally {
          setPending(false);
        }
      }}
    >
      <h3>Default team</h3>
      <p className="fine">
        Pick agents from the shared library. Each multi-agent session copies this team when it
        starts and delegates to its workers, each in its own Git worktree.
        {onEditTeam && (
          <>
            {' '}
            <button type="button" className="link-button" onClick={onEditTeam}>
              Open visual editor
            </button>
          </>
        )}
        {onManageAgents && (
          <>
            {' '}
            <button type="button" className="link-button" onClick={onManageAgents}>
              Manage agents
            </button>
          </>
        )}
      </p>
      <label>
        Coordinator instructions
        <textarea
          rows={3}
          maxLength={4000}
          value={draft.instructions}
          placeholder="How the coordinator should plan, delegate and review"
          onChange={(event) => setDraft({ ...draft, instructions: event.target.value })}
        />
      </label>
      <label>
        Setup command for each new implementer worktree
        <input
          type="text"
          maxLength={1000}
          value={draft.setupCommand}
          placeholder="pnpm install --offline"
          onChange={(event) => setDraft({ ...draft, setupCommand: event.target.value })}
        />
        <span className="fine">
          Runs once in every new worktree an implementer gets, before it starts (not for explorers
          or reviewers, and not on retries). Leave empty to run nothing. It runs with your
          permissions and executes project scripts, so set it only for repositories you trust.
        </span>
      </label>
      <fieldset className="team-workers">
        <legend>Workers</legend>
        {!workers.length && (
          <p className="fine">No workers picked: every usable agent may be delegated to.</p>
        )}
        <ul className="team-chips">
          {workers.map((member, index) => {
            const isDefault = draft.defaultWorkerConfigId === member.configId;
            const broken = agent(member.configId)?.status !== 'ok';
            return (
              <li key={member.configId} className={`team-chip ${broken ? 'broken' : ''}`}>
                <div className="team-chip-head">
                  <strong>{label(member.configId)}</strong>
                  {isDefault ? (
                    <span className="fine">Default</span>
                  ) : (
                    <button
                      type="button"
                      className="quiet-action"
                      onClick={() => setDraft({ ...draft, defaultWorkerConfigId: member.configId })}
                    >
                      Make default
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Remove ${label(member.configId)} from the team`}
                    onClick={() => setWorkers(workers.filter((_, i) => i !== index))}
                  >
                    <X size={16} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                </div>
                <label>
                  <span className="visually-hidden">Note for {label(member.configId)}</span>
                  <textarea
                    rows={1}
                    maxLength={2000}
                    value={member.note}
                    placeholder="Note, for example: also check the database migrations"
                    onChange={(event) =>
                      setWorkers(
                        workers.map((item, i) =>
                          i === index ? { ...item, note: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
              </li>
            );
          })}
        </ul>
        {addable.length > 0 && (
          <div className="team-add">
            <label>
              <span className="visually-hidden">Agent to add</span>
              <select value={adding} onChange={(event) => setAdding(event.target.value)}>
                <option value="">Add a worker…</option>
                {addable.map((config) => (
                  <option key={config.id} value={config.id}>
                    {config.name}
                  </option>
                ))}
              </select>
            </label>
            <Button
              variant="secondary"
              disabled={!adding}
              aria-label="Add worker"
              onClick={() => {
                setWorkers([...workers, { configId: adding, note: '' }]);
                setAdding('');
              }}
            >
              +
            </Button>
          </div>
        )}
      </fieldset>
      <label>
        Worker permission
        <select
          value={draft.permission}
          onChange={(event) =>
            setDraft({ ...draft, permission: event.target.value as AgentPermission })
          }
        >
          <option value="ask">{permissionLabel('ask')}</option>
          <option value="auto">{permissionLabel('auto')} (may be lowered per session)</option>
        </select>
      </label>
      <CapFields
        values={draft}
        limits={CAP_LIMITS}
        onChange={(caps) => setDraft({ ...draft, ...caps })}
      />
      <p className="fine">
        Parallel workers each get their own worktree. They share the runtime's rate limit.
      </p>
      <Button type="submit" variant="secondary" disabled={pending}>
        {pending ? 'Saving…' : 'Save team'}
      </Button>
      {status && <output className="fine block">{status}</output>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export const taskStatusLabel: Record<AgentTask['status'], string> = {
  queued: 'Starting',
  running: 'Working',
  awaiting: 'Waiting for your approval',
  reported: 'In review',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
};
export const taskDot: Record<AgentTask['status'], string> = {
  queued: 'working',
  running: 'working',
  awaiting: 'approval',
  reported: 'working',
  completed: 'idle-ok',
  failed: 'error',
  cancelled: 'new',
  interrupted: 'error',
};

function elapsed(since: string, now: number) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  if (Number.isNaN(seconds)) return '';
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return minutes ? `${minutes}m ${String(seconds % 60).padStart(2, '0')}s` : `${seconds}s`;
}

/** The latest step as a short phrase, in the words the work list uses. */
function stepLabel(step: NonNullable<AgentTask['latestActivity']>, root: string | null) {
  const text =
    step.kind === 'command'
      ? displayCommand(step.text)
      : step.kind === 'fileChange'
        ? step.text
            .split(', ')
            .map((path) => relativePath(path, root))
            .join(', ')
        : step.kind === 'reasoning'
          ? 'Thinking'
          : step.kind === 'assistant'
            ? 'Writing'
            : root
              ? step.text.replaceAll(`${root}/`, '')
              : step.text;
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > 80 ? `${one.slice(0, 79)}…` : one;
}

/** The latest step, or an honest note that nothing new has appeared for a while. */
function quietOrStep(task: AgentTask, now: number, root: string | null) {
  const step = task.latestActivity;
  if (!step) return null;
  const quiet = Math.floor((now - Date.parse(step.at)) / 1000);
  if (quiet > 20) return `No new steps for ${elapsed(step.at, now)}`;
  return stepLabel(step, root);
}

/** Which worker runs which task, one compact row each; the parent's poll keeps it current. */
export function AgentActivity({
  tasks,
  configs,
  openSession,
  root = null,
  now = Date.now(),
}: {
  tasks: AgentTask[];
  configs: AgentListing[];
  openSession: (sessionId: string) => void;
  root?: string | null;
  now?: number;
}) {
  return (
    <ul className="agent-activity" aria-label="Running agents">
      {tasks.map((task) => {
        const blocker = task.blockedBy && tasks.find((other) => other.id === task.blockedBy);
        const status = task.blockedBy
          ? `Waiting for ${blocker ? blocker.title : 'another task'}`
          : taskStatusLabel[task.status];
        return (
          <li key={task.id}>
            <span className={`session-dot ${taskDot[task.status]}`} aria-hidden="true" />
            <strong className="activity-agent">
              {configs.find((item) => item.id === task.configId)?.name ?? task.configId}
            </strong>
            <span className="activity-title">{task.title}</span>
            <span className="activity-meta">
              {[
                status,
                task.status === 'running' ? quietOrStep(task, now, root) : null,
                task.status === 'running' || task.status === 'awaiting'
                  ? elapsed(task.createdAt, now)
                  : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            <button
              type="button"
              className="quiet-action"
              onClick={() => openSession(task.workerSessionId)}
              aria-label={`Open worker session for ${task.title}`}
            >
              Open
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Task cards for a coordinator: one per delegated task. */
export function TaskBoard({
  tasks,
  configs,
  sessions,
  overlaps = [],
  openSession,
}: {
  tasks: AgentTask[];
  configs: AgentListing[];
  sessions: Session[];
  /** Files more than one task changed; advisory only. */
  overlaps?: TaskOverlap[];
  openSession: (sessionId: string, view?: 'diff') => void;
}) {
  if (!tasks.length)
    return (
      <section className="task-board" aria-label="Delegated tasks">
        <p className="fine">No tasks delegated yet.</p>
      </section>
    );
  return (
    <section className="task-board" aria-labelledby="task-board-heading">
      <header className="section-title">
        <h2 id="task-board-heading">Tasks</h2>
        <span className="count">{tasks.length}</span>
      </header>
      <ul className="task-cards">
        {tasks.map((task) => {
          const config = configs.find((item) => item.id === task.configId);
          const worker = sessions.find((item) => item.id === task.workerSessionId);
          const shared = overlaps.filter((overlap) =>
            overlap.tasks.some((item) => item.taskId === task.id),
          );
          return (
            <li key={task.id} className={`task-card ${task.status}`}>
              <header>
                <span className={`session-dot ${taskDot[task.status]}`} aria-hidden="true" />
                <strong>{task.title}</strong>
              </header>
              <p className="fine">
                {[
                  task.blockedBy
                    ? `Waiting for ${tasks.find((other) => other.id === task.blockedBy)?.title ?? 'another task'}`
                    : taskStatusLabel[task.status] +
                      (task.outcome && task.outcome !== 'succeeded' ? ` · ${task.outcome}` : ''),
                  task.contract ? 'contract' : null,
                  task.reviewOf ? 'review' : null,
                  config?.name ?? null,
                  `${task.turns} ${task.turns === 1 ? 'turn' : 'turns'}`,
                  task.baseRevision ? `from ${task.baseRevision.slice(0, 7)}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
              {task.openQuestion && (
                <p className="task-question">
                  <AgentGlyph name="alert" /> Asks: {task.openQuestion.body}
                </p>
              )}
              {task.summary ? (
                <p className="task-summary">{task.summary}</p>
              ) : (
                task.lastMessage && (
                  <p className="task-summary fine">
                    {task.lastMessage.kind}: {task.lastMessage.body}
                  </p>
                )
              )}
              {task.files.length > 0 && (
                <p className="fine mono task-files">{task.files.join(', ')}</p>
              )}
              {shared.length > 0 && (
                <p className="task-overlap fine">
                  <AgentGlyph name="alert" /> Also changed by another task:{' '}
                  <span className="mono">{shared.map((overlap) => overlap.file).join(', ')}</span>
                </p>
              )}
              <div className="task-links">
                <button
                  type="button"
                  className="quiet-action"
                  onClick={() => openSession(task.workerSessionId)}
                  aria-label={`Open worker session for ${task.title}`}
                >
                  Open {worker ? 'worker' : 'session'}
                </button>
                <button
                  type="button"
                  className="quiet-action"
                  onClick={() => openSession(task.workerSessionId, 'diff')}
                  aria-label={`Review the diff for ${task.title}`}
                >
                  Review diff
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Pending approvals and unanswered worker questions across a coordinator and its workers. */
export function NeedsYou({
  api,
  scope,
  root,
  openSession,
  title = 'Needs you',
}: {
  api: Api;
  scope: { sessionId: string } | { projectId: string };
  root: string | null;
  openSession: (sessionId: string) => void;
  title?: string;
}) {
  const key = 'sessionId' in scope ? scope.sessionId : scope.projectId;
  const client = useQueryClient();
  const needs = useQuery({
    queryKey: ['needs', key],
    queryFn: ({ signal }) => api.needs(scope, signal),
    refetchInterval: 2000,
  });
  const items: NeedsYouItem[] = needs.data?.items ?? [];
  if (!items.length) return null;
  return (
    <section className="needs-you" aria-labelledby={`needs-${key}`}>
      <header className="section-title">
        <h2 id={`needs-${key}`}>{title}</h2>
        <span className="count">{items.length}</span>
      </header>
      <ul>
        {items.map((item) => (
          <li
            key={
              item.kind === 'approval'
                ? item.item.id
                : item.kind === 'question'
                  ? item.messageId
                  : item.kind === 'memory'
                    ? item.memory.id
                    : `stalled-${item.sessionId}`
            }
          >
            <p className="fine">
              <button
                type="button"
                className="link-button"
                onClick={() => openSession(item.sessionId)}
              >
                {item.sessionTitle}
              </button>
            </p>
            {item.kind === 'approval' ? (
              <ApprovalCard
                item={item.item}
                root={root}
                decide={async (target, decision) => {
                  await api.decideAgent(item.sessionId, target.id, decision);
                  await needs.refetch();
                  // Task cards and sidebar dots come from workspace state.
                  void client.invalidateQueries({ queryKey: ['workspace'] });
                }}
              />
            ) : item.kind === 'memory' ? (
              <MemoryProposal
                api={api}
                memory={item.memory}
                onDone={async () => {
                  await needs.refetch();
                  void client.invalidateQueries({ queryKey: ['workspace'] });
                }}
              />
            ) : item.kind === 'stalled' ? (
              <div className="needs-question">
                <AgentGlyph name="alert" />
                <div>
                  <strong>The coordinator is stuck and paused</strong>
                  <p>
                    {item.wakes} wakes in a row without progress.
                    {item.next ? ` It would try next: ${item.next}` : ''}
                  </p>
                  <p className="fine">
                    Send it a message in its session to resume, with a new direction or a decision.
                  </p>
                </div>
              </div>
            ) : (
              <div className="needs-question">
                <AgentGlyph name="alert" />
                <div>
                  <strong>A worker asks its coordinator</strong>
                  <p>{item.body}</p>
                  <p className="fine">
                    The coordinator answers first. Reply in the coordinator session if it asks you.
                  </p>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A note a coordinator proposed for project memory: approve as is or edited, or reject. */
function MemoryProposal({
  api,
  memory,
  onDone,
}: {
  api: Api;
  memory: ProjectMemory;
  onDone: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(memory.body);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const act = async (action: () => Promise<unknown>) => {
    setPending(true);
    setError('');
    try {
      await action();
      await onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Request failed.');
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="needs-question">
      <AgentGlyph name="alert" />
      <div>
        <strong>The coordinator proposes a project memory note</strong>
        <label className="fine">
          New coordinators on this project will read it. Edit before approving if needed.
          <textarea
            value={draft}
            rows={3}
            maxLength={ORCHESTRATION_LIMITS.memoryNoteChars}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        <div className="approval-actions">
          <Button
            disabled={pending || !draft.trim()}
            onClick={() => void act(() => api.saveMemory(memory.projectId, memory.id, draft))}
          >
            Approve
          </Button>
          <Button
            variant="secondary"
            disabled={pending}
            onClick={() => void act(() => api.deleteMemory(memory.projectId, memory.id))}
          >
            Reject
          </Button>
        </div>
        {error && (
          <p className="fine error" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

/** A session's worktree: branch, read-only diff, merge commands and discard. */
export function WorktreePanel({
  api,
  sessionId,
  session,
  open,
  onToggle,
  onChange,
}: {
  api: Api;
  sessionId: string;
  session: AgentSession;
  open: boolean;
  onToggle: (open: boolean) => void;
  onChange: () => void;
}) {
  const worktree = session.worktree;
  const diff = useQuery({
    queryKey: ['diff', sessionId, session.status],
    queryFn: ({ signal }) => api.diff(sessionId, signal),
    enabled: open && !!worktree,
  });
  const overlaps = useQuery({
    queryKey: ['overlaps', sessionId, session.status],
    queryFn: ({ signal }) => api.overlaps(sessionId, signal),
    enabled: open && !!worktree && session.role === 'worker',
  });
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  if (!worktree) return null;
  const discard = async (force: boolean) => {
    setError('');
    try {
      await api.discardWorktree(sessionId, force);
      setConfirming(false);
      onChange();
    } catch (cause) {
      const text = message(cause);
      if (!force && text.includes('uncommitted')) setConfirming(true);
      else setError(text);
    }
  };
  const shared = overlaps.data?.overlaps ?? [];
  const data = diff.data;
  return (
    <details
      className="worktree-panel"
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
    >
      <summary>
        Changes · <span className="mono">{worktree.branch}</span>
        {worktree.status === 'discarded' ? ' · discarded' : ''}
      </summary>
      {worktree.status === 'discarded' ? (
        <p className="fine">
          The worktree was removed. Branch <span className="mono">{worktree.branch}</span> is kept.
        </p>
      ) : diff.isPending ? (
        <p className="fine">Loading diff…</p>
      ) : diff.isError ? (
        <p className="error">{message(diff.error)}</p>
      ) : (
        data && (
          <>
            <p className="fine">
              Worktree <span className="mono">{data.worktreePath}</span> from{' '}
              <span className="mono">{data.baseRevision.slice(0, 12)}</span>. Nothing is merged or
              pushed automatically.
            </p>
            {data.stat ? <pre className="agent-output">{data.stat}</pre> : null}
            {data.untracked.length > 0 && (
              <p className="fine">
                New files: <span className="mono">{data.untracked.join(', ')}</span>
              </p>
            )}
            {data.diff ? (
              <Diff text={data.diff} />
            ) : (
              !data.untracked.length && <p className="fine">No changes yet.</p>
            )}
            {data.truncated && <p className="fine">Diff truncated.</p>}
            {shared.length > 0 && (
              <div className="task-overlap">
                <h3>Also changed by other tasks</h3>
                <ul className="fine">
                  {shared.map((overlap) => (
                    <li key={overlap.file}>
                      <span className="mono">{overlap.file}</span>:{' '}
                      {overlap.tasks
                        .filter((item) => item.workerSessionId !== sessionId)
                        .map((item) => item.title)
                        .join(', ')}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <h3>Merge by hand</h3>
            <pre className="agent-output merge-commands">{data.mergeCommands.join('\n')}</pre>
            <div className="actions">
              <Button variant="secondary" onClick={() => void diff.refetch()}>
                Refresh diff
              </Button>
              {confirming ? (
                <>
                  <span className="fine">Uncommitted changes will be lost.</span>
                  <Button variant="danger" onClick={() => void discard(true)}>
                    Discard anyway
                  </Button>
                  <Button variant="secondary" onClick={() => setConfirming(false)}>
                    Keep
                  </Button>
                </>
              ) : (
                <Button
                  variant="secondary"
                  disabled={session.status !== 'idle'}
                  onClick={() => void discard(false)}
                >
                  Discard worktree
                </Button>
              )}
            </div>
          </>
        )
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </details>
  );
}
