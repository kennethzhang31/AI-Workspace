import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AgentItem,
  AgentRuntime,
  AgentStatus,
  LiveCommand,
  RunStatus,
} from '@ai-workspace/shared';
import {
  type Activity,
  type Appearance,
  type Approval,
  type ApprovalConsumptionReceipt,
  type ApprovalObservation,
  appearanceInput,
  approvalConsumptionInput,
  approvalConsumptionReceiptInput,
  DEFAULT_APPEARANCE,
  decisionInput,
  jsonObject,
  LIVE_LIMITS,
  liveApprovalOperation,
  liveCommandInput,
  liveEventInput,
  MAX_EVENT_BYTES,
  type Project,
  projectInput,
  projectUpdateInput,
  type Run,
  type RunnerAck,
  type RunnerMessage,
  type RunnerScope,
  rejectForbiddenJsonKeys,
  requestIdInput,
  runInput,
  runnerEventInput,
  runnerMessageInput,
  type Session,
  sessionInput,
  WorkspaceError,
  type WorkspaceState,
  type WritingSettings,
  writingSettingsSchema,
} from '@ai-workspace/shared';
import Database from 'better-sqlite3';
import { and, eq, gt, sql } from 'drizzle-orm';
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { z } from 'zod';
import { AgentStore } from './agent.js';
import { ChatStore } from './chat.js';
import { EvalStore, evalSessionSql } from './evals.js';
import { MailStore } from './mail.js';
import { OrchestrationStore } from './orchestration.js';

export type { MailBody, MailFolders, MailHeader } from './mail.js';
export { snippetOf } from './mail.js';
export type { IndexedAgent } from './orchestration.js';

import * as schema from './schema.js';

/** The condition, over `sessions`, for an eval run's hidden coordinator and its task sessions. */
const EVAL_SESSIONS = sql.raw(evalSessionSql());

// Canonical JSON binds fingerprints and delivery deduplication to exact JSON values.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new WorkspaceError(400, 'Payload must be JSON');
  return encoded;
}
function bounded(value: unknown): string {
  rejectForbiddenJsonKeys(value);
  const encoded = JSON.stringify(value);
  if (!encoded || Buffer.byteLength(encoded) > MAX_EVENT_BYTES)
    throw new WorkspaceError(413, 'Payload too large');
  const decoded: unknown = JSON.parse(encoded);
  if (canonical(decoded) !== canonical(value))
    throw new WorkspaceError(400, 'Payload must be JSON');
  return canonical(decoded);
}
export function fingerprintOperation(operation: Record<string, unknown>): string {
  return createHash('sha256')
    .update(bounded(jsonObject.parse(operation)))
    .digest('hex');
}
const terminal = new Set(['cancelled', 'completed', 'failed', 'runtimeUnavailable']);
/** The stored form of a runner shutdown command. */
const SHUTDOWN_PAYLOAD = JSON.stringify({ type: 'shutdown' });
/** What a committed live change means for a session's subscribers and orchestration hooks. */
export interface LiveEffect {
  sessionId: string;
  items: AgentItem[];
  deltas: { itemId: string; text: string }[];
  /** Items were removed or many changed: subscribers get a fresh snapshot. */
  snapshot: boolean;
  status?: AgentStatus;
  turnEnded?: { outcome: 'completed' | 'interrupted' | 'failed' | 'refused'; error: string | null };
}
/** A runner unit the supervisor starts for a live session. */
export interface LiveJob {
  kind: 'live';
  runId: string;
  incarnationId: string;
  unitName: string;
  status: 'created' | 'running' | 'cancelPending';
  invocationId: string | null;
  runtime: AgentRuntime;
  projectId: string;
  cwd: string;
}
export interface LiveRun {
  runId: string;
  incarnationId: string;
  sessionId: string;
  status: RunStatus;
  runtime: AgentRuntime;
  cwd: string;
}
/** Receipts kept per live incarnation; only the newest can still be resent by its outbox. */
const LIVE_RECEIPTS = 64;
export interface ManagedJob {
  runId: string;
  incarnationId: string;
  unitName: string;
  status: 'created' | 'running' | 'cancelPending';
  invocationId: string | null;
  prompt: string;
  instructions: string;
  runtime: 'claude' | 'codex';
  projectId: string;
  mode: 'text-only' | 'repository';
  directory: string | null;
  rootDev: string | null;
  rootIno: string | null;
}
const managedFields = {
  sessionId: z.string().uuid(),
  prompt: z.string().trim().min(1).max(8000),
  runtime: z.enum(['claude', 'codex']).default('codex'),
};
const managedRunInput = z
  .object({ ...managedFields, mode: z.literal('text-only').default('text-only') })
  .strict();
const repositoryRunInput = z
  .object({ ...managedFields, mode: z.literal('repository').default('repository') })
  .strict();
