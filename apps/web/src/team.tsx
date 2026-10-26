/**
 * The project's agent team as a diagram: the coordinator, its workers and their delegated tasks.
 * Three layouts (Star, Solar, Lanes) edit the project's default team and show a coordinated
 * session's tasks live; a compact card summarises a session's own team in its details.
 */
import type {
  AgentListing,
  AgentRuntime,
  AgentSession,
  AgentTask,
  NeedsYouItem,
  Project,
  ProjectAgentSettings,
  TaskOverlap,
  WorkspaceState,
} from '@ai-workspace/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type DragEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { createApi } from './api';
import { Button } from './button';
import { Modal } from './modal';
import { agentSettingsFor, TaskBoard } from './orchestration';
import './team.css';

type Api = ReturnType<typeof createApi>;
const message = (error: unknown) => (error instanceof Error ? error.message : 'Request failed.');

type Runtime = AgentRuntime;
type Agent = AgentListing;
type Team = Omit<ProjectAgentSettings, 'projectId' | 'updatedAt'>;
type TaskStatus = AgentTask['status'];
/** A delegated task as the diagram shows it, with its pending approval when it has one. */
interface Task {
  id: string;
  configId: string;
  workerSessionId: string;
  title: string;
  status: TaskStatus;
  turns: number;
  files: string[];
  branch: string | null;
  lastMessage: AgentTask['lastMessage'];
  openQuestion: string | null;
  /** The command or edit waiting for approval, and its item for deciding it. */
  approval: string | null;
  approvalItemId: string | null;
  summary: string | null;
}
interface Pulse {
  id: number;
  taskId: string;
  dir: 'up' | 'down';
}
type Selection =
  | { kind: 'library'; id: string }
  | { kind: 'member'; id: string }
  | { kind: 'task'; id: string }
  | { kind: 'coordinator' }
  | { kind: 'caps' }
  | { kind: 'you' }
  | null;

const FINAL: TaskStatus[] = ['completed', 'failed', 'cancelled', 'interrupted'];
const isLive = (t: Task) => !FINAL.includes(t.status);
const STATUS_LABEL: Record<TaskStatus, string> = {
  queued: 'Starting',
  running: 'Working',
  awaiting: 'Waiting for your approval',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
};
function changes(saved: Team, team: Team, agentName: (id: string) => string): string[] {
  const out: string[] = [];
  if (saved.coordinator?.configId !== team.coordinator?.configId)
    out.push(
      `Coordinator → ${team.coordinator ? agentName(team.coordinator.configId) : 'first Claude agent'}`,
    );
  else if ((saved.coordinator?.note ?? '') !== (team.coordinator?.note ?? ''))
    out.push('Coordinator note edited');
  for (const w of team.workers) {
    const before = saved.workers.find((s) => s.configId === w.configId);
    if (!before) out.push(`+ ${agentName(w.configId)}`);
    else if (before.note !== w.note) out.push(`${agentName(w.configId)} note edited`);
  }
  for (const w of saved.workers)
    if (!team.workers.some((t) => t.configId === w.configId))
      out.push(`− ${agentName(w.configId)}`);
  if (saved.defaultWorkerConfigId !== team.defaultWorkerConfigId)
    out.push(
      `Default → ${team.defaultWorkerConfigId ? agentName(team.defaultWorkerConfigId) : 'none'}`,
    );
  if (saved.permission !== team.permission) out.push(`Permission → ${team.permission}`);
  for (const key of ['maxActiveWorkers', 'maxTasks', 'maxTurnsPerTask'] as const)
    if (saved[key] !== team[key]) out.push(`${key} ${saved[key]} → ${team[key]}`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// The team model: the saved team, an editable draft, and live tasks.

const DRAG = 'application/x-agent-id';
const strip = ({ projectId: _, updatedAt: __, ...team }: ProjectAgentSettings): Team => team;

interface TeamModelOptions {
  api: Api;
  project: Project;
  configs: AgentListing[];
  settings: ProjectAgentSettings;
  /** Delegated tasks in scope: one coordinated session's, or the project's. */
  tasks: AgentTask[];
  overlaps?: TaskOverlap[];
  needsScope: { sessionId: string } | { projectId: string };
  coordinatorSessionId?: string | null;
  openSession: (sessionId: string, view?: 'diff') => void;
  openTeam: () => void;
  onSaved?: () => void;
}

/** The saved team, an editable draft of it, and its tasks with their pending approvals. */
export function useTeamModel(options: TeamModelOptions) {
  const { api, project, configs } = options;
  const client = useQueryClient();
  const saved = useMemo(() => strip(options.settings), [options.settings]);
  const [team, setTeam] = useState<Team>(saved);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A saved revision replaces the draft.
  useEffect(() => setTeam(saved), [options.settings.updatedAt, project.id]);
  const [selection, select] = useState<Selection>(null);
  const [toast, setToast] = useState('');
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const scopeKey =
    'sessionId' in options.needsScope ? options.needsScope.sessionId : options.needsScope.projectId;
  const needs = useQuery({
    queryKey: ['needs', scopeKey],
    queryFn: ({ signal }) => api.needs(options.needsScope, signal),
    refetchInterval: 2000,
  });
  const approvals = new Map<string, Extract<NeedsYouItem, { kind: 'approval' }>['item']>();
  for (const item of needs.data?.items ?? [])
    if (item.kind === 'approval' && !approvals.has(item.sessionId))
      approvals.set(item.sessionId, item.item);
  const tasks: Task[] = options.tasks.map((task) => {
    const approval = approvals.get(task.workerSessionId);
    return {
      id: task.id,
      configId: task.configId,
      workerSessionId: task.workerSessionId,
      title: task.title,
      status: task.status,
      turns: task.turns,
      files: task.files,
      branch: task.branch,
      lastMessage: task.lastMessage,
      openQuestion: task.openQuestion?.body ?? null,
      approval: approval ? approval.text || approval.detail || 'Approval' : null,
      approvalItemId: approval?.id ?? null,
      summary: task.summary,
    };
  });

  // A new upward message pulses toward the coordinator; an answered question pulses back.
  const [pulses, setPulses] = useState<Pulse[]>([]);
  const pulseId = useRef(0);
  const seen = useRef(new Map<string, { message: string | null; question: string | null }>());
  useEffect(() => {
    const next: Pulse[] = [];
    for (const task of options.tasks) {
      const now = {
        message: task.lastMessage?.createdAt ?? null,
        question: task.openQuestion?.id ?? null,
      };
      const before = seen.current.get(task.id);
      if (before) {
        if (now.message && now.message !== before.message)
          next.push({ id: ++pulseId.current, taskId: task.id, dir: 'up' });
        else if (before.question && !now.question)
          next.push({ id: ++pulseId.current, taskId: task.id, dir: 'down' });
      }
      seen.current.set(task.id, now);
    }
    if (!next.length) return;
    setPulses((all) => [...all, ...next]);
    const ids = new Set(next.map((pulse) => pulse.id));
    setTimeout(() => setPulses((all) => all.filter((pulse) => !ids.has(pulse.id))), 950);
  }, [options.tasks]);

  const agent = (id: string) => configs.find((item) => item.id === id);
  const agentName = (id: string) => agent(id)?.name ?? id;
  const usable = (id: string) => {
    const found = agent(id);
    if (!found) return false;
    if (found.status !== 'ok') {
      setToast(`${found.name} is ${found.status}; fix its file on the Agents page first.`);
      return false;
    }
    return true;
  };
  const addWorker = (id: string) => {
    if (!usable(id)) return;
    if (team.workers.some((w) => w.configId === id))
      return setToast(`${agentName(id)} is already on the team.`);
    setTeam((t) => ({
      ...t,
      workers: [...t.workers, { configId: id, note: '' }],
      defaultWorkerConfigId: t.defaultWorkerConfigId ?? id,
    }));
    select({ kind: 'member', id });
  };
  const setCoordinator = (id: string) => {
    if (!usable(id)) return;
    setTeam((t) => ({ ...t, coordinator: { configId: id, note: t.coordinator?.note ?? '' } }));
    select({ kind: 'coordinator' });
  };
  const removeWorker = (id: string) =>
    setTeam((t) => {
      const workers = t.workers.filter((w) => w.configId !== id);
      return {
        ...t,
        workers,
        defaultWorkerConfigId:
          t.defaultWorkerConfigId === id ? (workers[0]?.configId ?? null) : t.defaultWorkerConfigId,
      };
    });
  /** Drop targets. Dropping onto a worker is refused: workers cannot delegate (depth 1). */
  const dropOn = (target: 'coordinator' | 'workers' | 'worker') => ({
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!event.dataTransfer.types.includes(DRAG)) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.classList.add('pt-drop-hover');
    },
    onDragLeave: (event: DragEvent<HTMLElement>) =>
      event.currentTarget.classList.remove('pt-drop-hover'),
    onDrop: (event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.classList.remove('pt-drop-hover');
      const id = event.dataTransfer.getData(DRAG);
      if (target === 'worker')
        setToast("Workers can't delegate (depth 1). Drop it on open space to add a worker.");
      else if (target === 'coordinator') setCoordinator(id);
      else addWorker(id);
    },
  });

  const overlaps = (options.overlaps ?? []).map((overlap) => ({
    file: overlap.file,
    ids: overlap.tasks.map((task) => task.taskId),
  }));
  // Live views also show agents that have tasks but are not listed: an empty worker list lets
  // the coordinator delegate to any usable agent.
  const extra = [...new Set(tasks.map((task) => task.configId))].filter(
    (id) => !saved.workers.some((w) => w.configId === id),
  );
  const liveTeam: Team = {
    ...saved,
    workers: [...saved.workers, ...extra.map((configId) => ({ configId, note: '' }))],
  };
  return {
    team,
    saved,
    liveTeam,
    tasks,
    pulses,
    selection,
    toast,
    active: tasks.filter(isLive).length,
    overlaps,
    changes: changes(saved, team, agentName),
    agents: configs,
    agent,
    agentName,
    coordinatorSessionId: options.coordinatorSessionId ?? null,
    openSession: options.openSession,
    openTeam: options.openTeam,
    select,
    setToast,
    dropOn,
    addWorker,
    setCoordinator,
    removeWorker,
    setTeam,
    makeDefault: (id: string) => setTeam((t) => ({ ...t, defaultWorkerConfigId: id })),
    setNote: (id: 'coordinator' | string, note: string) =>
      setTeam((t) =>
        id === 'coordinator'
          ? { ...t, coordinator: t.coordinator && { ...t.coordinator, note } }
          : { ...t, workers: t.workers.map((w) => (w.configId === id ? { ...w, note } : w)) },
      ),
    save: async () => {
      try {
        await api.saveAgentSettings(project.id, team);
        setToast('Team saved. New coordinated sessions use it.');
        options.onSaved?.();
      } catch (cause) {
        setToast(message(cause));
      }
    },
    discard: () => setTeam(saved),
    approve: async (id: string, allow: boolean) => {
      const task = tasks.find((x) => x.id === id);
      if (!task?.approvalItemId) return;
      try {
        await api.decideAgent(
          task.workerSessionId,
          task.approvalItemId,
          allow ? 'approve' : 'deny',
        );
        setToast(`${allow ? 'Approved' : 'Denied'} once: ${task.approval ?? ''}`);
      } catch (cause) {
        setToast(message(cause));
      }
      await needs.refetch();
      void client.invalidateQueries({ queryKey: ['workspace'] });
    },
  };
}
type P = ReturnType<typeof useTeamModel>;

