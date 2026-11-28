import type {
  AgentPermission,
  AgentRuntime,
  AgentRuntimeStatus,
  AgentSummary,
  AgentTask,
  ChatConversation,
  Project,
  Run,
  Session,
  WorkspaceState,
} from '@ai-workspace/shared';
import { type ReactNode, useRef, useState } from 'react';
import { AgentComposer, AgentGlyph, permissionLabel, runtimeLabel } from './agent';
import {
  agentSettingsFor,
  ModelChip,
  type ModelChoice,
  rememberCoordinator,
  rememberedCoordinator,
  rememberedSingle,
  rememberSingle,
} from './orchestration';
import {
  AgentUsageRows,
  agentNamer,
  projectUsage,
  type UsageRange,
  UsageSection,
  usageByAgent,
} from './usage';
import { useDismissDetails } from './use-dismiss';

function roleLabel(state: WorkspaceState, sessionId: string) {
  const role = state.agents?.find((item) => item.sessionId === sessionId)?.role;
  return role === 'coordinator' ? 'Coordinator' : role === 'worker' ? 'Worker' : null;
}

import { approvalBlockReason } from './api';

/** Worker sessions follow their coordinator, one level deep; orphans stay at the top level. */
export function nestSessions(sessions: Session[]): { session: Session; depth: number }[] {
  const ids = new Set(sessions.map((item) => item.id));
  const children = new Map<string, Session[]>();
  for (const item of sessions)
    if (item.parentSessionId && ids.has(item.parentSessionId))
      children.set(item.parentSessionId, [...(children.get(item.parentSessionId) ?? []), item]);
  return sessions
    .filter((item) => !item.parentSessionId || !ids.has(item.parentSessionId))
    .flatMap((item) => [
      { session: item, depth: 0 },
      ...(children.get(item.id) ?? []).map((child) => ({ session: child, depth: 1 })),
    ]);
}

export function relativeTime(value: string | null, now: number) {
  if (!value) return '';
  const seconds = Math.round((now - Date.parse(value)) / 1000);
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 45) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  if (seconds < 7 * 86_400) return `${Math.round(seconds / 86_400)}d ago`;
  return new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
const latest = (...values: (string | null | undefined)[]) =>
  values
    .filter((value): value is string => !!value)
    .sort()
    .at(-1) ?? null;

export type SessionState = 'working' | 'approval' | 'error' | 'idle' | 'new';
export interface SessionOverview {
  session: Session;
  state: SessionState;
  label: string;
  runtime: AgentRuntime | null;
  turns: number;
  approvals: number;
  lastActivityAt: string;
}
export function describeSessions(
  state: WorkspaceState,
  sessions: Session[],
  now: number,
): SessionOverview[] {
  const active = new Set<Run['status']>(['created', 'running', 'cancelPending']);
  return sessions
    .map((session) => {
      const agent: AgentSummary | undefined = state.agents?.find(
        (item) => item.sessionId === session.id,
      );
      const runs = state.runs.filter((run) => run.sessionId === session.id);
      const run = runs.at(-1);
      const exact = state.approvals.filter(
        (approval) =>
          runs.some((item) => item.id === approval.runId) &&
          !approvalBlockReason(approval, state.runs, now),
      ).length;
      const approvals = (agent?.pendingApprovals ?? 0) + exact;
      const working = agent?.status === 'running' || (run ? active.has(run.status) : false);
      const sessionState: SessionState =
        approvals > 0 || agent?.status === 'awaiting'
          ? 'approval'
          : working
            ? 'working'
            : agent?.lastError || run?.status === 'failed'
              ? 'error'
              : agent?.turns || runs.length
                ? 'idle'
                : 'new';
      const label =
        sessionState === 'approval'
          ? 'Needs approval'
          : sessionState === 'working'
            ? 'Working'
            : sessionState === 'error'
              ? agent?.lastError?.includes('restarted')
                ? 'Interrupted'
                : 'Last turn failed'
              : sessionState === 'new'
                ? 'Not started'
                : '';
      return {
        session,
        state: sessionState,
        label,
        runtime: agent?.runtime ?? run?.runtime ?? null,
        turns: (agent?.turns ?? 0) + runs.length,
        approvals,
        lastActivityAt:
          latest(session.createdAt, agent?.lastActivityAt, run?.createdAt) ?? session.createdAt,
      };
    })
    .sort((a, b) => {
      const rank = (item: SessionOverview) =>
        item.state === 'approval' ? 0 : item.state === 'working' ? 1 : 2;
      return rank(a) - rank(b) || b.lastActivityAt.localeCompare(a.lastActivityAt);
    });
}

