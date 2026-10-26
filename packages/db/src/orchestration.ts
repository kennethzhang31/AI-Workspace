import { randomUUID } from 'node:crypto';
import {
  type AgentConfig,
  type AgentListing,
  type AgentMessage,
  type AgentMessageKind,
  type AgentPermission,
  type AgentRuntime,
  type AgentTask,
  type AgentTaskOutcome,
  type AgentTaskStatus,
  FINAL_TASK_STATUSES,
  ORCHESTRATION_LIMITS,
  type OrchestrationSnapshot,
  type ProjectAgentSettings,
  projectAgentSettingsInput,
  WorkspaceError,
} from '@ai-workspace/shared';
import type Database from 'better-sqlite3';

const configColumns =
  "id, name, description, runtime, model, effort, prompt, sha256, CASE status WHEN 'pending' THEN 'ok' ELSE status END AS status, error, created_at AS createdAt, updated_at AS updatedAt";
const settingsColumns =
  'project_id AS projectId, default_worker_config_id AS defaultWorkerConfigId, permission, max_active_workers AS maxActiveWorkers, max_tasks AS maxTasks, max_turns_per_task AS maxTurnsPerTask, updated_at AS updatedAt';
const taskColumns =
  't.id, t.coordinator_session_id AS coordinatorSessionId, t.worker_session_id AS workerSessionId, t.config_id AS configId, t.title, t.spec, t.status, t.outcome, t.summary, t.files, t.turns, t.cancel_requested AS cancelRequested, t.created_at AS createdAt, t.updated_at AS updatedAt, t.reported_at AS reportedAt';
const messageColumns =
  'id, task_id AS taskId, direction, kind, origin, body, in_reply_to AS inReplyTo, created_at AS createdAt, delivered_at AS deliveredAt';
type SettingsRow = Omit<ProjectAgentSettings, 'coordinator' | 'workers'>;
type TaskRow = Omit<
  AgentTask,
  'files' | 'cancelRequested' | 'lastMessage' | 'openQuestion' | 'branch' | 'baseRevision'
> & {
  files: string;
  cancelRequested: number;
};
/** Tasks that still hold a worker slot. */
const ACTIVE = "('queued','running','awaiting')";
const FINAL = `(${FINAL_TASK_STATUSES.map((status) => `'${status}'`).join(',')})`;

export const DEFAULT_CAPS = { maxActiveWorkers: 3, maxTasks: 8, maxTurnsPerTask: 20 } as const;

/** One agent file as the engine read it, for the index. */
export interface IndexedAgent {
  id: string;
  status: 'ok' | 'invalid';
  name: string;
  description: string;
  runtime: AgentConfig['runtime'];
  model: string;
  effort: string;
  prompt: string;
  sha256: string;
  error: string | null;
}

function clip(value: string, chars: number) {
  return value.length <= chars ? value : `${value.slice(0, chars - 1)}…`;
}

/** The agent index, per-project teams and settings, delegated tasks and their messages. */
export class OrchestrationStore {
  constructor(
    private readonly sql: Database.Database,
    private readonly now: () => Date,
  ) {}
  private timestamp() {
    return this.now().toISOString();
  }
  private transaction<T>(fn: () => T): T {
    return this.sql.transaction(fn).immediate();
  }
  private activity(type: string, data: Record<string, unknown>) {
    this.sql
      .prepare('INSERT INTO activity (type, run_id, created_at, data) VALUES (?, NULL, ?, ?)')
      .run(type, this.timestamp(), JSON.stringify(data));
  }