// ---------------------------------------------------------------------------------------------
// Shared pieces: nodes, library, inspector, edges.

function RuntimeMark({ runtime }: { runtime: Runtime }) {
  return (
    <span
      className={`pt-runtime ${runtime}`}
      title={runtime === 'claude' ? 'Claude Code' : 'Codex'}
    >
      {runtime === 'claude' ? 'C' : 'X'}
    </span>
  );
}
const meta = (a: Agent) =>
  [a.runtime === 'claude' ? 'Claude' : 'Codex', a.model || 'default model', a.effort]
    .filter(Boolean)
    .join(' · ');

function AgentNode({
  p,
  configId,
  slot,
  compact = false,
}: {
  p: P;
  configId: string | null;
  slot: 'coordinator' | 'worker';
  compact?: boolean;
}) {
  const agent = configId ? p.agent(configId) : undefined;
  const member =
    slot === 'coordinator'
      ? p.team.coordinator
      : p.team.workers.find((w) => w.configId === configId);
  const nodeId = slot === 'coordinator' ? 'coordinator' : `member-${configId}`;
  const selected =
    slot === 'coordinator'
      ? p.selection?.kind === 'coordinator'
      : p.selection?.kind === 'member' && p.selection.id === configId;
  const running = p.tasks.filter((t) => t.configId === configId && isLive(t)).length;
  return (
    <button
      type="button"
      data-node={nodeId}
      className={[
        'pt-node',
        slot,
        compact ? 'compact' : '',
        selected ? 'selected' : '',
        agent && agent.status !== 'ok' ? 'broken' : '',
      ].join(' ')}
      onClick={() =>
        p.select(
          slot === 'coordinator' ? { kind: 'coordinator' } : { kind: 'member', id: configId ?? '' },
        )
      }
      {...p.dropOn(slot === 'coordinator' ? 'coordinator' : 'worker')}
    >
      <span className="pt-node-head">
        {agent && <RuntimeMark runtime={agent.runtime} />}
        <strong>{agent?.name ?? 'First Claude agent'}</strong>
        {slot === 'coordinator' && !compact && <span className="pt-tag">Coordinator</span>}
        {slot === 'worker' && p.team.defaultWorkerConfigId === configId && (
          <span className="pt-tag" title="Default worker">
            ★
          </span>
        )}
      </span>
      {!compact && agent && (
        <span className="pt-node-meta">
          {agent.status === 'ok' ? meta(agent) : `⚠ ${agent.status}: ${agent.description}`}
        </span>
      )}
      <span className="pt-node-foot">
        {member?.note && <span title={member.note}>✎ note</span>}
        {slot === 'worker' && running > 0 && <span>{running} active</span>}
      </span>
    </button>
  );
}