export interface SessionGroup {
  item: SessionOverview;
  workers: SessionOverview[];
  summary: WorkerSummary | null;
}
export interface WorkerSummary {
  workers: number;
  needsYou: number;
  active: number;
  done: number;
}
const FINAL_TASK: AgentTask['status'][] = ['completed', 'failed', 'cancelled', 'interrupted'];
/** Counts a coordinator's workers; one that waits on an approval or question counts as needing you. */
export function summarizeWorkers(tasks: AgentTask[], workers: SessionOverview[]): WorkerSummary {
  const states = new Map(workers.map((item) => [item.session.id, item.state]));
  const ids = new Set([
    ...workers.map((item) => item.session.id),
    ...tasks.map((t) => t.workerSessionId),
  ]);
  let needsYou = 0;
  let active = 0;
  let done = 0;
  for (const id of ids) {
    const task = tasks.find((item) => item.workerSessionId === id);
    if (states.get(id) === 'approval' || task?.status === 'awaiting') needsYou += 1;
    else if (task ? FINAL_TASK.includes(task.status) : states.get(id) !== 'working') done += 1;
    else active += 1;
  }
  return { workers: ids.size, needsYou, active, done };
}
export function workerSummaryLabel(summary: WorkerSummary) {
  return [
    `${summary.workers} ${summary.workers === 1 ? 'worker' : 'workers'}`,
    summary.needsYou
      ? `${summary.needsYou} ${summary.needsYou === 1 ? 'needs' : 'need'} you`
      : null,
    summary.active ? `${summary.active} working` : null,
    summary.done ? `${summary.done} done` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}
/** Workers follow their coordinator; the overview's attention order is kept for top-level rows. */
export function groupSessions(state: WorkspaceState, overview: SessionOverview[]): SessionGroup[] {
  const ids = new Set(overview.map((item) => item.session.id));
  const children = new Map<string, SessionOverview[]>();
  for (const item of overview) {
    const parent = item.session.parentSessionId;
    if (parent && ids.has(parent)) children.set(parent, [...(children.get(parent) ?? []), item]);
  }
  return overview
    .filter((item) => !item.session.parentSessionId || !ids.has(item.session.parentSessionId))
    .map((item) => {
      const workers = children.get(item.session.id) ?? [];
      const tasks = (state.tasks ?? []).filter(
        (task) => task.coordinatorSessionId === item.session.id,
      );
      const coordinator = roleLabel(state, item.session.id) === 'Coordinator';
      return {
        item,
        workers,
        summary: coordinator || workers.length ? summarizeWorkers(tasks, workers) : null,
      };
    });
}
/** Why multi-agent work cannot start here, or null when it can. */
export function multiAgentBlockReason(project: Project, state: WorkspaceState): string | null {
  if (!project.path) return 'Multi-agent needs a Git repository directory.';
  // The coordinator is built in; it needs at least one usable worker to delegate to.
  if (!(state.agentConfigs ?? []).some((item) => item.status === 'ok'))
    return 'Add an agent to the library first.';
  return null;
}

const activityLabels: Record<string, string> = {
  'project.created': 'Project created',
  'project.updated': 'Project settings updated',
  'session.created': 'Session created',
  'agent.turn.started': 'Started a turn',
  'agent.turn.completed': 'Finished a turn',
  'agent.turn.interrupted': 'Stopped a turn',
  'agent.turn.failed': 'A turn failed',
  'agent.approval.requested': 'Asked for approval',
};
export function projectActivity(state: WorkspaceState, project: Project, limit = 8) {
  const sessions = new Map(
    state.sessions.filter((item) => item.projectId === project.id).map((item) => [item.id, item]),
  );
  const runs = new Map(
    state.runs.filter((run) => sessions.has(run.sessionId)).map((run) => [run.id, run]),
  );
  return state.activity
    .filter(
      (item) =>
        item.data.projectId === project.id ||
        (typeof item.data.sessionId === 'string' && sessions.has(item.data.sessionId)) ||
        (item.runId !== null && runs.has(item.runId)),
    )
    .slice(-limit)
    .reverse()
    .map((item) => {
      const sessionId =
        typeof item.data.sessionId === 'string'
          ? item.data.sessionId
          : item.runId
            ? runs.get(item.runId)?.sessionId
            : undefined;
      const fallback = item.type.replace(/[._-]/g, ' ');
      return {
        id: item.id,
        label: activityLabels[item.type] ?? fallback.charAt(0).toUpperCase() + fallback.slice(1),
        session: sessionId ? sessions.get(sessionId) : undefined,
        createdAt: item.createdAt,
      };
    });
}

function StatusDot({ state }: { state: SessionState }) {
  return <span className={`session-dot ${state}`} aria-hidden="true" />;
}

function SessionRow({
  item,
  state,
  now,
  openSession,
  meta,
}: {
  item: SessionOverview;
  state: WorkspaceState;
  now: number;
  openSession: (id: string) => void;
  meta?: string;
}) {
  const detail =
    meta ??
    [
      item.label,
      roleLabel(state, item.session.id),
      item.turns ? `${item.turns} ${item.turns === 1 ? 'turn' : 'turns'}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
  return (
    <button type="button" onClick={() => openSession(item.session.id)}>
      <StatusDot state={item.state} />
      <span className="session-row-main">
        <span className="session-row-title">{item.session.title}</span>
        <span className="session-row-meta">
          {item.runtime && (
            <span className="runtime-mark" data-runtime={item.runtime}>
              {runtimeLabel(item.runtime)}
            </span>
          )}
          {item.runtime && detail ? ' · ' : ''}
          {detail}
        </span>
      </span>
      <time dateTime={item.lastActivityAt} title={new Date(item.lastActivityAt).toLocaleString()}>
        {relativeTime(item.lastActivityAt, now)}
      </time>
    </button>
  );
}

function Card({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const id = `card-${title.toLowerCase().replace(/\W+/g, '-')}`;
  return (
    <section className="side-card" aria-labelledby={id}>
      <header>
        <h2 id={id}>{title}</h2>
        {action}
      </header>
      {children}
    </section>
  );
}

export function ProjectOverview({
  project,
  state,
  chats,
  now,
  runtimes,
  locked,
  actions,
  startSession,
  newChat,
  chatUnavailableReason,
  openSession,
  openChat,
  openSettings,
  openApprovals,
  openActivity,
  openDirectory,
  startCoordinated,
  needs,
  api,
}: {
  /** Starts a multi-agent session; the message is the first chat turn to its coordinator. */
  startCoordinated?: (
    text: string,
    workerConfigIds: string[],
    permission: AgentPermission,
    coordinator: ModelChoice,
  ) => Promise<void>;
  /** For the coordinator's model list; without it the coordinator runs on Claude Code defaults. */
  api?: Parameters<typeof ModelChip>[0]['api'];
  /** Pending approvals and questions across the project's sessions. */
  needs?: ReactNode;
  project: Project;
  state: WorkspaceState;
  chats: ChatConversation[];
  now: number;
  runtimes: AgentRuntimeStatus[] | undefined;
  locked: boolean;
  actions: ReactNode;
  startSession: (
    prompt: string | null,
    choice: ModelChoice,
    permission: AgentPermission,
  ) => Promise<void>;
  newChat?: () => Promise<void>;
  chatUnavailableReason: string;
  openSession: (id: string) => void;
  openChat: (id: string) => void;
  openSettings: () => void;
  openApprovals: () => void;
  openActivity: () => void;
  /** Shows the project directory in the workstation file manager. */
  openDirectory?: () => Promise<void>;
}) {
  const sessions = state.sessions.filter((item) => item.projectId === project.id);
  const overview = describeSessions(state, sessions, now);
  const activity = projectActivity(state, project);
  const firstAvailable = runtimes?.find((item) => item.available)?.runtime ?? 'codex';
  const [draft, setDraft] = useState('');
  const [singleChoice, setSingleChoice] = useState<ModelChoice | null>(rememberedSingle);
  const offered = (candidate: AgentRuntime) =>
    runtimes?.find((item) => item.runtime === candidate)?.available !== false;
  // A remembered runtime that has since gone away falls back to one that works.
  const single: ModelChoice =
    singleChoice && offered(singleChoice.runtime)
      ? singleChoice
      : { runtime: firstAvailable, model: '', effort: '' };
  const pickSingle = (choice: ModelChoice) => {
    setSingleChoice(choice);
    rememberSingle(choice);
  };
  const configs = state.agentConfigs ?? [];
  const [permission, setPermission] = useState<AgentPermission>('ask');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [chatPending, setChatPending] = useState(false);
  const [mode, setMode] = useState<'single' | 'multi'>('single');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [folderError, setFolderError] = useState('');
  const [usageRange, setUsageRange] = useState<UsageRange>('7d');
  const usageRows = projectUsage(state, project);
  const agentUsage = usageByAgent(usageRows, usageRange, now, agentNamer(state));
  const groups = groupSessions(state, overview);
  const multiBlocked = startCoordinated ? multiAgentBlockReason(project, state) : 'Unavailable.';
  const multi = mode === 'multi' && !multiBlocked;
  const teamSettings = agentSettingsFor(project, state.projectAgentSettings);
  // An empty team allows every usable agent, as in the engine.
  const allowedWorkers = configs.filter(
    (item) =>
      item.status === 'ok' &&
      (!teamSettings.workers.length ||
        teamSettings.workers.some((member) => member.configId === item.id)),
  );
  const [workerChoice, setWorkers] = useState<string[] | null>(null);
  const [coordinator, setCoordinator] = useState<ModelChoice>(rememberedCoordinator);
  const workersMenu = useRef<HTMLDetailsElement>(null);
  useDismissDetails(workersMenu);
  const workers = (workerChoice ?? allowedWorkers.map((item) => item.id)).filter((id) =>
    allowedWorkers.some((item) => item.id === id),
  );
  const startMulti = async () => {
    if (!startCoordinated) return;
    setStarting(true);
    setError('');
    try {
      await startCoordinated(draft.trim(), workers, permission, coordinator);
      rememberCoordinator(coordinator);
      setDraft('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not start the session.');
    } finally {
      setStarting(false);
    }
  };
  const copyPath = () => {
    void navigator.clipboard?.writeText(project.path ?? '').then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  const approvals = overview.reduce((sum, item) => sum + item.approvals, 0);
  const waiting = overview.find((item) => item.state === 'approval');
  const turns = overview.reduce((sum, item) => sum + item.turns, 0);
  const lastActive = overview[0] ? latest(...overview.map((item) => item.lastActivityAt)) : null;
  const instructions = project.instructions.trim();
  const start = async (prompt: string | null) => {
    setStarting(true);
    setError('');
    try {
      await startSession(prompt, single, permission);
      setDraft('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not start the session.');
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="project-overview">
      <header className="project-header">
        <div className="project-identity">
          <h1 id="session-heading">{project.name}</h1>
          {project.path ? (
            <div className="project-folder">
              <AgentGlyph name="folder" />
              <span className="mono" title={project.path}>
                {project.path}
              </span>
              <button
                type="button"
                className="quiet-action"
                aria-label="Copy directory path"
                onClick={copyPath}
              >
                <AgentGlyph name={copied ? 'check' : 'copy'} />
              </button>
              {openDirectory && (
                <button
                  type="button"
                  className="quiet-action"
                  onClick={() => {
                    setFolderError('');
                    openDirectory().catch((cause) =>
                      setFolderError(
                        cause instanceof Error ? cause.message : 'Could not open the folder.',
                      ),
                    );
                  }}
                >
                  Open folder
                </button>
              )}
            </div>
          ) : (
            <p className="project-folder muted">
              No directory · sessions use a scratch folder
              <button type="button" className="quiet-action" onClick={openSettings}>
                Attach
              </button>
            </p>
          )}
          {folderError && (
            <p role="alert" className="error">
              {folderError}
            </p>
          )}
        </div>
        {actions}
      </header>

      <div className="project-main">
        {approvals > 0 && (
          <div className="attention-banner">
            <AgentGlyph name="alert" />
            <p>
              <strong>
                {approvals} {approvals === 1 ? 'request is' : 'requests are'} waiting for you
              </strong>
              <span className="muted"> in {waiting?.session.title ?? 'this project'}</span>
            </p>
            <button
              type="button"
              className="button button-secondary"
              onClick={() =>
                waiting &&
                (state.agents?.find((item) => item.sessionId === waiting.session.id)
                  ?.pendingApprovals ?? 0) > 0
                  ? openSession(waiting.session.id)
                  : openApprovals()
              }
            >
              Review
            </button>
          </div>
        )}

        <section className="project-start" aria-labelledby="start-heading">
          <h2 id="start-heading" className="visually-hidden">
            Start a session
          </h2>
          <AgentComposer
            id="project-start-input"
            label="Start a new session"
            value={draft}
            onChange={setDraft}
            onSubmit={() => void (multi ? startMulti() : start(draft.trim()))}
            agentChip={
              multi ? (
                <>
                  {api && (
                    <ModelChip
                      name="Coordinator"
                      api={api}
                      value={coordinator}
                      onChange={setCoordinator}
                      runtimes={runtimes}
                      disabled={locked || starting}
                    />
                  )}
                  <details
                    className="composer-chip composer-popover workers-chip"
                    name="composer-popover"
                    ref={workersMenu}
                  >
                    <summary>
                      {workers.length === allowedWorkers.length
                        ? `All workers (${workers.length})`
                        : `${workers.length} of ${allowedWorkers.length} workers`}
                    </summary>
                    <fieldset className="composer-popover-panel">
                      <legend className="visually-hidden">Workers the coordinator may use</legend>
                      {allowedWorkers.map((item) => (
                        <label key={item.id}>
                          <input
                            type="checkbox"
                            checked={workers.includes(item.id)}
                            disabled={workers.length === 1 && workers.includes(item.id)}
                            onChange={(event) =>
                              setWorkers(
                                event.target.checked
                                  ? [...workers, item.id]
                                  : workers.filter((id) => id !== item.id),
                              )
                            }
                          />
                          <span>{item.name}</span>
                          <span
                            className="runtime-mark"
                            data-runtime={item.runtime}
                            aria-hidden="true"
                          >
                            {runtimeLabel(item.runtime)}
                          </span>
                        </label>
                      ))}
                    </fieldset>
                  </details>
                </>
              ) : api ? (
                <ModelChip
                  unlockedHint="The session starts on this runtime"
                  api={api}
                  value={single}
                  onChange={pickSingle}
                  runtimes={runtimes}
                  disabled={locked || starting}
                />
              ) : undefined
            }
            autoUnavailable={
              multi && teamSettings.permission !== 'auto'
                ? 'Allow Auto-edit for workers in project settings first'
                : undefined
            }
            running={false}
            disabled={locked || starting}
            runtime={single.runtime}
            onRuntime={() => {}}
            runtimeLocked={false}
            permission={permission}
            onPermission={setPermission}
            runtimes={runtimes}
            placeholder={
              multi
                ? `Message the coordinator; it splits the work across workers in ${project.name}…`
                : `Describe a task to start a new session in ${project.name}…`
            }
          />
          <div className="project-start-footer">
            <fieldset className="mode-toggle">
              <legend className="visually-hidden">Agents</legend>
              <label>
                <input
                  type="radio"
                  name="start-mode"
                  checked={!multi}
                  onChange={() => setMode('single')}
                />
                <span>Single agent</span>
              </label>
              <label title={multiBlocked ?? undefined}>
                <input
                  type="radio"
                  name="start-mode"
                  checked={multi}
                  disabled={!!multiBlocked}
                  onChange={() => {
                    setMode('multi');
                    if (teamSettings.permission !== 'auto') setPermission('ask');
                  }}
                />
                <span>Multi-agent</span>
              </label>
            </fieldset>
            <p className="fine">
              {starting
                ? 'Starting…'
                : multiBlocked && mode === 'single'
                  ? multiBlocked
                  : multi
                    ? 'Enter starts the coordinator and opens its chat. Each worker gets its own worktree.'
                    : 'Enter starts a session and opens it. The first message names it.'}
            </p>
            {!multi && (
              <span className="project-start-actions">
                <button
                  type="button"
                  className="quiet-action"
                  disabled={locked || starting}
                  onClick={() => void start(null)}
                >
                  <AgentGlyph name="plus" />
                  <span>New session</span>
                </button>
              </span>
            )}
          </div>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </section>

        {needs}

        <section className="overview-section" aria-labelledby="project-tokens-heading">
          <header className="section-title">
            <h2 id="project-tokens-heading">Tokens</h2>
          </header>
          <UsageSection rows={usageRows} range={usageRange} onRange={setUsageRange} now={now} />
        </section>

        <section className="overview-section" aria-labelledby="project-sessions-heading">
          <header className="section-title">
            <h2 id="project-sessions-heading">Sessions</h2>
            <span className="count">{sessions.length}</span>
          </header>
          {groups.length ? (
            <ul className="session-rows overview-sessions">
              {groups.map(({ item, workers, summary }) => {
                const open =
                  expanded[item.session.id] ??
                  (summary ? summary.active + summary.needsYou > 0 : false);
                return (
                  <li key={item.session.id} className={summary ? 'coordinator-row' : undefined}>
                    <SessionRow
                      item={item}
                      state={state}
                      now={now}
                      openSession={openSession}
                      meta={
                        summary
                          ? [item.label, 'Coordinator', workerSummaryLabel(summary)]
                              .filter(Boolean)
                              .join(' · ')
                          : undefined
                      }
                    />
                    {workers.length > 0 && (
                      <>
                        <button
                          type="button"
                          className="workers-toggle"
                          aria-expanded={open}
                          onClick={() =>
                            setExpanded((current) => ({ ...current, [item.session.id]: !open }))
                          }
                        >
                          {open ? 'Hide workers' : `Show ${workers.length} workers`}
                        </button>
                        {open && (
                          <ul className="worker-rows">
                            {workers.map((worker) => (
                              <li key={worker.session.id}>
                                <SessionRow
                                  item={worker}
                                  state={state}
                                  now={now}
                                  openSession={openSession}
                                />
                              </li>
                            ))}
                          </ul>
                        )}
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="empty">No sessions yet. Describe a task above to start one.</p>
          )}
        </section>

        <section className="overview-section" aria-labelledby="project-chats-heading">
          <header className="section-title">
            <h2 id="project-chats-heading">Chats</h2>
            <button
              type="button"
              className="quiet-action"
              disabled={!newChat || chatPending || locked}
              title={newChat ? undefined : chatUnavailableReason}
              onClick={async () => {
                if (!newChat) return;
                setChatPending(true);
                try {
                  await newChat();
                } finally {
                  setChatPending(false);
                }
              }}
            >
              <AgentGlyph name="plus" />
              <span>{chatPending ? 'Creating…' : 'New chat in project'}</span>
            </button>
          </header>
          {chats.length ? (
            <ul className="session-rows compact">
              {chats.map((chat) => (
                <li key={chat.id}>
                  <button type="button" onClick={() => openChat(chat.id)}>
                    <span className="session-row-main">
                      <span className="session-row-title">{chat.title}</span>
                      <span className="session-row-meta">
                        Chat · {chat.modelId} · Read-only tools
                      </span>
                    </span>
                    <time dateTime={chat.updatedAt}>{relativeTime(chat.updatedAt, now)}</time>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty compact">
              {newChat ? 'No chats in this project yet.' : `No chats yet. ${chatUnavailableReason}`}
            </p>
          )}
        </section>

        <section className="overview-section" aria-labelledby="project-activity-heading">
          <header className="section-title">
            <h2 id="project-activity-heading">Recent activity</h2>
            <a
              className="quiet-action"
              href="/activity"
              onClick={(event) => {
                if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                  event.preventDefault();
                  openActivity();
                }
              }}
            >
              View all
            </a>
          </header>
          {activity.length ? (
            <ol className="activity-rows">
              {activity.map((item) => (
                <li key={item.id}>
                  <span>
                    {item.label}
                    {item.session && (
                      <>
                        {' · '}
                        <button
                          type="button"
                          className="link-button"
                          onClick={() => openSession(item.session?.id ?? '')}
                        >
                          {item.session.title}
                        </button>
                      </>
                    )}
                  </span>
                  <time dateTime={item.createdAt} title={new Date(item.createdAt).toLocaleString()}>
                    {relativeTime(item.createdAt, now)}
                  </time>
                </li>
              ))}
            </ol>
          ) : (
            <p className="empty compact">Nothing has happened in this project yet.</p>
          )}
        </section>
      </div>

      <aside className="project-side" aria-label="Project context">
        {agentUsage.length > 0 && (
          <Card title="Tokens by agent" action={<span className="fine">{usageRange}</span>}>
            <AgentUsageRows items={agentUsage} />
          </Card>
        )}
        <Card
          title="Instructions"
          action={
            <button type="button" className="quiet-action" onClick={openSettings}>
              {instructions ? 'Edit' : 'Add'}
            </button>
          }
        >
          {instructions ? (
            <p className="instructions-preview">{instructions}</p>
          ) : (
            <p className="fine">
              None yet. Instructions are sent with every turn in this project, alongside the
              repository's own AGENTS.md or CLAUDE.md.
            </p>
          )}
        </Card>
        <Card title="Runtimes">
          <ul className="runtime-list">
            {(['codex', 'claude', 'opencode'] as const).map((item) => {
              const status = runtimes?.find((entry) => entry.runtime === item);
              return (
                <li key={item}>
                  <span className="runtime-mark" data-runtime={item}>
                    {runtimeLabel(item)}
                    {status?.version ? ` ${status.version}` : ''}
                  </span>
                  <span
                    className={`runtime-state ${status && !status.available ? 'unavailable' : ''}`}
                  >
                    {status ? (status.available ? 'Available' : 'Unavailable') : 'Checking…'}
                  </span>
                  {status && <span className="fine">{status.detail}</span>}
                </li>
              );
            })}
          </ul>
          <p className="fine">
            {permissionLabel('ask')}: edits and commands wait for your approval.{' '}
            {permissionLabel('auto')}: edits inside the directory run without asking.
          </p>
        </Card>
        <Card title="Details">
          <dl className="detail-grid">
            <dt>Created</dt>
            <dd>
              {new Date(project.createdAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}
            </dd>
            <dt>Sessions</dt>
            <dd>{sessions.length}</dd>
            <dt>Turns</dt>
            <dd>{turns}</dd>
            <dt>Last active</dt>
            <dd>{lastActive ? relativeTime(lastActive, now) : '—'}</dd>
          </dl>
        </Card>
      </aside>
    </div>
  );
}