  /** Every indexed agent, including invalid and missing ones. */
  configs(): AgentConfig[] {
    return this.sql
      .prepare(`SELECT ${configColumns} FROM agent_configs ORDER BY lower(name), id`)
      .all() as AgentConfig[];
  }
  /** The library for workspace state: prompts stay out, team usage is counted. */
  listing(): AgentListing[] {
    const counts = this.teamCounts();
    return this.configs().map(({ prompt: _, ...config }) => ({
      ...config,
      usedBy: counts[config.id] ?? 0,
    }));
  }
  config(id: string): AgentConfig {
    const config = this.sql
      .prepare(`SELECT ${configColumns} FROM agent_configs WHERE id=?`)
      .get(id) as AgentConfig | undefined;
    if (!config) throw new WorkspaceError(404, 'Agent not found');
    return config;
  }
  /** An agent that can be selected or started; invalid and missing ones are refused. */
  usableConfig(id: string): AgentConfig {
    const config = this.config(id);
    if (config.status !== 'ok')
      throw new WorkspaceError(
        409,
        config.status === 'missing'
          ? `Agent "${config.name}" was removed`
          : `Agent "${config.name}" is invalid: ${config.error ?? 'fix its file'}`,
      );
    return config;
  }
  /** Rows from before agent files; the engine writes each one to a file and re-keys it. */
  pendingConfigs(): AgentConfig[] {
    return this.sql
      .prepare(`SELECT ${configColumns} FROM agent_configs WHERE status='pending' ORDER BY rowid`)
      .all() as AgentConfig[];
  }
  /** Adds or refreshes one agent file in the index. */
  indexAgent(agent: IndexedAgent): AgentConfig {
    const now = this.timestamp();
    const current = this.sql
      .prepare('SELECT sha256, status, name, runtime FROM agent_configs WHERE id=?')
      .get(agent.id) as
      | { sha256: string | null; status: string; name: string; runtime: string }
      | undefined;
    if (current?.sha256 === agent.sha256 && current.status === agent.status)
      return this.config(agent.id);
    // An invalid file keeps the last good runtime and name so old sessions still read well.
    const name = agent.status === 'ok' ? agent.name : agent.name || current?.name || agent.id;
    const runtime = agent.status === 'ok' ? agent.runtime : (current?.runtime ?? agent.runtime);
    this.sql
      .prepare(
        `INSERT INTO agent_configs (id, name, description, runtime, model, effort, prompt, sha256, status, error, created_at, updated_at)
         VALUES (@id, @name, @description, @runtime, @model, @effort, @prompt, @sha256, @status, @error, @now, @now)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description, runtime=excluded.runtime,
           model=excluded.model, effort=excluded.effort, prompt=excluded.prompt, sha256=excluded.sha256,
           status=excluded.status, error=excluded.error, updated_at=excluded.updated_at`,
      )
      .run({ ...agent, name, runtime, now });
    this.activity(current ? 'agent.config.updated' : 'agent.config.created', {
      configId: agent.id,
      status: agent.status,
    });
    return this.config(agent.id);
  }
  /** A file that disappeared: kept as `missing` while anything refers to it, else removed. */
  forgetAgent(id: string) {
    this.transaction(() => {
      const current = this.sql.prepare('SELECT status FROM agent_configs WHERE id=?').get(id) as
        | { status: string }
        | undefined;
      if (!current || current.status === 'pending') return;
      if (this.inUse(id)) {
        if (current.status === 'missing') return;
        this.sql
          .prepare("UPDATE agent_configs SET status='missing', error=NULL, updated_at=? WHERE id=?")
          .run(this.timestamp(), id);
      } else this.sql.prepare('DELETE FROM agent_configs WHERE id=?').run(id);
      this.activity('agent.config.deleted', { configId: id });
    });
  }
  /**
   * Re-keys agents in one transaction, for example legacy UUIDs to file name stems. Every
   * reference moves with them, including coordinator snapshots.
   */
  renameConfigs(renames: Map<string, string>) {
    if (!renames.size) return;
    const swap = (id: string) => renames.get(id) ?? id;
    this.transaction(() => {
      this.sql.pragma('defer_foreign_keys = ON');
      for (const [from, to] of renames) {
        this.sql.prepare('UPDATE agent_configs SET id=? WHERE id=?').run(to, from);
        this.sql
          .prepare('UPDATE project_agent_members SET config_id=? WHERE config_id=?')
          .run(to, from);
        this.sql
          .prepare(
            'UPDATE project_agent_settings SET default_worker_config_id=? WHERE default_worker_config_id=?',
          )
          .run(to, from);
        this.sql.prepare('UPDATE agent_sessions SET config_id=? WHERE config_id=?').run(to, from);
        this.sql.prepare('UPDATE agent_tasks SET config_id=? WHERE config_id=?').run(to, from);
      }
      const snapshots = this.sql
        .prepare(
          'SELECT session_id AS sessionId, orchestration, agent_snapshot AS agent FROM agent_sessions WHERE orchestration IS NOT NULL OR agent_snapshot IS NOT NULL',
        )
        .all() as { sessionId: string; orchestration: string | null; agent: string | null }[];
      const update = this.sql.prepare(
        'UPDATE agent_sessions SET orchestration=?, agent_snapshot=? WHERE session_id=?',
      );
      for (const row of snapshots) {
        const orchestration = row.orchestration
          ? (JSON.parse(row.orchestration) as OrchestrationSnapshot)
          : null;
        const agent = row.agent ? (JSON.parse(row.agent) as { configId: string }) : null;
        update.run(
          orchestration &&
            JSON.stringify({
              ...orchestration,
              workerConfigIds: orchestration.workerConfigIds.map(swap),
              defaultWorkerConfigId: swap(orchestration.defaultWorkerConfigId),
              ...(orchestration.workerNotes
                ? {
                    workerNotes: Object.fromEntries(
                      Object.entries(orchestration.workerNotes).map(([id, note]) => [
                        swap(id),
                        note,
                      ]),
                    ),
                  }
                : {}),
            }),
          agent && JSON.stringify({ ...agent, configId: swap(agent.configId) }),
          row.sessionId,
        );
      }
      this.activity('agent.config.renamed', { renames: Object.fromEntries(renames) });
    });
  }
  /** Names of projects whose team includes the agent. */
  teamsUsing(id: string): string[] {
    return (
      this.sql
        .prepare(
          `SELECT DISTINCT p.name FROM projects p
           WHERE EXISTS (SELECT 1 FROM project_agent_members m WHERE m.project_id=p.id AND m.config_id=@id)
              OR EXISTS (SELECT 1 FROM project_agent_settings s WHERE s.project_id=p.id AND s.default_worker_config_id=@id)
           ORDER BY p.name`,
        )
        .all({ id }) as { name: string }[]
    ).map((row) => row.name);
  }
  /** How many projects' teams include each agent, for the library cards. */
  teamCounts(): Record<string, number> {
    const rows = this.sql
      .prepare(
        'SELECT config_id AS id, COUNT(DISTINCT project_id) AS count FROM project_agent_members GROUP BY config_id',
      )
      .all() as { id: string; count: number }[];
    return Object.fromEntries(rows.map((row) => [row.id, row.count]));
  }
  /** Whether any session or task ran this agent, so its runtime is bound to native threads. */
  usedBySessions(id: string) {
    return !!this.sql
      .prepare(
        `SELECT 1 FROM agent_sessions WHERE config_id=@id
         UNION ALL SELECT 1 FROM agent_tasks WHERE config_id=@id LIMIT 1`,
      )
      .get({ id });
  }
  inUse(id: string) {
    return !!this.sql
      .prepare(
        `SELECT 1 FROM agent_sessions WHERE config_id=@id
         UNION ALL SELECT 1 FROM agent_tasks WHERE config_id=@id
         UNION ALL SELECT 1 FROM project_agent_members WHERE config_id=@id
         UNION ALL SELECT 1 FROM project_agent_settings WHERE default_worker_config_id=@id
         LIMIT 1`,
      )
      .get({ id });
  }