function TaskNode({ p, t }: { p: P; t: Task }) {
  const pulse = [...p.pulses].reverse().find((x) => x.taskId === t.id);
  const overlap = p.overlaps.some((o) => o.ids.includes(t.id));
  const selected = p.selection?.kind === 'task' && p.selection.id === t.id;
  return (
    <button
      type="button"
      data-node={`task-${t.id}`}
      className={[
        'pt-task',
        t.status,
        selected ? 'selected' : '',
        pulse ? `flash-${pulse.dir}` : '',
        t.openQuestion ? 'asking' : '',
      ].join(' ')}
      onClick={() => p.select({ kind: 'task', id: t.id })}
    >
      <span className="pt-node-head">
        <span className={`pt-dot ${t.status}`} aria-hidden="true" />
        <strong>{t.title}</strong>
      </span>
      <span className="pt-node-meta">
        {STATUS_LABEL[t.status]} · {t.turns} turns{overlap ? ' · ⚠ overlap' : ''}
      </span>
      {t.openQuestion ? (
        <span className="pt-task-msg ask">? {t.openQuestion}</span>
      ) : t.approval ? (
        <span className="pt-task-msg approve">$ {t.approval}</span>
      ) : (
        (t.summary ?? t.lastMessage?.body) && (
          <span className="pt-task-msg">{t.summary ?? t.lastMessage?.body}</span>
        )
      )}
    </button>
  );
}

function YouNode({ p }: { p: P }) {
  const approvals = p.tasks.filter((t) => t.approval).length;
  return (
    <button
      type="button"
      data-node="you"
      className={`pt-node you ${p.selection?.kind === 'you' ? 'selected' : ''} ${approvals ? 'attention' : ''}`}
      onClick={() => p.select({ kind: 'you' })}
    >
      <span className="pt-node-head">
        <span className="pt-runtime you">●</span>
        <strong>You</strong>
      </span>
      <span className="pt-node-meta">
        {approvals
          ? `${approvals} approval${approvals === 1 ? '' : 's'} waiting`
          : 'Approvals inbox'}
      </span>
    </button>
  );
}

function CapsBand({ p }: { p: P }) {
  const t = p.team;
  return (
    <button
      type="button"
      data-node="caps"
      className={`pt-caps ${p.selection?.kind === 'caps' ? 'selected' : ''}`}
      onClick={() => p.select({ kind: 'caps' })}
    >
      {t.permission} · {p.active}/{t.maxActiveWorkers} active · {t.maxTasks} tasks ·{' '}
      {t.maxTurnsPerTask} turns
    </button>
  );
}

function Library({ p, layout }: { p: P; layout: 'column' | 'tray' | 'list' }) {
  return (
    <section className={`pt-library ${layout}`} aria-label="Agent library">
      <h3>Library</h3>
      <p className="fine">Drag onto the coordinator or into the team, or click to choose.</p>
      <ul>
        {p.agents
          .filter((a) => a.status !== 'missing')
          .map((a) => {
            const role =
              p.team.coordinator?.configId === a.id
                ? 'Coordinator'
                : p.team.workers.some((w) => w.configId === a.id)
                  ? 'On team'
                  : null;
            return (
              <li key={a.id}>
                <button
                  type="button"
                  draggable={a.status === 'ok'}
                  onDragStart={(event) => event.dataTransfer.setData(DRAG, a.id)}
                  className={`pt-lib-item ${a.status !== 'ok' ? 'broken' : ''} ${
                    p.selection?.kind === 'library' && p.selection.id === a.id ? 'selected' : ''
                  }`}
                  onClick={() => p.select({ kind: 'library', id: a.id })}
                >
                  <RuntimeMark runtime={a.runtime} />
                  <span>
                    <strong>{a.name}</strong>
                    <span className="pt-node-meta">
                      {a.status === 'ok' ? meta(a) : `⚠ ${a.status}`}
                    </span>
                  </span>
                  {role && <span className="pt-tag">{role}</span>}
                </button>
                {layout === 'list' && a.status === 'ok' && (
                  <span className="pt-lib-actions">
                    <button
                      type="button"
                      className="quiet-action"
                      onClick={() => p.addWorker(a.id)}
                    >
                      Add as worker
                    </button>
                    <button
                      type="button"
                      className="quiet-action"
                      onClick={() => p.setCoordinator(a.id)}
                    >
                      Make coordinator
                    </button>
                  </span>
                )}
              </li>
            );
          })}
      </ul>
    </section>
  );
}

function InspectorBody({ p, mode }: { p: P; mode: Mode }) {
  const s = p.selection;
  const editing = mode === 'team';
  if (!s)
    return (
      <p className="fine">
        Select a node.{' '}
        {editing
          ? 'Drag agents from the library to change the team. Nothing is saved until Save team.'
          : 'Shows the saved team and its delegated tasks as they run.'}
      </p>
    );
  if (s.kind === 'library') {
    const a = p.agent(s.id);
    if (!a) return null;
    return (
      <>
        <h3>
          <RuntimeMark runtime={a.runtime} /> {a.name}
        </h3>
        <p className="fine">{meta(a)}</p>
        <p>{a.description}</p>
        {a.status === 'ok' ? (
          <div className="pt-actions">
            <Button variant="secondary" onClick={() => p.addWorker(a.id)}>
              Add as worker
            </Button>
            <Button variant="secondary" onClick={() => p.setCoordinator(a.id)}>
              Make coordinator
            </Button>
          </div>
        ) : (
          <p className="error">This file is {a.status}; it cannot be selected or started.</p>
        )}
        <p className="fine">Edit agent files on the Agents page.</p>
      </>
    );
  }
  if (s.kind === 'coordinator' || s.kind === 'member') {
    const id = s.kind === 'coordinator' ? (p.team.coordinator?.configId ?? null) : s.id;
    const a = id ? p.agent(id) : undefined;
    const member =
      s.kind === 'coordinator' ? p.team.coordinator : p.team.workers.find((w) => w.configId === id);
    const tasks = p.tasks.filter((t) => t.configId === id);
    return (
      <>
        <h3>
          {a && <RuntimeMark runtime={a.runtime} />} {a?.name ?? 'First Claude agent'}
        </h3>
        <p className="fine">
          {s.kind === 'coordinator'
            ? 'Coordinator · read-only, has delegation tools'
            : 'Worker · depth 1, reports upward only'}
          {a ? ` · ${meta(a)}` : ''}
        </p>
        {a && a.status !== 'ok' && (
          <p className="error">
            ⚠ {a.status}: {a.description}
          </p>
        )}
        {member && (
          <label className="pt-field">
            Note for this project
            <textarea
              rows={2}
              value={member.note}
              disabled={!editing}
              placeholder="Project-specific additions to its prompt"
              onChange={(event) =>
                p.setNote(s.kind === 'coordinator' ? 'coordinator' : s.id, event.target.value)
              }
            />
          </label>
        )}
        {editing && s.kind === 'member' && (
          <div className="pt-actions">
            {p.team.defaultWorkerConfigId !== s.id && (
              <Button variant="secondary" onClick={() => p.makeDefault(s.id)}>
                Make default
              </Button>
            )}
            <Button
              variant="danger"
              onClick={() => {
                p.removeWorker(s.id);
                p.select(null);
              }}
            >
              Remove from team
            </Button>
          </div>
        )}
        {!editing && s.kind === 'coordinator' && p.coordinatorSessionId && (
          <div className="pt-actions">
            <Button variant="secondary" onClick={() => p.openSession(p.coordinatorSessionId ?? '')}>
              Open coordinator
            </Button>
          </div>
        )}
        {!editing && s.kind === 'member' && (
          <ul className="pt-mini-list">
            {tasks.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => p.select({ kind: 'task', id: t.id })}
                >
                  {t.title}
                </button>{' '}
                <span className="fine">{STATUS_LABEL[t.status]}</span>
              </li>
            ))}
            {!tasks.length && <li className="fine">No tasks on this agent.</li>}
          </ul>
        )}
      </>
    );
  }
  if (s.kind === 'caps') {
    const t = p.team;
    return (
      <>
        <h3>Permission and caps</h3>
        <label className="pt-field">
          Worker permission
          <select
            value={t.permission}
            disabled={!editing}
            onChange={(event) =>
              p.setTeam({ ...t, permission: event.target.value as Team['permission'] })
            }
          >
            <option value="ask">Ask</option>
            <option value="auto">Auto (may be lowered per session)</option>
          </select>
        </label>
        {(
          [
            ['maxActiveWorkers', 'Active workers', 6],
            ['maxTasks', 'Tasks per coordinator', 32],
            ['maxTurnsPerTask', 'Turns per task', 100],
          ] as const
        ).map(([key, label, max]) => (
          <label key={key} className="pt-field">
            {label}
            <input
              type="number"
              min={1}
              max={max}
              value={t[key]}
              disabled={!editing}
              onChange={(event) =>
                p.setTeam({ ...t, [key]: Math.max(1, Math.min(max, Number(event.target.value))) })
              }
            />
          </label>
        ))}
      </>
    );
  }
  if (s.kind === 'you') {
    const waiting = p.tasks.filter((t) => t.approval);
    return (
      <>
        <h3>Needs you</h3>
        <p className="fine">
          Approvals go straight from a worker to you. The coordinator only sees “waiting for your
          approval” and never gets these controls.
        </p>
        {!waiting.length && <p className="fine">Nothing waiting.</p>}
        {waiting.map((t) => (
          <ApprovalCard key={t.id} p={p} t={t} />
        ))}
      </>
    );
  }
  const t = p.tasks.find((x) => x.id === s.id);
  if (!t) return null;
  const shared = p.overlaps.filter((o) => o.ids.includes(t.id));
  return (
    <>
      <h3>
        <span className={`pt-dot ${t.status}`} /> {t.title}
      </h3>
      <p className="fine">
        {STATUS_LABEL[t.status]} · {p.agentName(t.configId)} · {t.turns} turns
        {t.branch ? ` · ${t.branch}` : ''}
      </p>
      {t.approval && <ApprovalCard p={p} t={t} />}
      {t.openQuestion && (
        <p className="pt-task-msg ask">
          Asks the coordinator: {t.openQuestion} <span className="fine">(answering…)</span>
        </p>
      )}
      {(t.summary ?? t.lastMessage) && (
        <p>{t.summary ?? `${t.lastMessage?.kind}: ${t.lastMessage?.body}`}</p>
      )}
      {t.files.length > 0 && <p className="fine mono">{t.files.join(', ')}</p>}
      {shared.map((o) => (
        <p key={o.file} className="pt-overlap-note fine">
          ⚠ <span className="mono">{o.file}</span> also changed by{' '}
          {o.ids
            .filter((id) => id !== t.id)
            .map((id) => p.tasks.find((x) => x.id === id)?.title)
            .join(', ')}
          . Advisory; nothing is merged.
        </p>
      ))}
      <div className="pt-actions">
        <Button variant="secondary" onClick={() => p.openSession(t.workerSessionId)}>
          Open session
        </Button>
        <Button variant="secondary" onClick={() => p.openSession(t.workerSessionId, 'diff')}>
          Review diff
        </Button>
      </div>
    </>
  );
}