type ManagedProject = { projectId: string; path: string | null; instructions: string };
type RootSnapshot = { directory: string; rootDev: string; rootIno: string };
const managedIdentityInput = z.object({
  incarnationId: z.string().uuid(),
  unitName: z.string().min(1).max(200),
  invocationId: z.string().regex(/^[a-f0-9]{32}$/),
});
export class Store {
  readonly chat: ChatStore;
  readonly mail: MailStore;
  readonly agent: AgentStore;
  readonly orchestration: OrchestrationStore;
  readonly evals: EvalStore;
  readonly sqlite: Database.Database;
  readonly db: BetterSQLite3Database;
  constructor(
    filename: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.sqlite = new Database(filename);
    this.sqlite.pragma('journal_mode = WAL');
    this.sqlite.pragma('synchronous = FULL');
    this.sqlite.pragma('foreign_keys = ON');
    this.sqlite.pragma('busy_timeout = 5000');
    this.db = drizzle(this.sqlite);
    try {
      migrate(this.db, {
        migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)),
      });
    } catch (error) {
      this.sqlite.close();
      throw error;
    }
    this.chat = new ChatStore(this.sqlite, this.now);
    this.mail = new MailStore(this.sqlite, this.now);
    this.agent = new AgentStore(this.sqlite, this.now);
    this.orchestration = new OrchestrationStore(this.sqlite, this.now);
    this.evals = new EvalStore(this.sqlite, this.now);
  }
  close() {
    this.sqlite.close();
  }
  private timestamp() {
    return this.now().toISOString();
  }
  private transaction<T>(fn: () => T): T {
    return this.sqlite.transaction(fn).immediate();
  }
  private activity(type: string, runId: string | null, data: Record<string, unknown>) {
    this.db
      .insert(schema.activity)
      .values({ type, runId, createdAt: this.timestamp(), data })
      .run();
  }
  private run(id: string): Run {
    const run = this.db
      .select(schema.runView)
      .from(schema.runs)
      .where(eq(schema.runs.id, id))
      .get();
    if (!run) throw new WorkspaceError(404, 'Run not found');
    return run;
  }
  private current(runId: string, incarnationId: string): Run {
    const run = this.run(runId);
    if (run.incarnationId !== incarnationId || terminal.has(run.status))
      throw new WorkspaceError(409, 'Stale or inactive incarnation');
    return run;
  }
  async createProject(input: unknown): Promise<Project> {
    const values = projectInput.parse(input);
    await this.validateDirectory(values.path);
    return this.transaction(() => {
      const project = {
        id: randomUUID(),
        ...values,
        path: values.path ?? null,
        createdAt: this.timestamp(),
      };
      this.db.insert(schema.projects).values(project).run();
      this.activity('project.created', null, { projectId: project.id });
      return project;
    });
  }
  private async validateDirectory(path: string | null | undefined) {
    if (path != null && (!isAbsolute(path) || !(await stat(path).catch(() => null))?.isDirectory()))
      throw new WorkspaceError(400, 'Project path must be an existing absolute directory');
  }
  async updateProject(id: string, input: unknown): Promise<Project> {
    const values = projectUpdateInput.parse(input);
    const getProject = () => {
      const project = this.db
        .select(schema.projectView)
        .from(schema.projects)
        .where(eq(schema.projects.id, id))
        .get();
      if (!project) throw new WorkspaceError(404, 'Project not found');
      return project;
    };
    const previous = getProject();
    if (values.path !== undefined && values.path !== previous.path)
      await this.validateDirectory(values.path);
    return this.transaction(() => {
      const project = getProject();
      const path = values.path === undefined ? project.path : values.path;
      // Directory metadata cannot be rebound underneath an active operation.
      if (
        path !== project.path &&
        this.sqlite
          .prepare(
            "SELECT id FROM runs WHERE project_id=? AND status IN ('created','running','cancelPending')",
          )
          .get(id)
      )
        throw new WorkspaceError(409, 'Cannot change directory while project has an active run');
      this.db
        .update(schema.projects)
        .set({ path, instructions: values.instructions })
        .where(eq(schema.projects.id, id))
        .run();
      this.activity('project.updated', null, { projectId: id });
      return { ...project, path, instructions: values.instructions };
    });
  }
  project(id: string): Project {
    const project = this.db
      .select(schema.projectView)
      .from(schema.projects)
      .where(eq(schema.projects.id, id))
      .get();
    if (!project) throw new WorkspaceError(404, 'Project not found');
    return project;
  }
  sessionsOf(projectId: string): Session[] {
    return this.db
      .select()
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.projectId, projectId),
          sql`${schema.sessions.id} NOT IN (SELECT id FROM sessions WHERE ${EVAL_SESSIONS})`,
        ),
      )
      .orderBy(sql`rowid`)
      .all();
  }
  createSession(input: unknown): Session {
    const values = sessionInput.parse(input);
    return this.transaction(() => {
      if (
        !this.db
          .select({ id: schema.projects.id })
          .from(schema.projects)
          .where(eq(schema.projects.id, values.projectId))
          .get()
      )
        throw new WorkspaceError(404, 'Project not found');
      const session = { id: randomUUID(), ...values, createdAt: this.timestamp() };
      this.db.insert(schema.sessions).values(session).run();
      this.activity('session.created', null, { sessionId: session.id });
      return session;
    });
  }
  /**
   * The sessions a delete of `sessionId` removes: the session and, under a coordinator, its
   * workers and their attempts. Throws when the session is unknown, is a worker, or any session
   * in the tree is still working, by its stored status, an active run, or `running`.
   */
  sessionDeletion(
    sessionId: string,
    running: (id: string) => boolean,
    options: { runnerUnits?: 'refuse' | 'ignore' } = {},
  ): string[] {
    const ids = this.sessionTree(sessionId);
    const list = ids.map(() => '?').join(',');
    const busy = this.sqlite
      .prepare(
        `SELECT 1 FROM agent_sessions WHERE session_id IN (${list}) AND status!='idle'
         UNION ALL SELECT 1 FROM runs WHERE session_id IN (${list}) AND kind='managed' AND status IN ('created','running','cancelPending')
         LIMIT 1`,
      )
      .get(...ids, ...ids);
    if (busy || ids.some((id) => running(id)))
      throw new WorkspaceError(
        409,
        'A session in this tree is still working. Stop it before deleting.',
      );
    // A runner unit of an idle session is stopped by the caller first; refused here if it is up.
    const units =
      options.runnerUnits === 'ignore'
        ? undefined
        : this.sqlite
            .prepare(
              `SELECT 1 FROM runs WHERE session_id IN (${list}) AND kind='live' AND status IN ('created','running','cancelPending') LIMIT 1`,
            )
            .get(...ids);
    if (units)
      throw new WorkspaceError(
        409,
        'This session is shutting down its runner. Try again when it has stopped.',
      );
    return ids;
  }
  /** Whether a runner unit has a shutdown queued, so it is exiting and takes no more turns. */
  hasLiveShutdown(runId: string): boolean {
    return !!this.sqlite
      .prepare('SELECT 1 FROM live_commands WHERE run_id=? AND payload=?')
      .get(runId, SHUTDOWN_PAYLOAD);
  }
  /** Withdraws a shutdown the runner has not been sent yet, so a refused delete leaves it running. */
  withdrawLiveShutdown(runId: string): void {
    this.sqlite
      .prepare(
        'DELETE FROM live_commands WHERE run_id=? AND payload=? AND id > (SELECT command_cursor FROM live_runs WHERE run_id=?)',
      )
      .run(runId, SHUTDOWN_PAYLOAD, runId);
  }
  /** Live runner units of a session tree whose session is idle: they stay up until stopped. */
  idleLiveRuns(sessionIds: string[]): LiveRun[] {
    const list = sessionIds.map(() => '?').join(',');
    return this.sqlite
      .prepare(
        `SELECT l.run_id AS runId, l.incarnation_id AS incarnationId, l.session_id AS sessionId, r.status, r.runtime, l.cwd
         FROM live_runs l JOIN runs r ON r.id=l.run_id LEFT JOIN agent_sessions a ON a.session_id=l.session_id
         WHERE l.session_id IN (${list}) AND COALESCE(a.status,'idle')='idle' AND r.status IN ('created','running','cancelPending')`,
      )
      .all(...sessionIds) as LiveRun[];
  }
  /** The session and its workers, for a session that may be deleted; refuses a worker. */
  sessionTree(sessionId: string): string[] {
    const root = this.sqlite
      .prepare('SELECT parent_session_id AS parentSessionId FROM sessions WHERE id=?')
      .get(sessionId) as { parentSessionId: string | null } | undefined;
    if (!root) throw new WorkspaceError(404, 'Session not found');
    const isWorker = this.sqlite
      .prepare(
        'SELECT 1 FROM agent_tasks WHERE worker_session_id=? UNION ALL SELECT 1 FROM agent_task_attempts WHERE worker_session_id=? LIMIT 1',
      )
      .get(sessionId, sessionId);
    if (root.parentSessionId !== null || isWorker)
      throw new WorkspaceError(
        409,
        'This is a worker session. Delete its coordinator to remove it.',
      );
    const ids = [sessionId];
    const seen = new Set(ids);
    for (let i = 0; i < ids.length; i++) {
      const children = this.sqlite
        .prepare(
          `SELECT id FROM sessions WHERE parent_session_id=?
           UNION SELECT worker_session_id AS id FROM agent_tasks WHERE coordinator_session_id=?
           UNION SELECT a.worker_session_id AS id FROM agent_task_attempts a JOIN agent_tasks t ON t.id=a.task_id WHERE t.coordinator_session_id=?`,
        )
        .all(ids[i], ids[i], ids[i]) as { id: string }[];
      for (const { id } of children)
        if (!seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
    }
    return ids;
  }
  /**
   * Permanently deletes a session tree in one transaction, after the same checks as
   * `sessionDeletion`, in foreign-key order. Project memory is kept with its session link
   * cleared; outcome rows and activity tied to the deleted runs, sessions or tasks are
   * removed too. Returns the deleted session IDs.
   */
  deleteSession(sessionId: string, running: (id: string) => boolean): string[] {
    return this.transaction(() => {
      const ids = this.sessionDeletion(sessionId, running);
      const list = ids.map(() => '?').join(',');
      const taskIds = (
        this.sqlite
          .prepare(
            `SELECT id FROM agent_tasks WHERE coordinator_session_id IN (${list}) OR worker_session_id IN (${list})`,
          )
          .all(...ids, ...ids) as { id: string }[]
      ).map((row) => row.id);
      const tasks = taskIds.map(() => '?').join(',');
      const runIds = (
        this.sqlite.prepare(`SELECT id FROM runs WHERE session_id IN (${list})`).all(...ids) as {
          id: string;
        }[]
      ).map((row) => row.id);
      const runs = runIds.map(() => '?').join(',');
      const exec = (sql: string, values: string[]) => this.sqlite.prepare(sql).run(...values);
      // An answer can point at its question, so the links go before the messages.
      exec(
        `UPDATE agent_messages SET in_reply_to=NULL WHERE in_reply_to IN (SELECT id FROM agent_messages WHERE task_id IN (${tasks}))`,
        taskIds,
      );
      exec(`DELETE FROM agent_messages WHERE task_id IN (${tasks})`, taskIds);
      exec(
        `DELETE FROM agent_task_attempts WHERE task_id IN (${tasks}) OR worker_session_id IN (${list})`,
        [...taskIds, ...ids],
      );
      exec(`DELETE FROM agent_tasks WHERE id IN (${tasks})`, taskIds);
      exec(
        `DELETE FROM runner_events WHERE incarnation_id IN (SELECT id FROM incarnations WHERE run_id IN (${runs}))`,
        runIds,
      );
      for (const table of [
        'live_tool_calls',
        'live_commands',
        'live_runs',
        'runner_credentials',
        'managed_runs',
        'approvals',
        'incarnations',
      ])
        exec(`DELETE FROM ${table} WHERE run_id IN (${runs})`, runIds);
      // Activity is an audit log, but a deleted session's events go with it. Each row names its
      // session, coordinator, worker or task in its JSON data.
      exec(`DELETE FROM activity WHERE run_id IN (${runs})`, runIds);
      exec(
        `DELETE FROM activity WHERE json_extract(data,'$.sessionId') IN (${list}) OR json_extract(data,'$.coordinatorSessionId') IN (${list}) OR json_extract(data,'$.workerSessionId') IN (${list}) OR json_extract(data,'$.taskId') IN (${tasks})`,
        [...ids, ...ids, ...ids, ...taskIds],
      );
      exec(`DELETE FROM runs WHERE id IN (${runs})`, runIds);
      exec(`DELETE FROM agent_items WHERE session_id IN (${list})`, ids);
      exec(`DELETE FROM agent_token_usage WHERE session_id IN (${list})`, ids);
      exec(`UPDATE project_memories SET session_id=NULL WHERE session_id IN (${list})`, ids);
      exec(`UPDATE review_passes SET session_id=NULL WHERE session_id IN (${list})`, ids);
      exec(`UPDATE eval_trials SET session_id=NULL WHERE session_id IN (${list})`, ids);
      exec(
        `UPDATE eval_runs SET coordinator_session_id=NULL WHERE coordinator_session_id IN (${list})`,
        ids,
      );
      exec(`DELETE FROM agent_plans WHERE coordinator_session_id IN (${list})`, ids);
      exec(
        `DELETE FROM agent_task_outcomes WHERE coordinator_session_id IN (${list}) OR task_id IN (${tasks})`,
        [...ids, ...taskIds],
      );
      exec(`DELETE FROM agent_session_outcomes WHERE coordinator_session_id IN (${list})`, ids);
      exec(`DELETE FROM agent_summaries WHERE coordinator_session_id IN (${list})`, ids);
      exec(`DELETE FROM agent_sessions WHERE session_id IN (${list})`, ids);
      exec(`DELETE FROM sessions WHERE id IN (${list})`, ids);
      this.activity('session.deleted', null, { sessions: ids.length });
      return ids;
    });
  }
  createRun(input: unknown): Run {
    return this.insertRun(input, false);
  }
  private insertRun(input: unknown, runtimeAvailable: boolean, configVersion = 1): Run {
    const values = runInput.parse(input);
    return this.transaction(() => {
      const session = this.sqlite
        .prepare('SELECT project_id AS projectId FROM sessions WHERE id=?')
        .get(values.sessionId) as { projectId: string } | undefined;
      if (!session) throw new WorkspaceError(404, 'Session not found');
      if (
        this.sqlite
          .prepare(
            "SELECT id FROM runs WHERE project_id=? AND kind='managed' AND status IN ('created','running','cancelPending')",
          )
          .get(session.projectId)
      )
        throw new WorkspaceError(409, 'Project already has an active run');
      const run: Run = {
        id: randomUUID(),
        ...values,
        status: 'created',
        incarnationId: null,
        createdAt: this.timestamp(),
      };
      this.sqlite
        .prepare(
          'INSERT INTO runs(id,session_id,project_id,runtime,status,created_at,config_version) VALUES (?,?,?,?,?,?,?)',
        )
        .run(
          run.id,
          run.sessionId,
          session.projectId,
          run.runtime,
          run.status,
          run.createdAt,
          configVersion,
        );
      this.activity('run.created', run.id, {
        runtime: run.runtime,
        runtimeAvailable,
        configVersion,
      });
      return run;
    });
  }
  createUnavailableRun(input: unknown): Run {
    // The outer transaction includes both lifecycle records, with no committed active slot.
    return this.transaction(() => this.markRuntimeUnavailable(this.createRun(input).id));
  }
  private managedProject(sessionId: string): ManagedProject {
    const project = this.sqlite
      .prepare(
        'SELECT p.id AS projectId,p.directory AS path,p.instructions FROM projects p JOIN sessions s ON s.project_id=p.id WHERE s.id=?',
      )
      .get(sessionId) as ManagedProject | undefined;
    if (!project) throw new WorkspaceError(404, 'Session not found');
    return project;
  }
  createManagedRun(input: unknown): Run {
    const values = managedRunInput.parse(input);
    return this.transaction(() =>
      this.insertManagedRun(values, this.managedProject(values.sessionId)),
    );
  }
  async createManagedRepositoryRun(input: unknown): Promise<Run> {
    const values = repositoryRunInput.parse(input);
    const project = this.managedProject(values.sessionId);
    const path = project.path;
    if (!path || !isAbsolute(path) || path === '/' || path === homedir())
      throw new WorkspaceError(400, 'Repository mode requires an attached project directory');
    let snapshot: RootSnapshot;
    try {
      const canonical = await realpath(path);
      const info = await lstat(path, { bigint: true });
      if (
        canonical !== path ||
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        (await realpath(path)) !== path
      )
        throw new Error();
      snapshot = {
        directory: canonical,
        rootDev: info.dev.toString(),
        rootIno: info.ino.toString(),
      };
    } catch {
      throw new WorkspaceError(
        400,
        'Repository directory must be an existing canonical directory without symlinks',
      );
    }
    return this.transaction(() => {
      const current = this.managedProject(values.sessionId);
      if (current.projectId !== project.projectId || current.path !== path)
        throw new WorkspaceError(
          409,
          'Project directory changed while preparing the repository run',
        );
      return this.insertManagedRun(values, current, snapshot);
    });
  }
  private insertManagedRun(
    values: {
      sessionId: string;
      prompt: string;
      runtime: 'claude' | 'codex';
      mode: 'text-only' | 'repository';
    },
    project: ManagedProject,
    root?: RootSnapshot,
  ): Run {
    if (this.listManagedJobs().length >= 8)
      throw new WorkspaceError(409, 'Managed runtime capacity reached');
    if (
      Buffer.byteLength(
        JSON.stringify({
          prompt: values.prompt,
          instructions: project.instructions,
          ...root,
          runtime: values.runtime,
          mode: values.mode,
        }),
      ) >
      40 * 1024
    )
      throw new WorkspaceError(400, 'Task and saved instructions exceed the runtime payload limit');
    const run = this.insertRun(
      { sessionId: values.sessionId, runtime: values.runtime },
      true,
      root ? 2 : 1,
    );
    const incarnationId = randomUUID();
    const runtimeVersion = values.runtime === 'claude' ? '2.1.309' : '0.164.0';
    const common = {
      runtimeVersion,
      ...(values.runtime === 'claude' ? { sdkVersion: '0.3.309' } : {}),
    };
    const profile = root
      ? {
          version: 2,
          ...common,
          mode: 'repository',
          tools: ['repo_list', 'repo_read', 'repo_write'],
          nativeTools: false,
          shell: false,
          networkAccess: false,
          sandbox: 'read-only',
          readPolicy: 'attached-project',
          writePolicy: 'exact-one-shot',
          rootId: createHash('sha256').update(JSON.stringify(root)).digest('hex'),
          ephemeral: true,
        }
      : {
          version: 1,
          ...common,
          mode: 'text-only',
          tools: [],
          sandbox: 'read-only',
          networkAccess: false,
          approvalPolicy: 'never',
          ephemeral: true,
        };
    this.db
      .insert(schema.managedRuns)
      .values({
        runId: run.id,
        incarnationId,
        unitName: `ai-workspace-runner-${run.id}-${incarnationId}.service`,
        prompt: values.prompt,
        instructions: project.instructions,
        profile,
        directory: root?.directory ?? null,
        rootDev: root?.rootDev ?? null,
        rootIno: root?.rootIno ?? null,
      })
      .run();
    this.activity('run.managedQueued', run.id, {
      incarnationId,
      mode: values.mode,
      runtime: values.runtime,
      configVersion: profile.version,
    });
    return run;
  }
  listManagedJobs(): ManagedJob[] {
    return this.sqlite
      .prepare(
        "SELECT m.run_id AS runId,m.incarnation_id AS incarnationId,m.unit_name AS unitName,r.status,m.invocation_id AS invocationId,m.prompt,m.instructions,r.runtime,r.project_id AS projectId,json_extract(m.profile,'$.mode') AS mode,m.directory,m.root_dev AS rootDev,m.root_ino AS rootIno FROM managed_runs m JOIN runs r ON r.id=m.run_id WHERE r.status IN ('created','running','cancelPending') ORDER BY r.rowid",
      )
      .all() as ManagedJob[];
  }
  registerManagedRunner(runId: string, input: unknown): { token: string; expiresAt: string } {
    z.string().uuid().parse(runId);
    const values = managedIdentityInput.strict().parse(input);
    if (this.liveRun(runId)) return this.registerLiveRunner(runId, values);
    return this.transaction(() => {
      const managed = this.db
        .select()
        .from(schema.managedRuns)
        .where(eq(schema.managedRuns.runId, runId))
        .get();
      if (!managed) throw new WorkspaceError(404, 'Managed run not found');
      const run = this.run(runId);
      if (
        values.incarnationId !== managed.incarnationId ||
        values.unitName !== managed.unitName ||
        run.status !== 'created' ||
        run.incarnationId !== null ||
        managed.invocationId !== null
      )
        throw new WorkspaceError(409, 'Managed dispatch identity unavailable');
      this.registerIncarnation(runId, values.incarnationId);
      const expiresAt = new Date(this.now().getTime() + 60 * 60 * 1000).toISOString();
      const credential = this.provisionRunnerCredential({
        runId,
        incarnationId: values.incarnationId,
        expiresAt,
      });
      this.db
        .update(schema.managedRuns)
        .set({ invocationId: values.invocationId })
        .where(eq(schema.managedRuns.runId, runId))
        .run();
      this.activity('run.managedRegistered', runId, {
        incarnationId: values.incarnationId,
        invocationId: values.invocationId,
      });
      return { token: credential.token, expiresAt };
    });
  }
  markManagedLost(runId: string, input: unknown): Run {
    z.string().uuid().parse(runId);
    const values = z
      .object({
        incarnationId: z.string().uuid(),
        invocationId: z
          .string()
          .regex(/^[a-f0-9]{32}$/)
          .optional(),
        reason: z.enum(['dispatchUncertain', 'runnerLost']),
      })
      .strict()
      .parse(input);
    if (this.liveRun(runId)) return this.loseLiveRunner(runId, values);
    return this.transaction(() => {
      const managed = this.db
        .select()
        .from(schema.managedRuns)
        .where(eq(schema.managedRuns.runId, runId))
        .get();
      if (!managed) throw new WorkspaceError(404, 'Managed run not found');
      const run = this.run(runId);
      if (
        values.incarnationId !== managed.incarnationId ||
        (managed.invocationId !== null && values.invocationId !== managed.invocationId) ||
        (run.incarnationId !== null && run.incarnationId !== managed.incarnationId)
      )
        throw new WorkspaceError(409, 'Managed dispatch identity mismatch');
      if (terminal.has(run.status)) return run;
      this.sqlite.prepare("UPDATE runs SET status='failed' WHERE id=?").run(runId);
      this.sqlite
        .prepare(
          "UPDATE approvals SET status='invalidated' WHERE run_id=? AND consumed_at IS NULL AND status IN ('pending','approved')",
        )
        .run(runId);
      this.revokeRunnerCredential({ runId, incarnationId: managed.incarnationId });
      this.activity('run.interrupted', runId, {
        incarnationId: managed.incarnationId,
        invocationId: managed.invocationId,
        outcome: 'unknown',
        reason: values.reason,
      });
      return this.run(runId);
    });
  }
  markRuntimeUnavailable(runId: string): Run {
    return this.transaction(() => {
      if (this.run(runId).status !== 'created') throw new WorkspaceError(409, 'Run is not created');
      this.sqlite.prepare("UPDATE runs SET status='runtimeUnavailable' WHERE id=?").run(runId);
      this.activity('run.runtimeUnavailable', runId, {});
      return this.run(runId);
    });
  }
  registerIncarnation(runId: string, incarnationId: string = randomUUID()): Run {
    z.string().uuid().parse(incarnationId);
    return this.transaction(() => {
      const run = this.run(runId);
      if (terminal.has(run.status) || run.status === 'cancelPending')
        throw new WorkspaceError(409, 'Run cannot register an incarnation');
      if (run.incarnationId === incarnationId) return run;
      if (this.sqlite.prepare('SELECT id FROM incarnations WHERE id=?').get(incarnationId))
        throw new WorkspaceError(409, 'Incarnation already used');
      this.sqlite
        .prepare("UPDATE approvals SET status='invalidated' WHERE run_id=? AND status='pending'")
        .run(runId);
      this.sqlite
        .prepare('INSERT INTO incarnations(id,run_id) VALUES (?,?)')
        .run(incarnationId, runId);
      this.sqlite
        .prepare("UPDATE runs SET incarnation_id=?,status='running' WHERE id=?")
        .run(incarnationId, runId);
      this.activity('run.incarnationRegistered', runId, {
        incarnationId,
        previousIncarnationId: run.incarnationId,
      });
      return this.run(runId);
    });
  }
  provisionRunnerCredential(input: RunnerScope & { expiresAt: string }) {
    const values = z
      .object({
        runId: z.string().uuid(),
        incarnationId: z.string().uuid(),
        expiresAt: z.string().datetime(),
      })
      .strict()
      .parse(input);
    return this.transaction(() => {
      if (this.current(values.runId, values.incarnationId).status !== 'running')
        throw new WorkspaceError(409, 'Credential requires a running incarnation');
      const lifetime = Date.parse(values.expiresAt) - this.now().getTime();
      if (lifetime <= 0 || lifetime > 24 * 60 * 60 * 1000)
        throw new WorkspaceError(400, 'Credential expiry must be within 24 hours');
      if (
        this.sqlite
          .prepare('SELECT 1 FROM runner_credentials WHERE run_id=? AND incarnation_id=?')
          .get(values.runId, values.incarnationId)
      )
        throw new WorkspaceError(409, 'Credential already provisioned');
      const token = `aw_runner_${randomBytes(32).toString('hex')}`;
      this.db
        .insert(schema.runnerCredentials)
        .values({
          tokenHash: createHash('sha256').update(token).digest('hex'),
          ...values,
        })
        .run();
      return { token, ...values };
    });
  }
  authenticateRunnerCredential(token: string): RunnerScope {
    return this.runnerCredentialAt(token, this.now().getTime());
  }
  runnerStatus(token: string) {
    const scope = this.authenticateRunnerCredential(token);
    const run = this.run(scope.runId);
    if (run.incarnationId !== scope.incarnationId)
      throw new WorkspaceError(409, 'Stale runner incarnation');
    return { ...scope, status: run.status };
  }
  private runnerCredentialAt(token: string, at: number): RunnerScope {
    const credential = this.sqlite
      .prepare(
        'SELECT run_id AS runId, incarnation_id AS incarnationId, expires_at AS expiresAt, revoked_at AS revokedAt FROM runner_credentials WHERE token_hash=?',
      )
      .get(createHash('sha256').update(token).digest('hex')) as
      | (RunnerScope & { expiresAt: string; revokedAt: string | null })
      | undefined;
    if (!credential || credential.revokedAt !== null || !(Date.parse(credential.expiresAt) > at))
      throw new WorkspaceError(401, 'Unauthorized');
    return { runId: credential.runId, incarnationId: credential.incarnationId };
  }
  revokeRunnerCredential(scope: RunnerScope): void {
    this.sqlite
      .prepare(
        'UPDATE runner_credentials SET revoked_at=COALESCE(revoked_at,?) WHERE run_id=? AND incarnation_id=?',
      )
      .run(this.timestamp(), scope.runId, scope.incarnationId);
  }
  createApproval(input: {
    runId: string;
    incarnationId: string;
    requestId: string;
    operation: Record<string, unknown>;
    expiresAt: string;
  }): Approval {
    return this.recordApproval(input, false);
  }
  private recordApproval(
    input: {
      runId: string;
      incarnationId: string;
      requestId: string;
      operation: Record<string, unknown>;
      expiresAt: string;
    },
    queued: boolean,
  ): Approval {
    rejectForbiddenJsonKeys(input);
    const values = z
      .object({
        runId: z.string().uuid(),
        incarnationId: z.string().uuid(),
        requestId: requestIdInput,
        operation: jsonObject,
        expiresAt: z.string().datetime(),
      })
      .strict()
      .parse(input);
    const operation = bounded(values.operation);
    const fingerprint = fingerprintOperation(values.operation);
    return this.transaction(() => {
      const run = this.current(values.runId, values.incarnationId);
      if (run.status !== 'running' && !queued)
        throw new WorkspaceError(409, 'Approval requires an active run');
      const existing = this.approvals().find(
        (a) =>
          a.runId === values.runId &&
          a.incarnationId === values.incarnationId &&
          a.requestId === values.requestId,
      );
      if (existing) {
        if (existing.expiresAt !== values.expiresAt || canonical(existing.operation) !== operation)
          throw new WorkspaceError(409, 'Approval request conflicts');
        return existing;
      }
      const expired = Date.parse(values.expiresAt) <= this.now().getTime();
      if (expired && !queued)
        throw new WorkspaceError(409, 'New approval requires a future expiry');
      const approval: Approval = {
        id: randomUUID(),
        ...values,
        fingerprint,
        consumedAt: null,
        status: expired || run.status !== 'running' ? 'invalidated' : 'pending',
        createdAt: this.timestamp(),
      };
      this.db.insert(schema.approvals).values(approval).run();
      this.activity('approval.created', approval.runId, {
        approvalId: approval.id,
        requestId: approval.requestId,
        fingerprint,
      });
      return approval;
    });
  }
  observeApproval(scope: RunnerScope, requestId: string): ApprovalObservation {
    z.object({
      runId: z.string().uuid(),
      incarnationId: z.string().uuid(),
      requestId: requestIdInput,
    })
      .strict()
      .parse({ ...scope, requestId });
    const approval = this.db
      .select()
      .from(schema.approvals)
      .where(
        sql`${schema.approvals.runId}=${scope.runId} AND ${schema.approvals.incarnationId}=${scope.incarnationId} AND ${schema.approvals.requestId}=${requestId}`,
      )
      .get();
    if (!approval) throw new WorkspaceError(404, 'Approval not found');
    const identity = {
      ...scope,
      requestId,
      fingerprint: approval.fingerprint,
      expiresAt: approval.expiresAt,
    };
    const run = this.run(scope.runId);
    if (approval.consumedAt !== null)
      return { ...identity, status: 'unavailable', reason: 'consumed' };
    if (run.incarnationId !== scope.incarnationId || run.status !== 'running')
      return { ...identity, status: 'unavailable', reason: 'inactive' };
    if (Date.parse(approval.expiresAt) <= this.now().getTime())
      return { ...identity, status: 'unavailable', reason: 'expired' };
    if (approval.status === 'invalidated')
      return { ...identity, status: 'unavailable', reason: 'invalidated' };
    if (approval.status === 'pending') return { ...identity, status: 'pending' };
    return {
      ...identity,
      status: 'decided',
      decision: approval.status === 'approved' ? 'approve' : 'deny',
    };
  }
  consumeApproval(token: string, input: unknown): ApprovalConsumptionReceipt {
    rejectForbiddenJsonKeys(input);
    const values = approvalConsumptionInput.parse(input);
    return this.transaction(() => {
      const consumedAt = this.timestamp();
      const scope = this.runnerCredentialAt(token, Date.parse(consumedAt));
      const approval = this.db
        .select()
        .from(schema.approvals)
        .where(
          sql`${schema.approvals.runId}=${scope.runId} AND ${schema.approvals.incarnationId}=${scope.incarnationId} AND ${schema.approvals.requestId}=${values.requestId}`,
        )
        .get();
      if (
        !approval ||
        approval.status !== 'approved' ||
        approval.consumedAt !== null ||
        approval.fingerprint !== values.fingerprint ||
        !(Date.parse(approval.expiresAt) > Date.parse(consumedAt))
      )
        throw new WorkspaceError(409, 'Approval unavailable for consumption');
      if (this.current(scope.runId, scope.incarnationId).status !== 'running')
        throw new WorkspaceError(409, 'Approval requires a running incarnation');
      const receipt = approvalConsumptionReceiptInput.parse({
        ...scope,
        ...values,
        expiresAt: approval.expiresAt,
        consumedAt,
        status: 'consumed',
      });
      this.sqlite
        .prepare('UPDATE approvals SET consumed_at=? WHERE id=?')
        .run(consumedAt, approval.id);
      this.activity('approval.consumed', scope.runId, {
        approvalId: approval.id,
        incarnationId: scope.incarnationId,
        requestId: values.requestId,
        fingerprint: values.fingerprint,
      });
      return receipt;
    });
  }
  decideApproval(id: string, input: unknown): Approval {
    const values = decisionInput.parse(input);
    return this.transaction(() => {
      const approval = this.approvals().find((a) => a.id === id);
      if (!approval) throw new WorkspaceError(404, 'Approval not found');
      if (
        approval.runId !== values.runId ||
        approval.incarnationId !== values.incarnationId ||
        approval.fingerprint !== values.fingerprint
      )
        throw new WorkspaceError(409, 'Approval identity mismatch');
      this.current(values.runId, values.incarnationId);
      if (
        Date.parse(approval.expiresAt) <= this.now().getTime() ||
        approval.status === 'invalidated' ||
        approval.consumedAt !== null
      )
        throw new WorkspaceError(409, 'Approval expired, invalidated or consumed');
      const status = values.decision === 'approve' ? 'approved' : 'denied';
      if (approval.status === status) return approval;
      if (approval.status !== 'pending' || this.run(values.runId).status !== 'running')
        throw new WorkspaceError(409, 'Approval cannot be decided');
      this.sqlite.prepare('UPDATE approvals SET status=? WHERE id=?').run(status, id);
      this.activity('approval.decided', approval.runId, {
        approvalId: id,
        decision: values.decision,
      });
      this.settleLiveApproval(id, status);
      return { ...approval, status };
    });
  }
  cancelRun(id: string): Run {
    return this.transaction(() => {
      const run = this.run(id);
      if (run.status === 'cancelPending' || run.status === 'cancelled') return run;
      if (terminal.has(run.status)) throw new WorkspaceError(409, 'Run already terminal');
      this.sqlite.prepare("UPDATE runs SET status='cancelPending' WHERE id=?").run(id);
      this.sqlite
        .prepare("UPDATE approvals SET status='invalidated' WHERE run_id=? AND status='pending'")
        .run(id);
      this.activity('run.cancelRequested', id, {});
      if (run.incarnationId === null) return this.confirmCancellation(id, null);
      return this.run(id);
    });
  }
  confirmCancellation(runId: string, incarnationId: string | null): Run {
    return this.transaction(() => {
      const run = this.run(runId);
      if (
        run.incarnationId !== incarnationId ||
        !['cancelPending', 'cancelled'].includes(run.status)
      )
        throw new WorkspaceError(409, 'Cancellation does not match pending run');
      if (run.status === 'cancelled') return run;
      this.sqlite.prepare("UPDATE runs SET status='cancelled' WHERE id=?").run(runId);
      this.activity('run.cancelled', runId, { incarnationId });
      return this.run(runId);
    });
  }
  // Live session runners ------------------------------------------------------------------

  private readonly liveListeners = new Set<(effect: LiveEffect) => void>();
  private liveBatch: Map<string, LiveEffect> | null = null;
  /** Subscribes to committed live changes; the engine turns them into events and hooks. */
  onLive(listener: (effect: LiveEffect) => void) {
    this.liveListeners.add(listener);
    return () => this.liveListeners.delete(listener);
  }
  /** Runs `fn` collecting live effects, and publishes them only after it commits. */
  private withLive<T>(fn: () => T): T {
    if (this.liveBatch) return fn();
    const batch = new Map<string, LiveEffect>();
    this.liveBatch = batch;
    let result: T;
    try {
      result = fn();
    } finally {
      this.liveBatch = null;
    }
    for (const effect of batch.values())
      for (const listener of this.liveListeners) {
        try {
          listener(effect);
        } catch {
          /* A failing subscriber never undoes a committed change. */
        }
      }
    return result;
  }
  private effect(sessionId: string): LiveEffect {
    const fresh: LiveEffect = { sessionId, items: [], deltas: [], snapshot: false };
    const batch = this.liveBatch;
    if (!batch) return fresh;
    const existing = batch.get(sessionId);
    if (existing) return existing;
    batch.set(sessionId, fresh);
    return fresh;
  }
  private setLiveStatus(sessionId: string, status: AgentStatus) {
    if (this.agent.session(sessionId).status === status) return;
    this.agent.updateSession(sessionId, { status });
    this.effect(sessionId).status = status;
  }
  liveRun(runId: string): LiveRun | null {
    return (
      (this.sqlite
        .prepare(
          'SELECT l.run_id AS runId, l.incarnation_id AS incarnationId, l.session_id AS sessionId, r.status, r.runtime, l.cwd FROM live_runs l JOIN runs r ON r.id=l.run_id WHERE l.run_id=?',
        )
        .get(runId) as LiveRun | undefined) ?? null
    );
  }
  /** The session's runner unit that is queued or running, if any. */
  activeLiveRun(sessionId: string): LiveRun | null {
    return (
      (this.sqlite
        .prepare(
          "SELECT l.run_id AS runId, l.incarnation_id AS incarnationId, l.session_id AS sessionId, r.status, r.runtime, l.cwd FROM live_runs l JOIN runs r ON r.id=l.run_id WHERE l.session_id=? AND r.status IN ('created','running','cancelPending') ORDER BY r.rowid DESC LIMIT 1",
        )
        .get(sessionId) as LiveRun | undefined) ?? null
    );
  }
  /** Queues a runner unit for a session; the supervisor starts it. */
  createLiveRun(input: { sessionId: string; runtime: AgentRuntime; cwd: string }): LiveRun {
    return this.transaction(() => {
      if (this.activeLiveRun(input.sessionId))
        throw new WorkspaceError(409, 'This session already has a runner');
      const session = this.sqlite
        .prepare('SELECT project_id AS projectId FROM sessions WHERE id=?')
        .get(input.sessionId) as { projectId: string } | undefined;
      if (!session) throw new WorkspaceError(404, 'Session not found');
      const runId = randomUUID();
      const incarnationId = randomUUID();
      this.sqlite
        .prepare(
          "INSERT INTO runs(id,session_id,project_id,runtime,status,created_at,config_version,kind) VALUES (?,?,?,?,'created',?,1,'live')",
        )
        .run(runId, input.sessionId, session.projectId, input.runtime, this.timestamp());
      this.sqlite
        .prepare(
          'INSERT INTO live_runs(run_id,session_id,incarnation_id,unit_name,cwd) VALUES (?,?,?,?,?)',
        )
        .run(
          runId,
          input.sessionId,
          incarnationId,
          `ai-workspace-runner-${runId}-${incarnationId}.service`,
          input.cwd,
        );
      this.activity('run.liveQueued', runId, { incarnationId, sessionId: input.sessionId });
      return this.liveRun(runId) as LiveRun;
    });
  }
  listLiveJobs(): LiveJob[] {
    return (
      this.sqlite
        .prepare(
          "SELECT l.run_id AS runId, l.incarnation_id AS incarnationId, l.unit_name AS unitName, r.status, l.invocation_id AS invocationId, r.runtime, r.project_id AS projectId, l.cwd FROM live_runs l JOIN runs r ON r.id=l.run_id WHERE r.status IN ('created','running','cancelPending') ORDER BY r.rowid",
        )
        .all() as Omit<LiveJob, 'kind'>[]
    ).map((job) => ({ kind: 'live' as const, ...job }));
  }
  private registerLiveRunner(
    runId: string,
    values: { incarnationId: string; unitName: string; invocationId: string },
  ): { token: string; expiresAt: string } {
    return this.transaction(() => {
      const live = this.sqlite
        .prepare(
          'SELECT incarnation_id AS incarnationId, unit_name AS unitName, invocation_id AS invocationId FROM live_runs WHERE run_id=?',
        )
        .get(runId) as { incarnationId: string; unitName: string; invocationId: string | null };
      const run = this.run(runId);
      if (
        values.incarnationId !== live.incarnationId ||
        values.unitName !== live.unitName ||
        run.status !== 'created' ||
        run.incarnationId !== null ||
        live.invocationId !== null
      )
        throw new WorkspaceError(409, 'Live dispatch identity unavailable');
      this.registerIncarnation(runId, values.incarnationId);
      const expiresAt = new Date(this.now().getTime() + LIVE_LIMITS.credentialMs).toISOString();
      const credential = this.provisionRunnerCredential({
        runId,
        incarnationId: values.incarnationId,
        expiresAt,
      });
      this.sqlite
        .prepare('UPDATE live_runs SET invocation_id=? WHERE run_id=?')
        .run(values.invocationId, runId);
      this.activity('run.liveRegistered', runId, {
        incarnationId: values.incarnationId,
        invocationId: values.invocationId,
      });
      return { token: credential.token, expiresAt };
    });
  }
  /** Ends a live run and interrupts the session turn it was hosting. Nothing is replayed. */
  private endLiveRun(live: LiveRun, status: 'completed' | 'failed' | 'cancelled', reason: string) {
    this.sqlite.prepare('UPDATE runs SET status=? WHERE id=?').run(status, live.runId);
    const open = this.sqlite
      .prepare(
        "SELECT id FROM approvals WHERE run_id=? AND consumed_at IS NULL AND status IN ('pending','approved')",
      )
      .all(live.runId) as { id: string }[];
    this.sqlite
      .prepare(
        "UPDATE approvals SET status='invalidated' WHERE run_id=? AND consumed_at IS NULL AND status IN ('pending','approved')",
      )
      .run(live.runId);
    for (const { id } of open) this.settleLiveApproval(id, 'invalidated');
    this.revokeRunnerCredential({ runId: live.runId, incarnationId: live.incarnationId });
    this.sqlite.prepare('DELETE FROM live_commands WHERE run_id=?').run(live.runId);
    const session = this.agent.session(live.sessionId);
    if (session.status !== 'idle') {
      this.agent.finishTurn(live.sessionId, 'interrupted', null);
      this.agent.updateSession(live.sessionId, { lastError: reason });
      const effect = this.effect(live.sessionId);
      effect.snapshot = true;
      effect.status = 'idle';
      effect.turnEnded = { outcome: 'interrupted', error: reason };
    }
  }
  private loseLiveRunner(
    runId: string,
    values: { incarnationId: string; invocationId?: string; reason: string },
  ): Run {
    return this.withLive(() =>
      this.transaction(() => {
        const live = this.liveRun(runId) as LiveRun;
        const invocation = this.sqlite
          .prepare('SELECT invocation_id AS invocationId FROM live_runs WHERE run_id=?')
          .get(runId) as { invocationId: string | null };
        if (
          values.incarnationId !== live.incarnationId ||
          (invocation.invocationId !== null && values.invocationId !== invocation.invocationId)
        )
          throw new WorkspaceError(409, 'Live dispatch identity mismatch');
        const run = this.run(runId);
        if (terminal.has(run.status)) return run;
        this.endLiveRun(
          live,
          'failed',
          values.reason === 'dispatchUncertain'
            ? 'The runner unit could not be started.'
            : 'The runner unit stopped during this turn. Nothing was replayed.',
        );
        this.activity('run.interrupted', runId, {
          incarnationId: live.incarnationId,
          outcome: 'unknown',
          reason: values.reason,
        });
        return this.run(runId);
      }),
    );
  }
  /** Gives up on a runner that has not registered yet, ending the turn waiting for it. */
  abandonLiveRun(runId: string, reason: string) {
    this.withLive(() =>
      this.transaction(() => {
        const live = this.liveRun(runId);
        if (!live || terminal.has(live.status)) return;
        this.endLiveRun(live, 'cancelled', reason);
        this.activity('run.cancelled', runId, { incarnationId: live.incarnationId });
      }),
    );
  }
  /** Queues a command for a session's runner. Returns its ID. */
  enqueueLiveCommand(runId: string, command: LiveCommand): number {
    const value = liveCommandInput.parse(command);
    const payload = JSON.stringify(value);
    if (Buffer.byteLength(payload) > LIVE_LIMITS.commandBytes)
      throw new WorkspaceError(413, 'The turn is too large for a runner session');
    return this.transaction(() => {
      const run = this.run(runId);
      if (terminal.has(run.status)) throw new WorkspaceError(409, 'The runner has ended');
      const { next } = this.sqlite
        .prepare(
          'SELECT MAX(COALESCE((SELECT MAX(id) FROM live_commands WHERE run_id=@run), 0), command_cursor) + 1 AS next FROM live_runs WHERE run_id=@run',
        )
        .get({ run: runId }) as { next: number };
      this.sqlite
        .prepare('INSERT INTO live_commands(run_id,id,payload,created_at) VALUES (?,?,?,?)')
        .run(runId, next, payload, this.timestamp());
      return next;
    });
  }
  /**
   * Commands after `after` for the authenticated runner. Asking past an ID acknowledges it, so
   * acknowledged commands are dropped; a lost response is answered again, never re-executed.
   */
  liveCommands(token: string, after: number): { id: number; command: LiveCommand }[] {
    z.number().int().min(0).safe().parse(after);
    return this.transaction(() => {
      const live = this.liveScope(token);
      this.sqlite
        .prepare('UPDATE live_runs SET command_cursor=MAX(command_cursor, ?) WHERE run_id=?')
        .run(after, live.runId);
      this.sqlite
        .prepare('DELETE FROM live_commands WHERE run_id=? AND id<=?')
        .run(live.runId, after);
      const rows = this.sqlite
        .prepare(
          'SELECT id, payload FROM live_commands WHERE run_id=? AND id>? ORDER BY id LIMIT 64',
        )
        .all(live.runId, after) as { id: number; payload: string }[];
      const commands: { id: number; command: LiveCommand }[] = [];
      let bytes = 0;
      for (const row of rows) {
        bytes += Buffer.byteLength(row.payload) + 32;
        if (commands.length && bytes > LIVE_LIMITS.commandBytes) break;
        commands.push({ id: row.id, command: JSON.parse(row.payload) as LiveCommand });
      }
      return commands;
    });
  }
  /** The live run and session a runner credential belongs to. */
  liveScope(token: string): LiveRun {
    const scope = this.authenticateRunnerCredential(token);
    const live = this.liveRun(scope.runId);
    if (!live || live.incarnationId !== scope.incarnationId)
      throw new WorkspaceError(404, 'Not a live runner');
    if (live.status !== 'running') throw new WorkspaceError(409, 'The runner is not running');
    return live;
  }
  /** Replaces a running live runner's credential in place; the old one stops working. */
  renewLiveCredential(token: string): { token: string; expiresAt: string } {
    return this.transaction(() => {
      const live = this.liveScope(token);
      const next = `aw_runner_${randomBytes(32).toString('hex')}`;
      const expiresAt = new Date(this.now().getTime() + LIVE_LIMITS.credentialMs).toISOString();
      this.sqlite
        .prepare('UPDATE runner_credentials SET token_hash=?, expires_at=? WHERE token_hash=?')
        .run(
          createHash('sha256').update(next).digest('hex'),
          expiresAt,
          createHash('sha256').update(token).digest('hex'),
        );
      this.activity('run.liveCredentialRenewed', live.runId, {
        incarnationId: live.incarnationId,
      });
      return { token: next, expiresAt };
    });
  }
  /**
   * Starts, resumes or replays a workspace tool call by its runtime call ID. A call that is
   * `started` but has no live handler was cut off by an engine restart.
   */
  beginLiveToolCall(
    runId: string,
    callId: string,
    name: string,
    argumentsHash: string,
  ):
    | { state: 'new' }
    | { state: 'started'; resume: unknown }
    | { state: 'done'; result: { text: string; isError?: boolean } } {
    return this.transaction(() => {
      const existing = this.sqlite
        .prepare(
          'SELECT name, arguments_hash AS argumentsHash, state, resume, result FROM live_tool_calls WHERE run_id=? AND call_id=?',
        )
        .get(runId, callId) as
        | {
            name: string;
            argumentsHash: string;
            state: 'started' | 'done';
            resume: string | null;
            result: string | null;
          }
        | undefined;
      if (existing) {
        if (existing.name !== name || existing.argumentsHash !== argumentsHash)
          throw new WorkspaceError(409, 'Tool call identity conflict');
        return existing.state === 'done'
          ? { state: 'done', result: JSON.parse(existing.result ?? '{}') }
          : { state: 'started', resume: existing.resume ? JSON.parse(existing.resume) : null };
      }
      const now = this.timestamp();
      this.sqlite
        .prepare(
          "INSERT INTO live_tool_calls(run_id,call_id,name,arguments_hash,state,created_at,updated_at) VALUES (?,?,?,?,'started',?,?)",
        )
        .run(runId, callId, name, argumentsHash, now, now);
      return { state: 'new' };
    });
  }
  saveLiveToolResume(runId: string, callId: string, resume: unknown) {
    this.sqlite
      .prepare('UPDATE live_tool_calls SET resume=?, updated_at=? WHERE run_id=? AND call_id=?')
      .run(JSON.stringify(resume ?? null), this.timestamp(), runId, callId);
  }
  finishLiveToolCall(runId: string, callId: string, result: { text: string; isError?: boolean }) {
    this.sqlite
      .prepare(
        "UPDATE live_tool_calls SET state='done', result=?, updated_at=? WHERE run_id=? AND call_id=?",
      )
      .run(JSON.stringify(result), this.timestamp(), runId, callId);
  }
  /** The durable approval behind a runner-hosted approval item. */
  liveApproval(itemId: string): Approval | null {
    const approvalId = this.agent.approvalIdOf(itemId);
    return approvalId ? (this.approvals().find((item) => item.id === approvalId) ?? null) : null;
  }
  /** The person decides a runner-hosted approval from its session. */
  decideLiveApproval(itemId: string, decision: 'approve' | 'deny'): Approval {
    const approval = this.liveApproval(itemId);
    if (!approval) throw new WorkspaceError(404, 'Approval not found');
    return this.withLive(() =>
      this.decideApproval(approval.id, {
        runId: approval.runId,
        incarnationId: approval.incarnationId,
        fingerprint: approval.fingerprint,
        decision,
      }),
    );
  }
  /** Mirrors a durable approval's state onto its session item. */
  private settleLiveApproval(
    approvalId: string,
    status: 'approved' | 'denied' | 'invalidated' | 'expired',
  ) {
    const item = this.agent.approvalItem(approvalId);
    if (!item || item.status !== 'pending') return;
    const next = this.agent.updateItem(item.id, {
      status: status === 'invalidated' ? 'expired' : status,
    });
    this.effect(item.sessionId).items.push(next);
    if (
      this.agent.session(item.sessionId).status === 'awaiting' &&
      !this.agent.pendingApprovals([item.sessionId]).length
    )
      this.setLiveStatus(item.sessionId, 'running');
  }
  /** Applies one runner message inside its receipt transaction. */
  private applyLiveMessage(live: LiveRun, message: RunnerMessage) {
    const { sessionId } = live;
    const session = this.agent.session(sessionId);
    if (message.type === 'approvalRequested') {
      const approval = this.recordApproval(
        { runId: live.runId, incarnationId: live.incarnationId, ...message.request },
        true,
      );
      const operation = liveApprovalOperation.safeParse(message.request.operation);
      if (
        approval.status !== 'pending' ||
        !operation.success ||
        session.activeTurnId !== operation.data.turnId
      ) {
        this.sqlite
          .prepare("UPDATE approvals SET status='invalidated' WHERE id=? AND status='pending'")
          .run(approval.id);
        return;
      }
      const { key, action, title, detail, data } = operation.data;
      const item = this.agent.addLiveApproval(
        sessionId,
        operation.data.turnId,
        { key, title, detail, data: { ...data, action } },
        approval.id,
      );
      this.effect(sessionId).items.push(item);
      this.setLiveStatus(sessionId, 'awaiting');
      return;
    }
    if (message.event.kind !== 'live')
      throw new WorkspaceError(400, 'Live runners report live events only');
    const event = liveEventInput.parse(message.event.data);
    const effect = this.effect(sessionId);
    switch (event.type) {
      case 'thread':
        if (session.activeTurnId !== event.turnId) return;
        this.agent.updateSession(sessionId, { threadId: event.threadId, model: event.model });
        effect.snapshot = true;
        return;
      case 'item': {
        if (session.activeTurnId !== event.turnId) return;
        const { item, removed } = this.agent.applyLiveItem(sessionId, event.turnId, event.update);
        if (item) effect.items.push(item);
        if (removed) effect.snapshot = true;
        return;
      }
      case 'delta': {
        if (session.activeTurnId !== event.turnId) return;
        const { item, created } = this.agent.appendLiveDelta(
          sessionId,
          event.turnId,
          event.key,
          event.kind,
          event.text,
        );
        if (created) effect.items.push(item);
        else effect.deltas.push({ itemId: item.id, text: event.text });
        return;
      }
      case 'approvalSettled': {
        const approval = this.approvals().find(
          (item) =>
            item.runId === live.runId &&
            item.incarnationId === live.incarnationId &&
            item.requestId === event.requestId,
        );
        if (!approval || approval.consumedAt !== null) return;
        this.sqlite
          .prepare(
            "UPDATE approvals SET status='invalidated' WHERE id=? AND status IN ('pending','approved') AND consumed_at IS NULL",
          )
          .run(approval.id);
        this.settleLiveApproval(approval.id, 'expired');
        return;
      }
      case 'turnEnded': {
        if (session.activeTurnId !== event.turnId) return;
        if (event.error && (event.outcome === 'failed' || event.outcome === 'refused'))
          this.agent.addItem(sessionId, event.turnId, {
            kind: 'notice',
            status: 'failed',
            text: event.error,
          });
        const open = this.sqlite
          .prepare(
            "SELECT id FROM approvals WHERE run_id=? AND status IN ('pending','approved') AND consumed_at IS NULL",
          )
          .all(live.runId) as { id: string }[];
        for (const { id } of open) {
          this.sqlite.prepare("UPDATE approvals SET status='invalidated' WHERE id=?").run(id);
          this.settleLiveApproval(id, 'expired');
        }
        this.agent.finishTurn(sessionId, event.outcome, event.error, event.usage);
        effect.snapshot = true;
        effect.status = 'idle';
        effect.turnEnded = { outcome: event.outcome, error: event.error };
        return;
      }
      case 'exiting':
        this.endLiveRun(live, 'completed', 'The runner unit exited during this turn.');
        this.activity('run.liveExited', live.runId, { incarnationId: live.incarnationId });
        return;
    }
  }

  ingestEvent(input: unknown): { duplicate: boolean } {
    const payload = bounded(input);
    const event = runnerEventInput.parse(input);
    const { runId, incarnationId, sequence, kind, data } = event;
    const ack = this.processRunnerMessage(
      {
        runId,
        incarnationId,
        sequence,
        type: 'event',
        event: { kind, data },
      },
      payload,
    );
    return { duplicate: ack.duplicate };
  }
  ingestRunnerMessage(input: unknown): RunnerAck {
    bounded(input);
    const message = runnerMessageInput.parse(input);
    const { runId, incarnationId, sequence } = message;
    // Preserve event receipt encoding from migration 0002, sharing the same cursor.
    const payload = bounded(
      message.type === 'event' ? { runId, incarnationId, sequence, ...message.event } : message,
    );
    return this.withLive(() => this.processRunnerMessage(message, payload));
  }
  private processRunnerMessage(message: RunnerMessage, payload: string): RunnerAck {
    const { runId, incarnationId, sequence } = message;
    return this.transaction(() => {
      const ack = (duplicate: boolean): RunnerAck => ({
        runId,
        incarnationId,
        acceptedSequence: sequence,
        duplicate,
      });
      const previous = this.sqlite
        .prepare('SELECT payload FROM runner_events WHERE incarnation_id=? AND sequence=?')
        .get(incarnationId, sequence) as { payload: string } | undefined;
      if (previous) {
        if (previous.payload !== payload)
          throw new WorkspaceError(409, 'Sequence payload conflict');
        return ack(true);
      }
      const live = this.liveRun(runId);
      if (live) {
        // Older live receipts are pruned; an outbox can only resend its newest sequence.
        const last = this.sqlite
          .prepare('SELECT last_sequence AS lastSequence FROM incarnations WHERE id=?')
          .get(incarnationId) as { lastSequence: number } | undefined;
        if (last && sequence <= last.lastSequence - LIVE_RECEIPTS) return ack(true);
      }
      const run = this.current(runId, incarnationId);
      const incarnation = this.sqlite
        .prepare('SELECT last_sequence AS lastSequence FROM incarnations WHERE id=?')
        .get(incarnationId) as { lastSequence: number };
      if (sequence !== incarnation.lastSequence + 1)
        throw new WorkspaceError(409, 'Event sequence gap');
      if (live) {
        this.applyLiveMessage(live, message);
        this.sqlite
          .prepare('INSERT INTO runner_events VALUES (?,?,?)')
          .run(incarnationId, sequence, payload);
        this.sqlite
          .prepare('DELETE FROM runner_events WHERE incarnation_id=? AND sequence<=?')
          .run(incarnationId, sequence - LIVE_RECEIPTS);
        this.sqlite
          .prepare('UPDATE incarnations SET last_sequence=? WHERE id=?')
          .run(sequence, incarnationId);
        return ack(false);
      }
      if (message.type === 'approvalRequested') {
        this.recordApproval({ runId, incarnationId, ...message.request }, true);
      } else {
        const event = { runId, incarnationId, sequence, ...message.event };
        if (event.kind === 'cancellationConfirmed')
          this.confirmCancellation(event.runId, event.incarnationId);
        else if (event.kind === 'completed' || event.kind === 'failed') {
          if (
            run.status === 'cancelPending' &&
            !(event.kind === 'failed' && event.data.outcome === 'unknown')
          ) {
            this.activity('run.cancellationRace', event.runId, {
              incarnationId: event.incarnationId,
              sequence: event.sequence,
              reportedStatus: event.kind,
              retainedStatus: 'cancelPending',
            });
          } else {
            this.sqlite.prepare('UPDATE runs SET status=? WHERE id=?').run(event.kind, event.runId);
            this.sqlite
              .prepare(
                "UPDATE approvals SET status='invalidated' WHERE run_id=? AND status='pending'",
              )
              .run(event.runId);
          }
        }
        this.activity(`runner.${event.kind}`, event.runId, {
          incarnationId: event.incarnationId,
          sequence: event.sequence,
          data: event.data,
        });
      }
      this.sqlite
        .prepare('INSERT INTO runner_events VALUES (?,?,?)')
        .run(incarnationId, sequence, payload);
      this.sqlite
        .prepare('UPDATE incarnations SET last_sequence=? WHERE id=?')
        .run(sequence, incarnationId);
      return ack(false);
    });
  }
  private approvals(): Approval[] {
    return this.db.select().from(schema.approvals).orderBy(sql`rowid`).all();
  }
  activityAfter(cursor = 0, limit = 500): Activity[] {
    return this.db
      .select()
      .from(schema.activity)
      .where(gt(schema.activity.id, cursor))
      .orderBy(schema.activity.id)
      .limit(limit)
      .all();
  }
  appearance(): Appearance {
    const row = this.sqlite
      .prepare("SELECT value FROM app_settings WHERE key='appearance'")
      .get() as { value: string } | undefined;
    // A stored value that no longer validates falls back rather than breaking the app shell.
    const parsed = row ? appearanceInput.safeParse(JSON.parse(row.value)) : null;
    return parsed?.success ? parsed.data : { ...DEFAULT_APPEARANCE };
  }
  setAppearance(input: unknown): Appearance {
    const value = appearanceInput.parse(input);
    this.sqlite
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('appearance', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      )
      .run(JSON.stringify(value), this.timestamp());
    return value;
  }
  /** The Writing Library folder, or null until one is chosen. */
  libraryRoot(): string | null {
    const row = this.sqlite.prepare("SELECT value FROM app_settings WHERE key='library'").get() as
      | { value: string }
      | undefined;
    const root = row ? (JSON.parse(row.value) as { root?: unknown }).root : null;
    return typeof root === 'string' ? root : null;
  }
  setLibraryRoot(root: string | null): void {
    this.sqlite
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('library', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      )
      .run(JSON.stringify({ root }), this.timestamp());
  }
  /** The Writing AI choices, or null until saved. */
  writingSettings(): WritingSettings | null {
    const row = this.sqlite.prepare("SELECT value FROM app_settings WHERE key='writing'").get() as
      | { value: string }
      | undefined;
    const parsed = row ? writingSettingsSchema.safeParse(JSON.parse(row.value)) : null;
    return parsed?.success ? parsed.data : null;
  }
  setWritingSettings(input: unknown): WritingSettings {
    const value = writingSettingsSchema.parse(input);
    this.sqlite
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('writing', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      )
      .run(JSON.stringify(value), this.timestamp());
    return value;
  }
  state(): WorkspaceState {
    return this.transaction(() => ({
      projects: this.db.select(schema.projectView).from(schema.projects).orderBy(sql`rowid`).all(),
      // A review pass's agent session and an eval run's sessions are the engine's, not the
      // person's: they stay out of lists.
      sessions: this.db
        .select()
        .from(schema.sessions)
        .where(
          sql`${schema.sessions.id} NOT IN (SELECT session_id FROM review_passes WHERE session_id IS NOT NULL) AND ${schema.sessions.id} NOT IN (SELECT id FROM sessions WHERE ${EVAL_SESSIONS})`,
        )
        .orderBy(sql`rowid`)
        .all(),
      // Live runs are runner units for sessions; their approvals show in the session.
      runs: this.db
        .select(schema.runView)
        .from(schema.runs)
        .where(eq(schema.runs.kind, 'managed'))
        .orderBy(sql`rowid`)
        .all(),
      approvals: this.approvals().filter((approval) => !this.liveRun(approval.runId)),
      activity: this.activityAfter(0, 2147483647),
      agents: this.agent.summaries(),
      agentConfigs: this.orchestration.listing(),
      projectAgentSettings: this.orchestration.allProjectSettings(),
      agentTeams: this.orchestration.teams(),
      plans: this.orchestration.plans(),
      memories: this.orchestration.memories(),
      tasks: this.orchestration.tasks(),
      tokenUsage: this.agent.tokenUsage(),
    }));
  }
}
