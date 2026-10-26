import type {
  AgentConfig,
  AgentListing,
  AgentPermission,
  AgentRuntime,
  AgentRuntimeStatus,
  AgentSession,
  AgentTask,
  NeedsYouItem,
  Project,
  ProjectAgentSettings,
  RuntimeModel,
  Session,
  TaskOverlap,
  TeamMember,
} from '@ai-workspace/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { AgentGlyph, ApprovalCard, Diff, permissionLabel, runtimeLabel } from './agent';
import type { createApi } from './api';
import { Button } from './button';
import { Modal } from './modal';

type Api = ReturnType<typeof createApi>;
const message = (error: unknown) => (error instanceof Error ? error.message : 'Request failed.');
const EFFORTS = ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const DEFAULT_CAPS = { maxActiveWorkers: 3, maxTasks: 8, maxTurnsPerTask: 20 };
const CAP_LIMITS = { maxActiveWorkers: 6, maxTasks: 64, maxTurnsPerTask: 200 };

/** Settings for a project that never saved any; mirrors the engine's defaults. */
export function agentSettingsFor(
  project: Project,
  saved: ProjectAgentSettings[] | undefined,
): ProjectAgentSettings {
  return (
    saved?.find((item) => item.projectId === project.id) ?? {
      projectId: project.id,
      coordinator: null,
      workers: [],
      defaultWorkerConfigId: null,
      permission: 'ask',
      ...DEFAULT_CAPS,
      updatedAt: null,
    }
  );
}
export function describeConfig(config: Pick<AgentListing, 'runtime' | 'model' | 'effort'>) {
  return [runtimeLabel(config.runtime), config.model || 'default model', config.effort || null]
    .filter(Boolean)
    .join(' · ');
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
  'name' | 'description' | 'runtime' | 'model' | 'effort' | 'prompt'
> & { id?: string; sha256?: string | null };
const blankAgent: AgentDraft = {
  name: '',
  description: '',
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
      <ul className="agent-cards">
        {agents.map((agent) => (
          <li key={agent.id} className={`agent-card ${agent.status}`}>
            <button
              type="button"
              className="agent-card-button"
              onClick={() => setEditing(agent.id)}
              aria-label={`Edit ${agent.name}`}
            >
              <strong>{agent.name}</strong>
              <span className="fine block">
                {agent.status === 'ok'
                  ? describeConfig(agent)
                  : agent.status === 'missing'
                    ? 'File removed'
                    : 'Invalid file'}
              </span>
              {agent.status === 'invalid' ? (
                <span className="agent-card-error block">{agent.error}</span>
              ) : (
                agent.description && (
                  <span className="agent-card-description block">{agent.description}</span>
                )
              )}
              <span className="fine block mono">{agent.id}.md</span>
              <span className="fine block">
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
            <span aria-hidden="true" className="agent-card-plus">
              +
            </span>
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
function ModelFields({
  api,
  draft,
  disabled,
  onChange,
}: {
  api: Api;
  draft: AgentDraft;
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
          placeholder="What it is for. Coordinators pick workers by this."
          onChange={(event) => setDraft({ ...draft, description: event.target.value })}
        />
      </label>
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
        Role, tools and permission are not part of an agent: the project's team decides the role,
        and the project's settings decide permission.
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
  values: { maxActiveWorkers: number; maxTasks: number; maxTurnsPerTask: number };
  limits: { maxActiveWorkers: number; maxTasks: number; maxTurnsPerTask: number };
  onChange: (values: {
    maxActiveWorkers: number;
    maxTasks: number;
    maxTurnsPerTask: number;
  }) => void;
}) {
  const field = (key: keyof typeof values, label: string) => (
    <label>
      {label}
      <input
        type="number"
        min={1}
        max={limits[key]}
        value={values[key]}
        onChange={(event) =>
          onChange({
            ...values,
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
        Pick agents from the shared library. New sessions start with the default worker; each
        multi-agent session copies this team when it starts and delegates to its workers, each in
        its own Git worktree.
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
        Coordinator
        <select
          value={draft.coordinator?.configId ?? ''}
          onChange={(event) =>
            setDraft({
              ...draft,
              coordinator: event.target.value
                ? { configId: event.target.value, note: draft.coordinator?.note ?? '' }
                : null,
            })
          }
        >
          <option value="">First Claude Code agent</option>
          {draft.coordinator && !usable.some((c) => c.id === draft.coordinator?.configId) && (
            <option value={draft.coordinator.configId}>{label(draft.coordinator.configId)}</option>
          )}
          {usable.map((config) => (
            <option key={config.id} value={config.id}>
              {config.name}
            </option>
          ))}
        </select>
      </label>
      {draft.coordinator && (
        <label>
          Note for the coordinator
          <textarea
            rows={2}
            maxLength={2000}
            value={draft.coordinator.note}
            placeholder="Project-specific additions to its prompt"
            onChange={(event) =>
              setDraft({
                ...draft,
                coordinator: draft.coordinator && {
                  ...draft.coordinator,
                  note: event.target.value,
                },
              })
            }
          />
        </label>
      )}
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
                    <span aria-hidden="true">×</span>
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

const taskStatusLabel: Record<AgentTask['status'], string> = {
  queued: 'Starting',
  running: 'Working',
  awaiting: 'Waiting for your approval',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
};
const taskDot: Record<AgentTask['status'], string> = {
  queued: 'working',
  running: 'working',
  awaiting: 'approval',
  completed: 'idle-ok',
  failed: 'error',
  cancelled: 'new',
  interrupted: 'error',
};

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
                  taskStatusLabel[task.status] +
                    (task.outcome && task.outcome !== 'succeeded' ? ` · ${task.outcome}` : ''),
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
          <li key={item.kind === 'approval' ? item.item.id : item.messageId}>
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