function ApprovalCard({ p, t }: { p: P; t: Task }) {
  return (
    <div className="pt-approval">
      <p className="fine">
        {t.title} · {p.agentName(t.configId)}
      </p>
      <code>{t.approval}</code>
      <div className="pt-actions">
        <Button onClick={() => p.approve(t.id, true)}>Approve once</Button>
        <Button variant="secondary" onClick={() => p.approve(t.id, false)}>
          Deny
        </Button>
      </div>
    </div>
  );
}

interface EdgeSpec {
  id: string;
  from: string;
  to: string;
  kind: string;
  label?: string;
}
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
function pathBetween(a: Box, b: Box) {
  const acx = a.x + a.w / 2;
  const acy = a.y + a.h / 2;
  const bcx = b.x + b.w / 2;
  const bcy = b.y + b.h / 2;
  if (Math.abs(acy - bcy) < Math.max(a.h, b.h) / 2) {
    const right = acx < bcx;
    const x1 = right ? a.x + a.w : a.x;
    const x2 = right ? b.x : b.x + b.w;
    const k = right ? 28 : -28;
    return {
      d: `M${x1},${acy} C${x1 + k},${acy + 40} ${x2 - k},${bcy + 40} ${x2},${bcy}`,
      lx: (x1 + x2) / 2,
      ly: (acy + bcy) / 2 + 32,
    };
  }
  const down = bcy > acy;
  const y1 = down ? a.y + a.h : a.y;
  const y2 = down ? b.y : b.y + b.h;
  const m = (y1 + y2) / 2;
  return { d: `M${acx},${y1} C${acx},${m} ${bcx},${m} ${bcx},${y2}`, lx: (acx + bcx) / 2, ly: m };
}