  private members(projectId: string) {
    return this.sql
      .prepare(
        'SELECT config_id AS configId, role, note FROM project_agent_members WHERE project_id=? ORDER BY role, position',
      )
      .all(projectId) as { configId: string; role: 'coordinator' | 'worker'; note: string }[];
  }
  private withTeam(row: SettingsRow): ProjectAgentSettings {
    const members = this.members(row.projectId);
    const coordinator = members.find((member) => member.role === 'coordinator');
    return {
      ...row,
      coordinator: coordinator ? { configId: coordinator.configId, note: coordinator.note } : null,
      workers: members
        .filter((member) => member.role === 'worker')
        .map(({ configId, note }) => ({ configId, note })),
    };
  }
  /** Stored settings, or the defaults for a project that has never saved any. */
  projectSettings(projectId: string): ProjectAgentSettings {
    const row = this.sql
      .prepare(`SELECT ${settingsColumns} FROM project_agent_settings WHERE project_id=?`)
      .get(projectId) as SettingsRow | undefined;
    if (row) return this.withTeam(row);
    if (!this.sql.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId))
      throw new WorkspaceError(404, 'Project not found');
    return {
      projectId,
      coordinator: null,
      workers: [],
      defaultWorkerConfigId: null,
      permission: 'ask',
      ...DEFAULT_CAPS,
      updatedAt: null,
    };
  }
  allProjectSettings(): ProjectAgentSettings[] {
    return (
      this.sql
        .prepare(`SELECT ${settingsColumns} FROM project_agent_settings ORDER BY rowid`)
        .all() as SettingsRow[]
    ).map((row) => this.withTeam(row));
  }
  saveProjectSettings(projectId: string, input: unknown): ProjectAgentSettings {
    const values = projectAgentSettingsInput.parse(input);
    return this.transaction(() => {
      const before = this.projectSettings(projectId);
      const kept = new Set([
        ...(before.coordinator ? [before.coordinator.configId] : []),
        ...before.workers.map((member) => member.configId),
      ]);
      const workers = values.workers.filter(
        (member, index) =>
          values.workers.findIndex((other) => other.configId === member.configId) === index,
      );
      // New team members must be usable; an existing member whose file broke may stay.
      for (const id of [
        ...workers.map((member) => member.configId),
        values.coordinator?.configId,
        values.defaultWorkerConfigId,
      ].filter((id): id is string => !!id))
        if (kept.has(id)) this.config(id);
        else this.usableConfig(id);
      if (
        values.defaultWorkerConfigId &&
        workers.length &&
        !workers.some((member) => member.configId === values.defaultWorkerConfigId)
      )
        throw new WorkspaceError(400, 'The default worker must be one of the team workers');
      const now = this.timestamp();
      this.sql
        .prepare(
          `INSERT INTO project_agent_settings (project_id, default_worker_config_id, permission, max_active_workers, max_tasks, max_turns_per_task, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET default_worker_config_id=excluded.default_worker_config_id,
             permission=excluded.permission, max_active_workers=excluded.max_active_workers,
             max_tasks=excluded.max_tasks, max_turns_per_task=excluded.max_turns_per_task, updated_at=excluded.updated_at`,
        )
        .run(
          projectId,
          values.defaultWorkerConfigId,
          values.permission,
          values.maxActiveWorkers,
          values.maxTasks,
          values.maxTurnsPerTask,
          now,
        );
      this.sql.prepare('DELETE FROM project_agent_members WHERE project_id=?').run(projectId);
      const insert = this.sql.prepare(
        'INSERT INTO project_agent_members (project_id, config_id, role, note, position) VALUES (?, ?, ?, ?, ?)',
      );
      if (values.coordinator)
        insert.run(
          projectId,
          values.coordinator.configId,
          'coordinator',
          values.coordinator.note,
          0,
        );
      workers.forEach((member, index) => {
        insert.run(projectId, member.configId, 'worker', member.note, index);
      });
      this.activity('project.agentSettings.updated', { projectId });
      return this.projectSettings(projectId);
    });
  }

  private hydrate(row: TaskRow): AgentTask {
    const last = this.sql
      .prepare(
        "SELECT kind, body, created_at AS createdAt FROM agent_messages WHERE task_id=? AND direction='up' ORDER BY rowid DESC LIMIT 1",
      )
      .get(row.id) as AgentTask['lastMessage'] | undefined;
    const question = this.sql
      .prepare(
        `SELECT q.id, q.body, q.created_at AS createdAt FROM agent_messages q
         WHERE q.task_id=? AND q.kind='question' AND q.direction='up'
           AND NOT EXISTS (SELECT 1 FROM agent_messages a WHERE a.in_reply_to=q.id)
         ORDER BY q.rowid DESC LIMIT 1`,
      )
      .get(row.id) as AgentTask['openQuestion'] | undefined;
    const worktree = this.sql
      .prepare(
        'SELECT branch, base_revision AS baseRevision FROM agent_sessions WHERE session_id=?',
      )
      .get(row.workerSessionId) as
      | { branch: string | null; baseRevision: string | null }
      | undefined;
    return {
      ...row,
      branch: worktree?.branch ?? null,
      baseRevision: worktree?.baseRevision ?? null,
      files: JSON.parse(row.files) as string[],
      cancelRequested: row.cancelRequested === 1,
      lastMessage: last ? { ...last, body: clip(last.body, 400) } : null,
      openQuestion: question && !FINAL_TASK_STATUSES.includes(row.status) ? question : null,
    };
  }
  tasks(coordinatorSessionId?: string): AgentTask[] {
    const rows = (
      coordinatorSessionId
        ? this.sql
            .prepare(
              `SELECT ${taskColumns} FROM agent_tasks t WHERE t.coordinator_session_id=? ORDER BY t.rowid`,
            )
            .all(coordinatorSessionId)
        : this.sql.prepare(`SELECT ${taskColumns} FROM agent_tasks t ORDER BY t.rowid`).all()
    ) as TaskRow[];
    return rows.map((row) => this.hydrate(row));
  }
  task(id: string): AgentTask {
    const row = this.sql.prepare(`SELECT ${taskColumns} FROM agent_tasks t WHERE t.id=?`).get(id) as
      | TaskRow
      | undefined;
    if (!row) throw new WorkspaceError(404, 'Task not found');
    return this.hydrate(row);
  }
  taskForWorker(workerSessionId: string): AgentTask | null {
    const row = this.sql
      .prepare(`SELECT ${taskColumns} FROM agent_tasks t WHERE t.worker_session_id=?`)
      .get(workerSessionId) as TaskRow | undefined;
    return row ? this.hydrate(row) : null;
  }

  /**
   * Creates a worker session nested under its coordinator plus its task, atomically and within
   * the coordinator's caps.
   */
  createTask(input: {
    coordinatorSessionId: string;
    configId: string;
    runtime: AgentRuntime;
    permission: AgentPermission;
    title: string;
    spec: string;
    caps: OrchestrationSnapshot;
  }): AgentTask {
    return this.transaction(() => {
      const coordinator = this.sql
        .prepare(
          "SELECT s.project_id AS projectId FROM sessions s JOIN agent_sessions a ON a.session_id=s.id WHERE s.id=? AND a.role='coordinator'",
        )
        .get(input.coordinatorSessionId) as { projectId: string } | undefined;
      if (!coordinator) throw new WorkspaceError(404, 'Coordinator session not found');
      const counts = this.sql
        .prepare(
          `SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ${ACTIVE} THEN 1 ELSE 0 END) AS active
           FROM agent_tasks WHERE coordinator_session_id=?`,
        )
        .get(input.coordinatorSessionId) as { total: number; active: number | null };
      if ((counts.active ?? 0) >= input.caps.maxActiveWorkers)
        throw new WorkspaceError(
          409,
          `busy: ${counts.active} of ${input.caps.maxActiveWorkers} workers are already active`,
        );
      if (counts.total >= input.caps.maxTasks)
        throw new WorkspaceError(409, `Task cap reached (${input.caps.maxTasks} tasks)`);
      const now = this.timestamp();
      const sessionId = randomUUID();
      const taskId = randomUUID();
      const title = clip(input.title.trim(), ORCHESTRATION_LIMITS.titleChars);
      this.sql
        .prepare(
          'INSERT INTO sessions (id, project_id, title, created_at, parent_session_id) VALUES (?, ?, ?, ?, ?)',
        )
        .run(sessionId, coordinator.projectId, title, now, input.coordinatorSessionId);
      this.sql
        .prepare(
          `INSERT INTO agent_sessions (session_id, role, config_id, runtime, permission, status, updated_at)
           VALUES (?, 'worker', ?, ?, ?, 'idle', ?)`,
        )
        .run(sessionId, input.configId, input.runtime, input.permission, now);
      this.sql
        .prepare(
          `INSERT INTO agent_tasks (id, coordinator_session_id, worker_session_id, config_id, title, spec, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(
          taskId,
          input.coordinatorSessionId,
          sessionId,
          input.configId,
          title,
          input.spec,
          now,
          now,
        );
      this.activity('session.created', { sessionId });
      this.activity('agent.task.created', {
        taskId,
        coordinatorSessionId: input.coordinatorSessionId,
        workerSessionId: sessionId,
      });
      return this.task(taskId);
    });
  }
  /** Removes a task that never started (for example, its worktree could not be created). */
  abandonTask(taskId: string, reason: string): AgentTask {
    return this.setStatus(taskId, 'failed', { outcome: 'failed', summary: reason });
  }
  /** Moves a task between states; a final task never changes again. */
  setStatus(
    taskId: string,
    status: AgentTaskStatus,
    extra: { outcome?: AgentTaskOutcome; summary?: string | null } = {},
  ): AgentTask {
    return this.transaction(() => {
      const current = this.task(taskId);
      if (FINAL_TASK_STATUSES.includes(current.status) || current.status === status) return current;
      this.sql
        .prepare(
          'UPDATE agent_tasks SET status=?, outcome=COALESCE(?, outcome), summary=COALESCE(?, summary), updated_at=? WHERE id=?',
        )
        .run(
          status,
          extra.outcome ?? null,
          extra.summary == null ? null : clip(extra.summary, ORCHESTRATION_LIMITS.summaryChars),
          this.timestamp(),
          taskId,
        );
      this.activity(`agent.task.${status}`, { taskId });
      return this.task(taskId);
    });
  }
  /**
   * The worker's single completion report, keyed by task and worker session. A second call, or
   * one from another session, changes nothing.
   */
  report(
    taskId: string,
    workerSessionId: string,
    values: { outcome: 'succeeded' | 'failed'; summary: string; files: string[] },
  ): AgentTask {
    return this.transaction(() => {
      const now = this.timestamp();
      const changed = this.sql
        .prepare(
          `UPDATE agent_tasks SET status='completed', outcome=?, summary=?, files=?, reported_at=?, updated_at=?
           WHERE id=? AND worker_session_id=? AND reported_at IS NULL AND status NOT IN ${FINAL}`,
        )
        .run(
          values.outcome,
          clip(values.summary, ORCHESTRATION_LIMITS.summaryChars),
          JSON.stringify(values.files.slice(0, ORCHESTRATION_LIMITS.files)),
          now,
          now,
          taskId,
          workerSessionId,
        ).changes;
      if (!changed) throw new WorkspaceError(409, 'This task has already been reported or closed');
      this.activity('agent.task.completed', { taskId, outcome: values.outcome });
      return this.task(taskId);
    });
  }
  countTurn(taskId: string, by = 1): AgentTask {
    this.sql
      .prepare('UPDATE agent_tasks SET turns=MAX(0, turns+?), updated_at=? WHERE id=?')
      .run(by, this.timestamp(), taskId);
    return this.task(taskId);
  }
  requestCancel(taskId: string): AgentTask {
    this.sql
      .prepare(
        `UPDATE agent_tasks SET cancel_requested=1, updated_at=? WHERE id=? AND status NOT IN ${FINAL}`,
      )
      .run(this.timestamp(), taskId);
    return this.task(taskId);
  }

  message(id: string): AgentMessage {
    const message = this.sql
      .prepare(`SELECT ${messageColumns} FROM agent_messages WHERE id=?`)
      .get(id) as AgentMessage | undefined;
    if (!message) throw new WorkspaceError(404, 'Message not found');
    return message;
  }
  addMessage(input: {
    taskId: string;
    direction: 'up' | 'down';
    kind: AgentMessageKind;
    origin: AgentMessage['origin'];
    body: string;
    inReplyTo?: string | null;
    delivered?: boolean;
  }): AgentMessage {
    const now = this.timestamp();
    const message: AgentMessage = {
      id: randomUUID(),
      taskId: input.taskId,
      direction: input.direction,
      kind: input.kind,
      origin: input.origin,
      body: clip(input.body, ORCHESTRATION_LIMITS.messageChars),
      inReplyTo: input.inReplyTo ?? null,
      createdAt: now,
      deliveredAt: input.delivered ? now : null,
    };
    this.sql
      .prepare(
        'INSERT INTO agent_messages (id, task_id, direction, kind, origin, body, in_reply_to, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        message.id,
        message.taskId,
        message.direction,
        message.kind,
        message.origin,
        message.body,
        message.inReplyTo,
        now,
        message.deliveredAt,
      );
    return message;
  }
  /** The coordinator's answer to a question, if it has given one. */
  answerTo(questionId: string): AgentMessage | null {
    return (
      (this.sql
        .prepare(
          `SELECT ${messageColumns} FROM agent_messages WHERE in_reply_to=? AND direction='down' ORDER BY rowid LIMIT 1`,
        )
        .get(questionId) as AgentMessage | undefined) ?? null
    );
  }
  /** Upward messages the coordinator has not seen yet. */
  undeliveredUp(coordinatorSessionId: string, taskIds?: string[]): AgentMessage[] {
    const messages = this.sql
      .prepare(
        `SELECT m.id, m.task_id AS taskId, m.direction, m.kind, m.origin, m.body, m.in_reply_to AS inReplyTo, m.created_at AS createdAt, m.delivered_at AS deliveredAt
         FROM agent_messages m JOIN agent_tasks t ON t.id=m.task_id
         WHERE t.coordinator_session_id=? AND m.direction='up' AND m.delivered_at IS NULL ORDER BY m.rowid`,
      )
      .all(coordinatorSessionId) as AgentMessage[];
    return taskIds ? messages.filter((message) => taskIds.includes(message.taskId)) : messages;
  }
  /** Downward messages queued for a worker's next turn. */
  undeliveredDown(taskId: string): AgentMessage[] {
    return this.sql
      .prepare(
        `SELECT ${messageColumns} FROM agent_messages WHERE task_id=? AND direction='down' AND delivered_at IS NULL ORDER BY rowid`,
      )
      .all(taskId) as AgentMessage[];
  }
  markDelivered(ids: string[]) {
    const now = this.timestamp();
    const update = this.sql.prepare(
      'UPDATE agent_messages SET delivered_at=? WHERE id=? AND delivered_at IS NULL',
    );
    this.transaction(() => {
      for (const id of ids) update.run(now, id);
    });
  }
  markUndelivered(ids: string[]) {
    const update = this.sql.prepare('UPDATE agent_messages SET delivered_at=NULL WHERE id=?');
    this.transaction(() => {
      for (const id of ids) update.run(id);
    });
  }
  openQuestions(coordinatorSessionIds: string[]): AgentMessage[] {
    if (!coordinatorSessionIds.length) return [];
    return this.sql
      .prepare(
        `SELECT q.id, q.task_id AS taskId, q.direction, q.kind, q.origin, q.body, q.in_reply_to AS inReplyTo, q.created_at AS createdAt, q.delivered_at AS deliveredAt
         FROM agent_messages q JOIN agent_tasks t ON t.id=q.task_id
         WHERE t.coordinator_session_id IN (${coordinatorSessionIds.map(() => '?').join(',')})
           AND q.kind='question' AND q.direction='up' AND t.status NOT IN ${FINAL}
           AND NOT EXISTS (SELECT 1 FROM agent_messages a WHERE a.in_reply_to=q.id)
         ORDER BY q.rowid`,
      )
      .all(...coordinatorSessionIds) as AgentMessage[];
  }

  /**
   * After an engine restart no in-engine worker is attached, so unfinished tasks become
   * interrupted. A worker whose runner unit is still active keeps its task.
   */
  recover() {
    this.transaction(() => {
      const interrupted = this.sql
        .prepare(
          `SELECT id FROM agent_tasks WHERE status IN ${ACTIVE} AND worker_session_id NOT IN
             (SELECT l.session_id FROM live_runs l JOIN runs r ON r.id=l.run_id WHERE r.status IN ('created','running','cancelPending'))`,
        )
        .all() as { id: string }[];
      for (const { id } of interrupted) {
        this.sql
          .prepare("UPDATE agent_tasks SET status='interrupted', updated_at=? WHERE id=?")
          .run(this.timestamp(), id);
        this.addMessage({
          taskId: id,
          direction: 'up',
          kind: 'status',
          origin: 'engine',
          body: 'The engine restarted while this task was running. Nothing restarts automatically.',
        });
      }
    });
  }
}
