import { randomUUID } from 'node:crypto';
import {
  AGENT_LIMITS,
  type AgentItem,
  type AgentItemKind,
  type AgentItemSkill,
  type AgentItemStatus,
  type AgentPermission,
  type AgentRole,
  type AgentRuntime,
  type AgentSession,
  type AgentSnapshot,
  type AgentSummary,
  type AgentWorktree,
  type OrchestrationSnapshot,
  type TokenUsage,
  type TokenUsageBucket,
  WorkspaceError,
} from '@ai-workspace/shared';
import type Database from 'better-sqlite3';
import { evalSessionSql } from './evals.js';

const sessionColumns =
  'session_id AS sessionId, role, config_id AS configId, worktree_path AS worktreePath, branch, base_revision AS baseRevision, worktree_status AS worktreeStatus, orchestration, agent_snapshot AS agent, runtime, permission, thread_id AS threadId, model, status, active_turn_id AS activeTurnId, last_error AS lastError, updated_at AS updatedAt';
type SessionRow = Omit<AgentSession, 'worktree' | 'orchestration' | 'agent'> & {
  agent: string | null;
  worktreePath: string | null;
  branch: string | null;
  baseRevision: string | null;
  worktreeStatus: AgentWorktree['status'] | null;
  orchestration: string | null;
};
function sessionRow({
  worktreePath,
  branch,
  baseRevision,
  worktreeStatus,
  orchestration,
  agent,
  ...rest
}: SessionRow): AgentSession {
  return {
    ...rest,
    agent: agent ? (JSON.parse(agent) as AgentSnapshot) : null,
    worktree:
      worktreePath && branch && baseRevision
        ? { path: worktreePath, branch, baseRevision, status: worktreeStatus ?? 'active' }
        : null,
    orchestration: orchestration ? (JSON.parse(orchestration) as OrchestrationSnapshot) : null,
  };
}
const itemColumns =
  'id, session_id AS sessionId, turn_id AS turnId, sequence, kind, status, text, detail, data, created_at AS createdAt, updated_at AS updatedAt';
type ItemRow = Omit<AgentItem, 'data'> & { data: string };
type Data = AgentItem['data'];

function bound(value: string, bytes: number) {
  if (Buffer.byteLength(value) <= bytes) return value;
  return `${Buffer.from(value).subarray(0, bytes).toString('utf8').replace(/�$/u, '')}\n… truncated`;
}
function row(item: ItemRow): AgentItem {
  return { ...item, data: JSON.parse(item.data) as Data };
}