/** Measures `[data-node]` boxes inside `container` after every render and draws edges behind them. */
function Edges({
  container,
  edges,
  pulses,
}: {
  container: RefObject<HTMLDivElement | null>;
  edges: EdgeSpec[];
  pulses: Pulse[];
}) {
  const [drawn, setDrawn] = useState<{
    w: number;
    h: number;
    paths: (EdgeSpec & ReturnType<typeof pathBetween>)[];
  }>({
    w: 0,
    h: 0,
    paths: [],
  });
  const [, remeasure] = useState(0);
  const last = useRef('');
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const origin = root.getBoundingClientRect();
    const box = (id: string): Box | null => {
      const el = root.querySelector(`[data-node="${id}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: r.left - origin.left + root.scrollLeft,
        y: r.top - origin.top + root.scrollTop,
        w: r.width,
        h: r.height,
      };
    };
    const paths = edges.flatMap((e) => {
      const a = box(e.from);
      const b = box(e.to);
      return a && b ? [{ ...e, ...pathBetween(a, b) }] : [];
    });
    const next = { w: root.scrollWidth, h: root.scrollHeight, paths };
    const key = JSON.stringify(next);
    if (key !== last.current) {
      last.current = key;
      setDrawn(next);
    }
  });
  useEffect(() => {
    const root = container.current;
    if (!root) return;
    const observer = new ResizeObserver(() => remeasure((n) => n + 1));
    observer.observe(root);
    for (const child of root.querySelectorAll('[data-node]')) observer.observe(child);
    return () => observer.disconnect();
  });
  return (
    <svg className="pt-edges" width={drawn.w} height={drawn.h} aria-hidden="true">
      {drawn.paths.map((e) => (
        <g key={e.id}>
          <path d={e.d} className={`pt-edge ${e.kind}`} pathLength={100} />
          {e.label && (
            <text x={e.lx} y={e.ly} className={`pt-edge-label ${e.kind}`} textAnchor="middle">
              {e.label}
            </text>
          )}
        </g>
      ))}
      {pulses.map((pulse) => {
        const e = drawn.paths.find((x) => x.id === `c-${pulse.taskId}`);
        return e ? (
          <path key={pulse.id} d={e.d} pathLength={100} className={`pt-edge-pulse ${pulse.dir}`} />
        ) : null;
      })}
    </svg>
  );
}

/** Edges for the diagram variants. `taskSource` decides whether task links start at the coordinator or the agent node. */
function diagramEdges(
  p: P,
  mode: Mode,
  taskSource: 'coordinator' | 'member',
  approvalPaths: boolean,
): EdgeSpec[] {
  if (mode === 'team')
    return [
      ...p.team.workers.map((w) => ({
        id: `d-${w.configId}`,
        from: 'coordinator',
        to: `member-${w.configId}`,
        kind: p.agent(w.configId)?.status === 'ok' ? 'delegates' : 'broken',
      })),
      ...(approvalPaths ? p.team.workers : []).map((w) => ({
        id: `a-${w.configId}`,
        from: `member-${w.configId}`,
        to: 'you',
        kind: 'approval-path',
      })),
    ];
  const edges: EdgeSpec[] = [];
  if (taskSource === 'member')
    for (const w of p.liveTeam.workers)
      edges.push({
        id: `d-${w.configId}`,
        from: 'coordinator',
        to: `member-${w.configId}`,
        kind: 'faint',
      });
  for (const t of p.tasks) {
    edges.push({
      id: `c-${t.id}`,
      from: taskSource === 'member' ? `member-${t.configId}` : 'coordinator',
      to: `task-${t.id}`,
      kind: t.openQuestion ? 'question' : t.status,
    });
    if (t.approval)
      edges.push({
        id: `y-${t.id}`,
        from: `task-${t.id}`,
        to: 'you',
        kind: 'approval',
        label: 'approval',
      });
  }
  for (const o of p.overlaps)
    for (let i = 1; i < o.ids.length; i++)
      edges.push({
        id: `o-${o.file}-${i}`,
        from: `task-${o.ids[0]}`,
        to: `task-${o.ids[i]}`,
        kind: 'overlap',
        label: o.file.split('/').pop(),
      });
  return edges;
}

// ---------------------------------------------------------------------------------------------
// Variant A: Star. Top-down tree, library column on the left, inspector on the right.

function VariantA({ p, mode }: { p: P; mode: Mode }) {
  const canvas = useRef<HTMLDivElement>(null);
  const team = mode === 'team' ? p.team : p.liveTeam;
  return (
    <div className={`pt-a ${mode}`}>
      <div className="pt-a-canvas" ref={canvas}>
        <Edges
          container={canvas}
          edges={diagramEdges(p, mode, 'coordinator', true)}
          pulses={p.pulses}
        />
        <div className="pt-a-caps">
          <CapsBand p={p} />
        </div>
        <div className="pt-a-top">
          <AgentNode p={p} configId={team.coordinator?.configId ?? null} slot="coordinator" />
          <YouNode p={p} />
        </div>
        <div className="pt-a-workers" {...(mode === 'team' ? p.dropOn('workers') : {})}>
          {team.workers.map((w) => (
            <div key={w.configId} className="pt-a-col">
              {mode === 'team' ? (
                <AgentNode p={p} configId={w.configId} slot="worker" />
              ) : (
                <p className="pt-col-label">
                  {p.agent(w.configId) && (
                    <RuntimeMark runtime={p.agent(w.configId)?.runtime ?? 'claude'} />
                  )}{' '}
                  {p.agentName(w.configId)}
                </p>
              )}
              {mode === 'live' &&
                p.tasks
                  .filter((t) => t.configId === w.configId)
                  .map((t) => <TaskNode key={t.id} p={p} t={t} />)}
            </div>
          ))}
          {mode === 'team' && <div className="pt-add-slot">+ drop an agent here</div>}
        </div>
      </div>
      <div className="pt-a-rail">
        <aside className="pt-inspector">
          <InspectorBody p={p} mode={mode} />
        </aside>
        {mode === 'team' && <Library p={p} layout="column" />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Variant B: Solar system. The coordinator is the sun, workers are planets on their own orbits,
// tasks are moons around their planet. Geometry is computed here, not measured from the DOM.

const TILT = 0.58; // Orbits are ellipses: a solar system seen at an angle.
/** Vertical room the inner orbit leaves for the sun plus a planet and its label. */
const SUN_CLEARANCE = 140;
const FINAL_MOON = 14;
const MOON = 24;

function useSize(ref: RefObject<HTMLDivElement | null>) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ w: entry.contentRect.width, h: entry.contentRect.height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}

/** Seconds of orbital time; advances about 30 times a second while `running`. */
function useOrbitClock(running: boolean) {
  const [t, setT] = useState(0);
  useEffect(() => {
    if (!running) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      if (now - last > 33) {
        const dt = Math.min(now - last, 100) / 1000;
        last = now;
        setT((x) => x + dt);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [running]);
  return t;
}

function prefersReducedMotion() {
  return (
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function VariantB({ p, mode }: { p: P; mode: Mode }) {
  const space = useRef<HTMLDivElement>(null);
  const { w, h } = useSize(space);
  const [motion, setMotion] = useState(() => !prefersReducedMotion());
  const t = useOrbitClock(mode === 'live' && motion);
  const team = mode === 'team' ? p.team : p.liveTeam;
  const n = team.workers.length;
  const cx = w / 2;
  const cy = h / 2;
  const rxMax = Math.min(w * 0.44, (h * 0.38) / TILT);
  const rxMin = Math.min(SUN_CLEARANCE / TILT, rxMax * 0.6);
  const planetSize = mode === 'team' ? 68 : 58;

  // Nothing to place until the space has been measured.
  const planets = (w > 0 ? team.workers : []).map((member, i) => {
    const rx = n === 1 ? (rxMin + rxMax) / 2 : rxMin + (i * (rxMax - rxMin)) / (n - 1);
    // Inner planets move faster, roughly as Kepler would have it.
    const speed = rx > 0 ? 0.07 * (rxMin / rx) ** 1.5 : 0;
    const angle = i * 2.4 - Math.PI / 2 + t * speed;
    const depth = Math.sin(angle);
    return {
      member,
      agent: p.agent(member.configId),
      rx,
      x: cx + Math.cos(angle) * rx,
      y: cy + depth * rx * TILT,
      scale: 0.86 + 0.14 * ((depth + 1) / 2),
      front: depth > 0,
    };
  });
  const moons = planets.flatMap((planet) => {
    const mine = p.tasks.filter((x) => x.configId === planet.member.configId);
    const orbit = (planetSize * planet.scale) / 2 + 20;
    return mine.map((task, j) => {
      const angle = (j * Math.PI * 2) / mine.length + t * 0.45 + planet.rx / 90;
      return {
        task,
        x: planet.x + Math.cos(angle) * orbit,
        y: planet.y + Math.sin(angle) * orbit * 0.75,
        front: planet.front,
      };
    });
  });
  const moonAt = (id: string) => moons.find((m) => m.task.id === id);
  // You: a small station body in the top-right corner, tethered to the sun.
  const station = { x: w - 76, y: 64 };
  const approvals = p.tasks.filter((x) => x.approval).length;
  const planetAt = (id: string) => planets.find((x) => x.member.configId === id);
  // Selection shows only as white dotted lines, never as a ring or box.
  const selectedPlanet = p.selection?.kind === 'member' ? p.selection.id : null;
  const sunSelected = p.selection?.kind === 'coordinator';

  return (
    <div className="pt-b">
      <div className="pt-b-stage">
        <div
          className={`pt-solar ${mode}`}
          ref={space}
          {...(mode === 'team' ? p.dropOn('workers') : {})}
        >
          <svg className="pt-edges" width={w} height={h} aria-hidden="true">
            {planets.map((planet) => (
              <ellipse
                key={planet.member.configId}
                cx={cx}
                cy={cy}
                rx={planet.rx}
                ry={planet.rx * TILT}
                className={`pt-orbit ${planet.agent?.status === 'ok' ? '' : 'broken'}`}
              />
            ))}
            {w > 0 && (
              <line
                x1={cx}
                y1={cy}
                x2={station.x}
                y2={station.y}
                className={`pt-tether you ${sunSelected || p.selection?.kind === 'you' ? 'selected' : ''}`}
              />
            )}
            {planets.map((planet) => (
              <line
                key={`t-${planet.member.configId}`}
                x1={cx}
                y1={cy}
                x2={planet.x}
                y2={planet.y}
                className={`pt-tether ${planet.agent?.status === 'ok' ? '' : 'broken'} ${
                  sunSelected || selectedPlanet === planet.member.configId ? 'selected' : ''
                }`}
              />
            ))}
            {mode === 'live' &&
              moons.map(({ task, x, y }) => {
                const planet = planetAt(task.configId);
                return planet ? (
                  <line
                    key={`m-${task.id}`}
                    x1={planet.x}
                    y1={planet.y}
                    x2={x}
                    y2={y}
                    className={`pt-tether moon ${isLive(task) ? '' : 'final'} ${
                      selectedPlanet === task.configId ||
                      (p.selection?.kind === 'task' && p.selection.id === task.id)
                        ? 'selected'
                        : ''
                    }`}
                  />
                ) : null;
              })}
            {mode === 'live' &&
              moons.map(({ task, x, y }) =>
                task.openQuestion ? (
                  <line
                    key={`q-${task.id}`}
                    x1={x}
                    y1={y}
                    x2={cx}
                    y2={cy}
                    className="pt-beam question"
                  />
                ) : task.approval ? (
                  <line
                    key={`a-${task.id}`}
                    x1={x}
                    y1={y}
                    x2={station.x}
                    y2={station.y}
                    className="pt-beam approval"
                  />
                ) : null,
              )}
            {mode === 'live' &&
              p.overlaps.flatMap((o) =>
                o.ids.slice(1).map((id) => {
                  const a = moonAt(o.ids[0] ?? '');
                  const b = moonAt(id);
                  return a && b ? (
                    <line
                      key={`o-${o.file}-${id}`}
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      className="pt-beam overlap"
                    />
                  ) : null;
                }),
              )}
            {mode === 'live' &&
              p.pulses.map((pulse) => {
                const moon = moonAt(pulse.taskId);
                return moon ? (
                  <line
                    key={pulse.id}
                    x1={cx}
                    y1={cy}
                    x2={moon.x}
                    y2={moon.y}
                    pathLength={100}
                    className={`pt-edge-pulse ${pulse.dir}`}
                  />
                ) : null;
              })}
          </svg>

          <button
            type="button"
            className={`pt-sun ${p.selection?.kind === 'coordinator' ? 'selected' : ''}`}
            style={{ left: cx, top: cy }}
            aria-label={`Coordinator: ${team.coordinator ? p.agentName(team.coordinator.configId) : 'first Claude agent'}`}
            onClick={() => p.select({ kind: 'coordinator' })}
            {...p.dropOn('coordinator')}
          >
            <span className="pt-sun-core" aria-hidden="true">
              {team.coordinator && p.agent(team.coordinator.configId)?.runtime === 'codex'
                ? 'X'
                : 'C'}
            </span>
            <span className="pt-body-label">
              <strong>
                {team.coordinator ? p.agentName(team.coordinator.configId) : 'First Claude agent'}
              </strong>
              <span>
                Coordinator
                {mode === 'live' ? ` · ${p.active}/${team.maxActiveWorkers} active` : ''}
              </span>
            </span>
          </button>

          {planets.map((planet) => {
            const id = planet.member.configId;
            const active = p.tasks.filter((x) => x.configId === id && isLive(x)).length;
            const isDefault = p.team.defaultWorkerConfigId === id;
            return (
              <button
                key={id}
                type="button"
                className={[
                  'pt-planet',
                  planet.agent?.runtime ?? 'codex',
                  planet.agent?.status === 'ok' ? '' : 'broken',
                  selectedPlanet === id ? 'selected' : '',
                ].join(' ')}
                style={{
                  left: planet.x,
                  top: planet.y,
                  width: planetSize,
                  height: planetSize,
                  transform: `translate(-50%, -50%) scale(${planet.scale})`,
                  zIndex: planet.front ? 4 : 2,
                }}
                aria-label={`Worker: ${planet.agent?.name ?? id}${isDefault ? ', default' : ''}`}
                onClick={() => p.select({ kind: 'member', id })}
                {...p.dropOn('worker')}
              >
                <span className="pt-planet-core" aria-hidden="true">
                  {planet.agent?.runtime === 'claude' ? 'C' : 'X'}
                </span>
                <span className="pt-body-label">
                  <strong>
                    {isDefault ? '★ ' : ''}
                    {planet.agent?.name ?? id}
                  </strong>
                  <span>
                    {planet.agent?.status !== 'ok'
                      ? `⚠ ${planet.agent?.status ?? 'missing'}`
                      : mode === 'live'
                        ? `${active} active`
                        : [planet.agent.model || 'default model', planet.agent.effort]
                            .filter(Boolean)
                            .join(' · ')}
                    {planet.member.note ? ' · ✎' : ''}
                  </span>
                </span>
              </button>
            );
          })}

          {mode === 'live' &&
            moons.map(({ task, x, y, front }) => {
              const size = isLive(task) ? MOON : FINAL_MOON;
              const pulse = [...p.pulses].reverse().find((x) => x.taskId === task.id);
              return (
                <button
                  key={task.id}
                  type="button"
                  className={[
                    'pt-moon',
                    task.status,
                    task.openQuestion ? 'asking' : '',
                    p.selection?.kind === 'task' && p.selection.id === task.id ? 'selected' : '',
                    pulse ? `flash-${pulse.dir}` : '',
                  ].join(' ')}
                  style={{ left: x, top: y, width: size, height: size, zIndex: front ? 5 : 3 }}
                  title={`${task.title} · ${STATUS_LABEL[task.status]}`}
                  aria-label={`Task: ${task.title}, ${STATUS_LABEL[task.status]}`}
                  onClick={() => p.select({ kind: 'task', id: task.id })}
                >
                  {task.openQuestion ? '?' : task.approval ? '!' : ''}
                </button>
              );
            })}

          <button
            type="button"
            className={`pt-station ${approvals ? 'attention' : ''} ${
              p.selection?.kind === 'you' ? 'selected' : ''
            }`}
            style={{ left: station.x, top: station.y }}
            aria-label={`You: ${approvals} approval${approvals === 1 ? '' : 's'} waiting`}
            onClick={() => p.select({ kind: 'you' })}
          >
            <span className="pt-planet-core" aria-hidden="true">
              ●
            </span>
            <span className="pt-body-label">
              <strong>You</strong>
              <span>
                {approvals
                  ? `${approvals} approval${approvals === 1 ? '' : 's'} waiting`
                  : 'Approvals'}
              </span>
            </span>
          </button>
          <div className="pt-solar-caps">
            <CapsBand p={p} />
            {mode === 'live' && (
              <button
                type="button"
                className="pt-caps"
                onClick={() => setMotion(!motion)}
                aria-pressed={motion}
              >
                {motion ? 'Orbit motion on' : 'Orbit motion off'}
              </button>
            )}
          </div>
          {mode === 'live' && (
            <ul className="pt-solar-legend" aria-label="Moon legend">
              <li>
                <span className="pt-moon running" /> working
              </li>
              <li>
                <span className="pt-moon awaiting" /> needs you
              </li>
              <li>
                <span className="pt-moon running asking" /> asks coordinator
              </li>
              <li>
                <span className="pt-moon completed" /> done
              </li>
            </ul>
          )}
        </div>
        {mode === 'team' && <Library p={p} layout="tray" />}
      </div>
      <aside className="pt-inspector">
        <InspectorBody p={p} mode={mode} />
      </aside>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Variant C: Lanes. A list-based tree; the inspector opens inline under what you picked.

function VariantC({ p, mode }: { p: P; mode: Mode }) {
  const team = mode === 'team' ? p.team : p.liveTeam;
  const s = p.selection;
  const inline = (match: boolean) =>
    match && (
      <div className="pt-c-inline">
        <InspectorBody p={p} mode={mode} />
      </div>
    );
  const questions = p.tasks.filter((t) => t.openQuestion);
  const approvals = p.tasks.filter((t) => t.approval);
  return (
    <div className="pt-c">
      {mode === 'live' && (
        <section className="pt-c-needs" aria-label="Needs you">
          <strong>Needs you · {approvals.length}</strong>
          {approvals.map((t) => (
            <ApprovalCard key={t.id} p={p} t={t} />
          ))}
          {!approvals.length && <span className="fine">No approvals waiting.</span>}
          {questions.length > 0 && (
            <span className="fine">
              {questions.length} question{questions.length === 1 ? '' : 's'} with the coordinator
              (not you)
            </span>
          )}
        </section>
      )}
      <div className="pt-c-root">
        <div className="pt-c-row">
          <AgentNode p={p} configId={team.coordinator?.configId ?? null} slot="coordinator" />
          <CapsBand p={p} />
        </div>
        {inline(s?.kind === 'coordinator' || s?.kind === 'caps')}
        <ul className="pt-c-tree">
          {team.workers.map((w) => {
            const mine = p.tasks.filter((t) => t.configId === w.configId);
            return (
              <li key={w.configId} className="pt-c-lane">
                <div className="pt-c-row">
                  <AgentNode p={p} configId={w.configId} slot="worker" compact={mode === 'live'} />
                  {mode === 'live' && (
                    <div className="pt-c-tasks">
                      {mine.map((t) => (
                        <TaskNode key={t.id} p={p} t={t} />
                      ))}
                      {!mine.length && <span className="fine">idle</span>}
                    </div>
                  )}
                </div>
                {inline(s?.kind === 'member' && s.id === w.configId)}
                {inline(s?.kind === 'task' && mine.some((t) => t.id === s.id))}
              </li>
            );
          })}
          {mode === 'team' && (
            <li className="pt-c-lane">
              <div className="pt-add-slot" {...p.dropOn('workers')}>
                + drop an agent here, or use “Add as worker” below
              </div>
            </li>
          )}
        </ul>
      </div>
      {mode === 'team' && (
        <details className="pt-c-library" open>
          <summary>Agent library</summary>
          <Library p={p} layout="list" />
          {inline(s?.kind === 'library')}
        </details>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Overview card: a compact, read-only Lanes in Solar's visual language, for the project page.

const MAX_MOONS = 6;
const moonGlyph = (t: Task) => (t.approval ? '!' : t.openQuestion ? '?' : '');

function workerSummary(agent: Agent | undefined, tasks: Task[]) {
  if (!agent || agent.status !== 'ok') return `⚠ ${agent?.status ?? 'missing'}`;
  const active = tasks.filter(isLive).length;
  const needs = tasks.filter((t) => t.approval).length;
  const asking = tasks.filter((t) => t.openQuestion).length;
  const parts = [
    active ? `${active} active` : 'idle',
    needs ? `${needs} needs you` : null,
    asking ? `${asking} asking` : null,
  ];
  return parts.filter(Boolean).join(' · ');
}

function TeamCard({ p }: { p: P }) {
  const team = p.liveTeam;
  const coordinator = team.coordinator ? p.agent(team.coordinator.configId) : undefined;
  const needs = p.tasks.filter((t) => t.approval).length;
  return (
    <section className="pt-team-card" aria-labelledby="pt-team-card-heading">
      <header>
        <h2 id="pt-team-card-heading">Team</h2>
        {needs > 0 && (
          <span className="pt-team-card-needs">
            {needs} {needs === 1 ? 'needs' : 'need'} you
          </span>
        )}
        <button type="button" className="link-button" onClick={() => p.openTeam()}>
          Expand ⤢
        </button>
      </header>
      <button
        type="button"
        className="pt-tc-row coordinator"
        onClick={() =>
          p.coordinatorSessionId ? p.openSession(p.coordinatorSessionId) : p.openTeam()
        }
      >
        <span className="pt-tc-sun" aria-hidden="true" />
        <strong>{coordinator?.name ?? 'First Claude agent'}</strong>
        <span className="pt-tc-meta">
          coordinator · {p.active}/{team.maxActiveWorkers} active
        </span>
      </button>
      <ul className="pt-tc-workers">
        {team.workers.map((member) => {
          const agent = p.agent(member.configId);
          const tasks = p.tasks.filter((t) => t.configId === member.configId);
          // Work that needs someone comes first, then running, then finished.
          const ordered = [...tasks].sort(
            (a, b) =>
              Number(!!b.approval) - Number(!!a.approval) ||
              Number(!!b.openQuestion) - Number(!!a.openQuestion) ||
              Number(isLive(b)) - Number(isLive(a)),
          );
          const shown = ordered.slice(0, MAX_MOONS);
          return (
            <li
              key={member.configId}
              className={`pt-tc-worker ${agent?.status === 'ok' ? '' : 'broken'}`}
            >
              <button type="button" className="pt-tc-row" onClick={() => p.openTeam()}>
                <span
                  className={`pt-tc-planet ${agent?.runtime ?? 'codex'} ${
                    agent?.status === 'ok' ? '' : 'broken'
                  }`}
                  aria-hidden="true"
                />
                <strong>
                  {p.agentName(member.configId)}
                  {team.defaultWorkerConfigId === member.configId ? ' ★' : ''}
                </strong>
              </button>
              <span className="pt-tc-moons">
                {shown.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`pt-moon pt-tc-moon ${t.status} ${t.openQuestion ? 'asking' : ''} ${
                      isLive(t) ? '' : 'final'
                    }`}
                    title={`${t.title} · ${STATUS_LABEL[t.status]}`}
                    aria-label={`${t.title}, ${STATUS_LABEL[t.status]}`}
                    onClick={() => p.openSession(t.workerSessionId)}
                  >
                    {moonGlyph(t)}
                  </button>
                ))}
                {ordered.length > MAX_MOONS && (
                  <span className="pt-tc-more">+{ordered.length - MAX_MOONS}</span>
                )}
              </span>
              <span className="pt-tc-meta">{workerSummary(agent, tasks)}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------
// The diagram with its layout switch, and the places it appears.

type Mode = 'team' | 'live';
type Layout = 'star' | 'orbit' | 'lanes';
const LAYOUTS = [
  { key: 'star', name: 'Star', Component: VariantA },
  { key: 'orbit', name: 'Solar', Component: VariantB },
  { key: 'lanes', name: 'Lanes', Component: VariantC },
] as const;
const LAYOUT_KEY = 'ai-workspace.agent-team.layout';
/** The viewer's last choice; Solar by default, Lanes on narrow screens where Solar cannot fit. */
function rememberedLayout(): Layout {
  try {
    const value = localStorage.getItem(LAYOUT_KEY);
    if (LAYOUTS.some((l) => l.key === value)) return value as Layout;
  } catch {
    /* Storage can be unavailable; fall through to the default. */
  }
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 720px)').matches
    ? 'lanes'
    : 'orbit';
}

function TeamDiagram({ p, mode }: { p: P; mode: Mode }) {
  const [layout, setLayout] = useState<Layout>(rememberedLayout);
  const Variant = (LAYOUTS.find((l) => l.key === layout) ?? LAYOUTS[1]).Component;
  return (
    <div className="pt-page">
      <div className="pt-toolbar">
        <fieldset className="pt-segmented" aria-label="Layout">
          {LAYOUTS.map((l) => (
            <button
              key={l.key}
              type="button"
              aria-pressed={layout === l.key}
              className={layout === l.key ? 'on' : ''}
              onClick={() => {
                setLayout(l.key);
                try {
                  localStorage.setItem(LAYOUT_KEY, l.key);
                } catch {}
              }}
            >
              {l.name}
            </button>
          ))}
        </fieldset>
        {mode === 'team' && (
          <div className="pt-changes">
            {p.changes.length ? (
              <>
                <span className="fine">{p.changes.join(' · ')}</span>
                <Button variant="secondary" onClick={p.discard}>
                  Discard
                </Button>
                <Button onClick={() => void p.save()}>Save team</Button>
              </>
            ) : (
              <span className="fine">No unsaved changes</span>
            )}
          </div>
        )}
      </div>
      <Variant p={p} mode={mode} />
      {p.toast && (
        <output className="pt-toast" aria-live="polite">
          {p.toast}
        </output>
      )}
    </div>
  );
}

interface ProjectTeamProps {
  api: Api;
  project: Project;
  state: WorkspaceState;
  openSession: (sessionId: string, view?: 'diff') => void;
  openTeam: () => void;
  onSaved?: () => void;
}

/** The project's default team editor, opened from project settings. Sessions copy it at start. */
export function TeamPage(props: ProjectTeamProps) {
  const { project, state } = props;
  const p = useTeamModel({
    ...props,
    configs: state.agentConfigs ?? [],
    settings: agentSettingsFor(project, state.projectAgentSettings),
    tasks: [],
    needsScope: { projectId: project.id },
  });
  return (
    <section className="team-page" aria-labelledby="team-heading">
      <header className="team-page-header">
        <div>
          <p className="eyebrow">DEFAULT TEAM</p>
          <h1 id="team-heading">{project.name}</h1>
          <p className="fine">
            New multi-agent sessions start with this team. Running sessions keep their own copy.
          </p>
        </div>
      </header>
      {!project.path && (
        <p className="fine">
          Delegation needs a Git project directory; this project has none attached yet.
        </p>
      )}
      <TeamDiagram p={p} mode="team" />
    </section>
  );
}

/** A coordinated session's own team, as it was copied from the project when the session started. */
export function snapshotSettings(
  project: Project,
  session: Pick<AgentSession, 'configId' | 'orchestration'>,
): ProjectAgentSettings | null {
  const snapshot = session.orchestration;
  if (!snapshot) return null;
  return {
    projectId: project.id,
    coordinator: session.configId ? { configId: session.configId, note: '' } : null,
    workers: snapshot.workerConfigIds.map((configId) => ({
      configId,
      note: snapshot.workerNotes?.[configId] ?? '',
    })),
    defaultWorkerConfigId: snapshot.defaultWorkerConfigId,
    permission: snapshot.permission,
    maxActiveWorkers: snapshot.maxActiveWorkers,
    maxTasks: snapshot.maxTasks,
    maxTurnsPerTask: snapshot.maxTurnsPerTask,
    updatedAt: null,
  };
}

interface SessionTeamProps extends Omit<ProjectTeamProps, 'openTeam'> {
  sessionId: string;
  settings: ProjectAgentSettings;
}

/** Session details: the session's roster with each worker's tasks; Expand opens the diagram. */
export function SessionTeamCard(props: SessionTeamProps) {
  const { sessionId, settings, state } = props;
  const [expanded, setExpanded] = useState(false);
  const tasks = useMemo(
    () => (state.tasks ?? []).filter((task) => task.coordinatorSessionId === sessionId),
    [state.tasks, sessionId],
  );
  const p = useTeamModel({
    ...props,
    configs: state.agentConfigs ?? [],
    settings,
    tasks,
    needsScope: { sessionId },
    coordinatorSessionId: sessionId,
    openTeam: () => setExpanded(true),
  });
  return (
    <>
      <TeamCard p={p} />
      <p className="fine pt-team-card-foot">
        {settings.permission === 'auto' ? 'Auto-edit workers' : 'Workers ask before changes'} · up
        to {settings.maxActiveWorkers} in parallel
      </p>
      {expanded && (
        <SessionTeamDialog {...props} tasks={tasks} onClose={() => setExpanded(false)} />
      )}
    </>
  );
}

function SessionTeamDialog({
  onClose,
  tasks,
  ...props
}: SessionTeamProps & { tasks: AgentTask[]; onClose: () => void }) {
  const [view, setView] = useState<'diagram' | 'list'>('diagram');
  const revision = tasks.map((task) => `${task.id}:${task.status}:${task.updatedAt}`).join();
  const overlaps = useQuery({
    queryKey: ['overlaps', props.sessionId, revision],
    queryFn: ({ signal }) => props.api.overlaps(props.sessionId, signal),
    enabled: tasks.length > 1,
  });
  return (
    <Modal title="Session team" id="session-team" open pending={false} onClose={onClose}>
      <div className="session-team-dialog">
        <div className="pt-segmented" role="tablist" aria-label="Tasks view">
          {(['diagram', 'list'] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={view === value}
              className={view === value ? 'on' : ''}
              onClick={() => setView(value)}
            >
              {value === 'diagram' ? 'Diagram' : 'List'}
            </button>
          ))}
        </div>
        {view === 'diagram' ? (
          <CoordinatorDiagram
            {...props}
            tasks={tasks}
            overlaps={overlaps.data?.overlaps}
            openTeam={() => {}}
          />
        ) : (
          <TaskBoard
            tasks={tasks}
            configs={props.state.agentConfigs ?? []}
            sessions={props.state.sessions}
            overlaps={overlaps.data?.overlaps}
            openSession={props.openSession}
          />
        )}
      </div>
    </Modal>
  );
}

/** One coordinated session's tasks, live, in the chosen layout. */
export function CoordinatorDiagram({
  sessionId,
  overlaps,
  tasks,
  settings,
  ...props
}: ProjectTeamProps & {
  sessionId: string;
  tasks: AgentTask[];
  overlaps?: TaskOverlap[];
  /** The session's own team; the project default when omitted. */
  settings?: ProjectAgentSettings;
}) {
  const p = useTeamModel({
    ...props,
    configs: props.state.agentConfigs ?? [],
    settings: settings ?? agentSettingsFor(props.project, props.state.projectAgentSettings),
    tasks,
    overlaps,
    needsScope: { sessionId },
    coordinatorSessionId: sessionId,
  });
  return <TeamDiagram p={p} mode="live" />;
}