/** Durable transcripts for live session agents; the engine is the only writer. */
export class AgentStore {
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
  /** Reading an unused session returns its defaults without writing. */
  session(sessionId: string): AgentSession {
    const stored = this.sql
      .prepare(`SELECT ${sessionColumns} FROM agent_sessions WHERE session_id=?`)
      .get(sessionId) as SessionRow | undefined;
    if (stored) {
      const row = sessionRow(stored);
      const hidden = this.sql
        .prepare(`SELECT 1 FROM sessions WHERE id=? AND ${evalSessionSql()}`)
        .get(sessionId);
      return hidden ? { ...row, hidden: true } : row;
    }
    const owner = this.sql
      .prepare('SELECT created_at AS createdAt FROM sessions WHERE id=?')
      .get(sessionId) as { createdAt: string } | undefined;
    if (!owner) throw new WorkspaceError(404, 'Session not found');
    return {
      sessionId,
      role: 'single',
      configId: null,
      agent: null,
      worktree: null,
      orchestration: null,
      runtime: null,
      permission: 'ask',
      threadId: null,
      model: null,
      status: 'idle',
      activeTurnId: null,
      lastError: null,
      updatedAt: owner.createdAt,
    };
  }
  /** Sessions whose active worktree lives under `directory`. */
  sessionsWithWorktreeUnder(directory: string): string[] {
    const prefix = `${directory.replace(/\/+$/, '')}/`;
    return (
      this.sql
        .prepare(
          "SELECT session_id AS id FROM agent_sessions WHERE worktree_status='active' AND substr(worktree_path, 1, length(?))=?",
        )
        .all(prefix, prefix) as { id: string }[]
    ).map((row) => row.id);
  }
  context(sessionId: string) {
    const context = this.sql
      .prepare(
        'SELECT s.title, s.parent_session_id AS parentSessionId, p.id AS projectId, p.directory AS directory, p.instructions FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id=?',
      )
      .get(sessionId) as
      | {
          title: string;
          parentSessionId: string | null;
          projectId: string;
          directory: string | null;
          instructions: string;
        }
      | undefined;
    if (!context) throw new WorkspaceError(404, 'Session not found');
    return context;
  }
  items(sessionId: string): AgentItem[] {
    return (
      this.sql
        .prepare(
          `SELECT ${itemColumns} FROM (SELECT * FROM agent_items WHERE session_id=? ORDER BY sequence DESC LIMIT ?) ORDER BY sequence`,
        )
        .all(sessionId, AGENT_LIMITS.itemsPerSession) as ItemRow[]
    ).map(row);
  }
  item(id: string): AgentItem {
    const item = this.sql.prepare(`SELECT ${itemColumns} FROM agent_items WHERE id=?`).get(id) as
      | ItemRow
      | undefined;
    if (!item) throw new WorkspaceError(404, 'Agent item not found');
    return row(item);
  }
  /** Starts a turn atomically: one active turn per session, user message first. */
  beginTurn(
    sessionId: string,
    input: {
      text: string;
      runtime: AgentRuntime;
      permission: AgentPermission;
      configId?: string | null;
      /** Who wrote the message: the person, the coordinator, or the engine waking a session. */
      origin?: 'human' | 'coordinator' | 'engine';
      /** A skill the person picked with `/`; the item keeps its name and hash, not a text prefix. */
      skill?: AgentItemSkill;
    },
  ): { session: AgentSession; item: AgentItem; title: string | null } {
    return this.transaction(() => {
      const current = this.session(sessionId);
      if (current.status !== 'idle')
        throw new WorkspaceError(409, 'This session is already working');
      if (current.runtime && current.runtime !== input.runtime && current.threadId)
        throw new WorkspaceError(409, 'This session is bound to another runtime');
      if (current.worktree?.status === 'discarded')
        throw new WorkspaceError(409, "This session's worktree was discarded");
      const turnId = randomUUID();
      const now = this.timestamp();
      this.sql
        .prepare(
          `INSERT INTO agent_sessions (session_id, runtime, permission, config_id, status, active_turn_id, last_error, updated_at)
           VALUES (?, ?, ?, ?, 'running', ?, NULL, ?)
           ON CONFLICT(session_id) DO UPDATE SET runtime=excluded.runtime, permission=excluded.permission,
             config_id=COALESCE(excluded.config_id, agent_sessions.config_id),
             status='running', active_turn_id=excluded.active_turn_id, last_error=NULL, updated_at=excluded.updated_at`,
        )
        .run(sessionId, input.runtime, input.permission, input.configId ?? null, turnId, now);
      const item = this.insert(sessionId, turnId, {
        kind: 'user',
        status: 'complete',
        text: input.text,
        data: {
          ...(input.origin && input.origin !== 'human' ? { origin: input.origin } : {}),
          ...(input.skill ? { skill: input.skill } : {}),
        },
      });
      // A session still carrying the default title takes its name from the first request.
      let title: string | null = null;
      const { title: existing } = this.context(sessionId);
      if (existing === 'New session') {
        const line = input.text.trim().split('\n')[0]?.trim() ?? '';
        title = line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
        if (title) this.sql.prepare('UPDATE sessions SET title=? WHERE id=?').run(title, sessionId);
        else title = null;
      }
      this.activity('agent.turn.started', { sessionId, runtime: input.runtime });
      return { session: this.session(sessionId), item, title };
    });
  }
  private insert(
    sessionId: string,
    turnId: string,
    values: {
      kind: AgentItemKind;
      status: AgentItemStatus;
      text: string;
      detail?: string | null;
      data?: Data;
      nativeKey?: string;
    },
  ): AgentItem {
    const { next } = this.sql
      .prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM agent_items WHERE session_id=?')
      .get(sessionId) as { next: number };
    const now = this.timestamp();
    const item: AgentItem = {
      id: randomUUID(),
      sessionId,
      turnId,
      sequence: next,
      kind: values.kind,
      status: values.status,
      text: bound(values.text, AGENT_LIMITS.itemTextBytes),
      detail: values.detail == null ? null : bound(values.detail, AGENT_LIMITS.itemDetailBytes),
      data: values.data ?? {},
      createdAt: now,
      updatedAt: now,
    };
    this.sql
      .prepare(
        'INSERT INTO agent_items (id, session_id, turn_id, sequence, native_key, kind, status, text, detail, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        item.id,
        sessionId,
        turnId,
        item.sequence,
        values.nativeKey ?? null,
        item.kind,
        item.status,
        item.text,
        item.detail,
        JSON.stringify(item.data),
        now,
        now,
      );
    return item;
  }
  addItem(
    sessionId: string,
    turnId: string,
    values: {
      kind: AgentItemKind;
      status: AgentItemStatus;
      text: string;
      detail?: string | null;
      data?: Data;
      nativeKey?: string;
    },
  ): AgentItem {
    return this.transaction(() => {
      const item = this.insert(sessionId, turnId, values);
      if (item.kind === 'approval') this.activity('agent.approval.requested', { sessionId });
      return item;
    });
  }
  updateItem(
    id: string,
    values: Partial<Pick<AgentItem, 'status' | 'text' | 'detail' | 'data'>>,
  ): AgentItem {
    const current = this.item(id);
    const next = {
      status: values.status ?? current.status,
      text: bound(values.text ?? current.text, AGENT_LIMITS.itemTextBytes),
      detail:
        values.detail === undefined
          ? current.detail
          : values.detail === null
            ? null
            : bound(values.detail, AGENT_LIMITS.itemDetailBytes),
      data: values.data ?? current.data,
    };
    const updatedAt = this.timestamp();
    this.sql
      .prepare('UPDATE agent_items SET status=?, text=?, detail=?, data=?, updated_at=? WHERE id=?')
      .run(next.status, next.text, next.detail, JSON.stringify(next.data), updatedAt, id);
    return { ...current, ...next, updatedAt };
  }
  removeItem(id: string) {
    this.sql.prepare('DELETE FROM agent_items WHERE id=?').run(id);
  }
  updateSession(
    sessionId: string,
    values: Partial<Pick<AgentSession, 'threadId' | 'model' | 'status' | 'lastError'>>,
  ): AgentSession {
    const current = this.session(sessionId);
    const next = { ...current, ...values, updatedAt: this.timestamp() };
    this.sql
      .prepare(
        'UPDATE agent_sessions SET thread_id=?, model=?, status=?, last_error=?, updated_at=? WHERE session_id=?',
      )
      .run(next.threadId, next.model, next.status, next.lastError, next.updatedAt, sessionId);
    return next;
  }
  /** Ends a turn: open work is closed explicitly, never left looking live. */
  finishTurn(
    sessionId: string,
    outcome: 'completed' | 'interrupted' | 'failed' | 'refused',
    error: string | null,
    usage?: TokenUsage,
  ): AgentSession {
    return this.transaction(() => {
      const now = this.timestamp();
      const current = this.session(sessionId);
      const turn = current.activeTurnId;
      if (usage && turn && current.runtime) this.recordUsage(sessionId, turn, current, usage, now);
      this.sql
        .prepare(
          `UPDATE agent_items SET status=CASE WHEN kind='approval' THEN 'expired' WHEN ?='failed' THEN 'failed' ELSE 'interrupted' END, updated_at=?
           WHERE session_id=? AND turn_id=? AND status IN ('running','pending')`,
        )
        .run(outcome, now, sessionId, turn);
      this.sql
        .prepare(
          "UPDATE agent_sessions SET status='idle', active_turn_id=NULL, last_error=?, updated_at=? WHERE session_id=?",
        )
        .run(outcome === 'failed' ? (error ?? 'The runtime failed') : null, now, sessionId);
      this.activity(`agent.turn.${outcome}`, { sessionId });
      return this.session(sessionId);
    });
  }
  /**
   * Records one turn's usage. Thread-scoped usage is a cumulative total: the row is the total
   * minus the thread's previous stored total, field by field and never below zero, and the total
   * is kept for the next turn. A late update that missed its own turn is therefore counted in the
   * next one. A thread with no earlier row (a new thread, or one that predates this table)
   * counts its whole total, so the first turn after an upgrade on an old Codex thread over-counts.
   */
  private recordUsage(
    sessionId: string,
    turnId: string,
    session: AgentSession,
    usage: TokenUsage,
    now: string,
  ) {
    const threadId = session.threadId;
    let delta = {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
    };
    if (usage.scope === 'thread') {
      const before = threadId
        ? (this.sql
            .prepare(
              `SELECT cum_input_tokens AS input, cum_output_tokens AS output, cum_cache_read_tokens AS cacheRead, cum_cache_write_tokens AS cacheWrite
               FROM agent_token_usage WHERE thread_id=? AND cum_input_tokens IS NOT NULL ORDER BY rowid DESC LIMIT 1`,
            )
            .get(threadId) as typeof delta | undefined)
        : undefined;
      if (before)
        delta = {
          input: Math.max(0, usage.input - before.input),
          output: Math.max(0, usage.output - before.output),
          cacheRead: Math.max(0, usage.cacheRead - before.cacheRead),
          cacheWrite: Math.max(0, usage.cacheWrite - before.cacheWrite),
        };
    }
    const cumulative = usage.scope === 'thread';
    this.sql
      .prepare(
        `INSERT INTO agent_token_usage (id, session_id, turn_id, thread_id, runtime, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
           cum_input_tokens, cum_output_tokens, cum_cache_read_tokens, cum_cache_write_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        sessionId,
        turnId,
        threadId,
        session.runtime,
        delta.input,
        delta.output,
        delta.cacheRead,
        delta.cacheWrite,
        cumulative ? usage.input : null,
        cumulative ? usage.output : null,
        cumulative ? usage.cacheRead : null,
        cumulative ? usage.cacheWrite : null,
        now,
      );
  }
  /** Usage of the last 31 days, summed by UTC hour, session and runtime. */
  tokenUsage(): TokenUsageBucket[] {
    const since = new Date(this.now().getTime() - 31 * 24 * 3600_000).toISOString();
    return this.sql
      .prepare(
        `SELECT session_id AS sessionId, runtime, strftime('%Y-%m-%dT%H:00:00.000Z', created_at) AS hour,
           SUM(input_tokens) AS input, SUM(output_tokens) AS output,
           SUM(cache_read_tokens) AS cacheRead, SUM(cache_write_tokens) AS cacheWrite
         FROM agent_token_usage WHERE created_at >= ?
         GROUP BY session_id, runtime, hour ORDER BY hour, session_id`,
      )
      .all(since) as TokenUsageBucket[];
  }
  /** Prepares a session's agent row before its first turn (role, config, worktree). */
  prepare(
    sessionId: string,
    values: {
      role?: AgentRole;
      configId?: string | null;
      runtime?: AgentRuntime | null;
      permission?: AgentPermission;
      orchestration?: OrchestrationSnapshot | null;
    },
  ): AgentSession {
    return this.transaction(() => {
      const current = this.session(sessionId);
      const now = this.timestamp();
      this.sql
        .prepare(
          `INSERT INTO agent_sessions (session_id, role, config_id, runtime, permission, orchestration, status, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'idle', ?)
           ON CONFLICT(session_id) DO UPDATE SET role=excluded.role, config_id=excluded.config_id,
             runtime=excluded.runtime, permission=excluded.permission, orchestration=excluded.orchestration,
             updated_at=excluded.updated_at`,
        )
        .run(
          sessionId,
          values.role ?? current.role,
          values.configId === undefined ? current.configId : values.configId,
          values.runtime === undefined ? current.runtime : values.runtime,
          values.permission ?? current.permission,
          values.orchestration === undefined
            ? current.orchestration && JSON.stringify(current.orchestration)
            : values.orchestration && JSON.stringify(values.orchestration),
          now,
        );
      return this.session(sessionId);
    });
  }
  /** Records a managed worktree; a session owns at most one, created before its first turn. */
  /**
   * Records the agent a session runs and its assembled instructions. Taken when a session first
   * runs an agent or switches to another, so later edits to the agent change new sessions only.
   */
  snapshotAgent(
    sessionId: string,
    agent: AgentSnapshot,
    instructions: string | null,
  ): AgentSession {
    this.sql
      .prepare(
        'UPDATE agent_sessions SET agent_snapshot=?, instructions_snapshot=?, updated_at=? WHERE session_id=?',
      )
      .run(JSON.stringify(agent), instructions, this.timestamp(), sessionId);
    return this.session(sessionId);
  }
  /** Instructions assembled when the session's agent was snapshotted; null for older sessions. */
  instructions(sessionId: string): string | null {
    const row = this.sql
      .prepare('SELECT instructions_snapshot AS value FROM agent_sessions WHERE session_id=?')
      .get(sessionId) as { value: string | null } | undefined;
    return row?.value ?? null;
  }
  attachWorktree(sessionId: string, worktree: Omit<AgentWorktree, 'status'>): AgentSession {
    return this.transaction(() => {
      const current = this.session(sessionId);
      if (current.worktree) throw new WorkspaceError(409, 'This session already has a worktree');
      if (current.threadId || current.status !== 'idle')
        throw new WorkspaceError(409, 'A worktree can only be added before the first message');
      this.prepare(sessionId, {});
      this.sql
        .prepare(
          "UPDATE agent_sessions SET worktree_path=?, branch=?, base_revision=?, worktree_status='active', updated_at=? WHERE session_id=?",
        )
        .run(worktree.path, worktree.branch, worktree.baseRevision, this.timestamp(), sessionId);
      // The first attempt's base stays on the task, since a hand-back later moves the session's.
      this.sql
        .prepare(
          'UPDATE agent_tasks SET base_revision=COALESCE(base_revision, ?) WHERE worker_session_id=?',
        )
        .run(worktree.baseRevision, sessionId);
      this.activity('agent.worktree.created', { sessionId, branch: worktree.branch });
      return this.session(sessionId);
    });
  }
  /** Moves a worktree's base, after the engine merged the integration branch into it. */
  rebaseWorktree(sessionId: string, baseRevision: string): AgentSession {
    this.sql
      .prepare('UPDATE agent_sessions SET base_revision=?, updated_at=? WHERE session_id=?')
      .run(baseRevision, this.timestamp(), sessionId);
    return this.session(sessionId);
  }
  markWorktreeDiscarded(sessionId: string): AgentSession {
    this.sql
      .prepare(
        "UPDATE agent_sessions SET worktree_status='discarded', updated_at=? WHERE session_id=?",
      )
      .run(this.timestamp(), sessionId);
    this.activity('agent.worktree.discarded', { sessionId });
    return this.session(sessionId);
  }
  /** The newest assistant message of the session's latest turn, used as a fallback summary. */
  lastAssistantText(sessionId: string): string | null {
    const row = this.sql
      .prepare(
        "SELECT text FROM agent_items WHERE session_id=? AND kind='assistant' AND text!='' ORDER BY sequence DESC LIMIT 1",
      )
      .get(sessionId) as { text: string } | undefined;
    return row?.text ?? null;
  }
  pendingApprovals(sessionIds: string[]): AgentItem[] {
    if (!sessionIds.length) return [];
    return (
      this.sql
        .prepare(
          `SELECT ${itemColumns} FROM agent_items WHERE kind='approval' AND status='pending' AND session_id IN (${sessionIds.map(() => '?').join(',')}) ORDER BY created_at`,
        )
        .all(...sessionIds) as ItemRow[]
    ).map(row);
  }
  summaries(): AgentSummary[] {
    return (
      this.sql
        .prepare(
          `SELECT a.session_id AS sessionId, a.role, a.runtime, NULLIF(json_extract(a.agent_snapshot,'$.name'),'') AS agentName, a.status, a.last_error AS lastError,
           (SELECT COUNT(*) FROM agent_items i WHERE i.session_id=a.session_id AND i.kind='approval' AND i.status='pending') AS pendingApprovals,
           (SELECT COUNT(*) FROM agent_items i WHERE i.session_id=a.session_id AND i.kind='user') AS turns,
           (SELECT MAX(i.updated_at) FROM agent_items i WHERE i.session_id=a.session_id) AS lastActivityAt,
           a.worktree_status='active' AS worktree
         FROM agent_sessions a ORDER BY a.rowid`,
        )
        .all() as (Omit<AgentSummary, 'worktree'> & { worktree: number })[]
    ).map((summary) => ({ ...summary, worktree: summary.worktree === 1 }));
  }
  /**
   * After an engine restart no in-engine runtime is attached, so in-flight turns become
   * interrupted. Sessions whose runner unit is still active keep running; the supervisor
   * reports a unit that is gone.
   */
  recover() {
    this.transaction(() => {
      const now = this.timestamp();
      this.sql
        .prepare(
          `UPDATE agent_items SET status=CASE WHEN kind='approval' THEN 'expired' ELSE 'interrupted' END, updated_at=?
           WHERE status IN ('running','pending') AND session_id NOT IN (SELECT l.session_id FROM live_runs l JOIN runs r ON r.id=l.run_id WHERE r.status IN ('created','running','cancelPending'))`,
        )
        .run(now);
      this.sql
        .prepare(
          `UPDATE agent_sessions SET status='idle', active_turn_id=NULL, last_error='The engine restarted during this turn.', updated_at=?
           WHERE status!='idle' AND session_id NOT IN (SELECT l.session_id FROM live_runs l JOIN runs r ON r.id=l.run_id WHERE r.status IN ('created','running','cancelPending'))`,
        )
        .run(now);
    });
  }
  /** Which process hosts the session's turns; chosen while the session is idle. */
  setHost(sessionId: string, host: 'engine' | 'runner') {
    this.prepare(sessionId, {});
    this.sql.prepare('UPDATE agent_sessions SET host=? WHERE session_id=?').run(host, sessionId);
  }
  host(sessionId: string): 'engine' | 'runner' {
    const row = this.sql
      .prepare('SELECT host FROM agent_sessions WHERE session_id=?')
      .get(sessionId) as { host: 'engine' | 'runner' } | undefined;
    return row?.host ?? 'engine';
  }
  private byKey(sessionId: string, turnId: string, key: string): AgentItem | null {
    const found = this.sql
      .prepare(
        `SELECT ${itemColumns} FROM agent_items WHERE session_id=? AND turn_id=? AND native_key=? ORDER BY sequence DESC LIMIT 1`,
      )
      .get(sessionId, turnId, key) as ItemRow | undefined;
    return found ? row(found) : null;
  }
  /**
   * Applies a runner's item update like the in-engine host does: repeated updates replace the
   * item, streamed text stays when a completion omits it, and empty reasoning is dropped.
   */
  applyLiveItem(
    sessionId: string,
    turnId: string,
    update: {
      key: string;
      kind: Exclude<AgentItemKind, 'user' | 'approval'>;
      status: AgentItemStatus;
      text: string;
      detail?: string | null;
      data?: Data;
    },
  ): { item: AgentItem | null; removed: boolean } {
    const existing = this.byKey(sessionId, turnId, update.key);
    if (
      update.kind === 'reasoning' &&
      update.status === 'complete' &&
      !update.text.trim() &&
      !existing?.text.trim()
    ) {
      if (existing) this.removeItem(existing.id);
      return { item: null, removed: !!existing };
    }
    if (existing)
      return {
        item: this.updateItem(existing.id, {
          status: update.status,
          text: update.text || existing.text,
          detail:
            update.detail === undefined || update.detail === null ? existing.detail : update.detail,
          data: { ...existing.data, ...update.data },
        }),
        removed: false,
      };
    return {
      item: this.insert(sessionId, turnId, {
        kind: update.kind,
        status: update.status,
        text: update.text,
        detail: update.detail ?? null,
        data: update.data ?? {},
        nativeKey: update.key,
      }),
      removed: false,
    };
  }
  /** Appends streamed text (or command output) to an item, creating it when it is new. */
  appendLiveDelta(
    sessionId: string,
    turnId: string,
    key: string,
    kind: 'assistant' | 'reasoning' | 'command',
    text: string,
  ): { item: AgentItem; created: boolean } {
    const found = this.byKey(sessionId, turnId, key);
    const existing =
      found ??
      this.insert(sessionId, turnId, { kind, status: 'running', text: '', nativeKey: key });
    const item =
      kind === 'command'
        ? this.updateItem(existing.id, { detail: (existing.detail ?? '') + text })
        : this.updateItem(existing.id, { text: existing.text + text });
    return { item, created: !found };
  }
  /** A pending approval item bound to its exact, durable approval. */
  addLiveApproval(
    sessionId: string,
    turnId: string,
    values: { key: string; title: string; detail: string | null; data: Data },
    approvalId: string,
  ): AgentItem {
    const item = this.insert(sessionId, turnId, {
      kind: 'approval',
      status: 'pending',
      text: values.title,
      detail: values.detail,
      data: values.data,
      nativeKey: `approval:${values.key}`,
    });
    this.sql.prepare('UPDATE agent_items SET approval_id=? WHERE id=?').run(approvalId, item.id);
    this.activity('agent.approval.requested', { sessionId });
    return item;
  }
  /** The approval item linked to a durable approval. */
  approvalItem(approvalId: string): AgentItem | null {
    const found = this.sql
      .prepare(`SELECT ${itemColumns} FROM agent_items WHERE approval_id=?`)
      .get(approvalId) as ItemRow | undefined;
    return found ? row(found) : null;
  }
  approvalIdOf(itemId: string): string | null {
    const found = this.sql
      .prepare('SELECT approval_id AS approvalId FROM agent_items WHERE id=?')
      .get(itemId) as { approvalId: string | null } | undefined;
    return found?.approvalId ?? null;
  }
}
