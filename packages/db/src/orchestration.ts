import { randomUUID } from 'node:crypto';
import {
  type AgentConfig,
  type AgentCriterionResult,
  type AgentListing,
  type AgentMessage,
  type AgentMessageKind,
  type AgentOutcomeSummary,
  type AgentPermission,
  type AgentPlan,
  type AgentRuntime,
  type AgentTask,
  type AgentTaskAttempt,
  type AgentTaskOutcome,
  type AgentTaskStatus,
  type AgentTeam,
  agentTeamInput,
  FINAL_TASK_STATUSES,
  ORCHESTRATION_LIMITS,
  type OrchestrationSnapshot,
  type PlanProgress,
  type PlanStep,
  type PlanTier,
  type ProjectAgentSettings,
  type ProjectMemory,
  projectAgentSettingsInput,
  type ReviewPass,
  type ReviewProposal,
  type SessionOutcome,
  type TaskCheckResult,
  type TaskOutcome,
  type TaskOutcomeKind,
  WorkspaceError,
} from '@ai-workspace/shared';
import type Database from 'better-sqlite3';
import { EVAL_COORDINATORS } from './evals.js';

const configColumns =
  "id, name, description, role, use_for AS useFor, runtime, model, effort, prompt, sha256, CASE status WHEN 'pending' THEN 'ok' ELSE status END AS status, error, created_at AS createdAt, updated_at AS updatedAt";
const settingsColumns =
  'project_id AS projectId, default_worker_config_id AS defaultWorkerConfigId, permission, max_active_workers AS maxActiveWorkers, max_tasks AS maxTasks, max_turns_per_task AS maxTurnsPerTask, max_revisions AS maxRevisions, max_stalls AS maxStalls, team_id AS teamId, instructions, setup_command AS setupCommand, review_schedule AS reviewSchedule, review_runtime AS reviewRuntime, review_model AS reviewModel, review_effort AS reviewEffort, updated_at AS updatedAt';
const teamColumns =
  'id, name, description, instructions, default_worker_config_id AS defaultWorkerConfigId, created_at AS createdAt, updated_at AS updatedAt';
const taskColumns =
  't.id, t.coordinator_session_id AS coordinatorSessionId, t.worker_session_id AS workerSessionId, t.config_id AS configId, t.title, t.spec, t.criteria, t.check_command AS "check", t.paths, t.criteria_results AS criteriaResults, t.revisions, t.contract, t.blocked_by AS blockedBy, t.review_of AS reviewOf, t.review_task_id AS reviewTaskId, t.attempt, t.status, t.outcome, t.summary, t.files, t.turns, t.cancel_requested AS cancelRequested, t.created_at AS createdAt, t.updated_at AS updatedAt, t.reported_at AS reportedAt';
const messageColumns =
  'id, task_id AS taskId, direction, kind, origin, body, in_reply_to AS inReplyTo, created_at AS createdAt, delivered_at AS deliveredAt';
type SettingsRow = Omit<ProjectAgentSettings, 'workers'>;
type TeamRow = Omit<AgentTeam, 'workers' | 'projectIds'>;
type TaskRow = Omit<
  AgentTask,
  | 'files'
  | 'criteria'
  | 'paths'
  | 'criteriaResults'
  | 'cancelRequested'
  | 'contract'
  | 'lastMessage'
  | 'openQuestion'
  | 'branch'
  | 'baseRevision'
> & {
  contract: number;
  files: string;
  criteria: string;
  paths: string;
  criteriaResults: string;
  cancelRequested: number;
};
/** Tasks that still hold a worker slot. */
const ACTIVE = "('queued','running','awaiting')";
const FINAL = `(${FINAL_TASK_STATUSES.map((status) => `'${status}'`).join(',')})`;

export const DEFAULT_CAPS = {
  maxActiveWorkers: 3,
  maxTasks: 8,
  maxTurnsPerTask: 20,
  maxRevisions: ORCHESTRATION_LIMITS.revisions,
  maxStalls: ORCHESTRATION_LIMITS.stalls,
} as const;

/** One agent file as the engine read it, for the index. */
export interface IndexedAgent {
  id: string;
  status: 'ok' | 'invalid';
  name: string;
  description: string;
  role: AgentConfig['role'];
  useFor: string;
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
        `INSERT INTO agent_configs (id, name, description, role, use_for, runtime, model, effort, prompt, sha256, status, error, created_at, updated_at)
         VALUES (@id, @name, @description, @role, @useFor, @runtime, @model, @effort, @prompt, @sha256, @status, @error, @now, @now)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description, role=excluded.role,
           use_for=excluded.use_for, runtime=excluded.runtime,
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
              OR EXISTS (SELECT 1 FROM project_agent_settings s JOIN agent_team_members m ON m.team_id=s.team_id
                         WHERE s.project_id=p.id AND m.config_id=@id)
           ORDER BY p.name`,
        )
        .all({ id }) as { name: string }[]
    ).map((row) => row.name);
  }
  /** How many projects' teams include each agent, for the library cards. */
  teamCounts(): Record<string, number> {
    const rows = this.sql
      .prepare(
        `SELECT id, COUNT(DISTINCT project_id) AS count FROM (
           SELECT config_id AS id, project_id FROM project_agent_members
           UNION ALL SELECT m.config_id, s.project_id FROM agent_team_members m
             JOIN project_agent_settings s ON s.team_id=m.team_id
         ) GROUP BY id`,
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
         UNION ALL SELECT 1 FROM agent_team_members WHERE config_id=@id
         UNION ALL SELECT 1 FROM agent_teams WHERE default_worker_config_id=@id
         LIMIT 1`,
      )
      .get({ id });
  }

  private members(table: 'project' | 'team', id: string) {
    return this.sql
      .prepare(
        table === 'project'
          ? "SELECT config_id AS configId, note FROM project_agent_members WHERE project_id=? AND role='worker' ORDER BY position"
          : "SELECT config_id AS configId, note FROM agent_team_members WHERE team_id=? AND role='worker' ORDER BY position",
      )
      .all(id) as { configId: string; note: string }[];
  }
  /** The coordinator is built in, so a roster is its workers. */
  private roster(table: 'project' | 'team', id: string) {
    return { workers: this.members(table, id) };
  }
  /** A project with a team uses the team's roster and default worker. */
  private withTeam(row: SettingsRow): ProjectAgentSettings {
    if (row.teamId) {
      const team = this.sql
        .prepare('SELECT default_worker_config_id AS id, instructions FROM agent_teams WHERE id=?')
        .get(row.teamId) as { id: string | null; instructions: string } | undefined;
      if (team)
        return {
          ...row,
          defaultWorkerConfigId: team.id,
          instructions: team.instructions,
          ...this.roster('team', row.teamId),
        };
    }
    return { ...row, teamId: null, ...this.roster('project', row.projectId) };
  }
  private writeRoster(table: 'project' | 'team', id: string, roster: Pick<AgentTeam, 'workers'>) {
    const column = table === 'project' ? 'project_id' : 'team_id';
    const name = table === 'project' ? 'project_agent_members' : 'agent_team_members';
    this.sql.prepare(`DELETE FROM ${name} WHERE ${column}=?`).run(id);
    const insert = this.sql.prepare(
      `INSERT INTO ${name} (${column}, config_id, role, note, position) VALUES (?, ?, ?, ?, ?)`,
    );
    roster.workers.forEach((member, index) => {
      insert.run(id, member.configId, 'worker', member.note, index);
    });
  }
  /** Dedupes workers and checks members: new ones must be usable, kept ones may be broken. */
  private checkRoster(
    before: Pick<AgentTeam, 'workers'>,
    values: Pick<AgentTeam, 'workers' | 'defaultWorkerConfigId'>,
  ) {
    const kept = new Set(before.workers.map((member) => member.configId));
    const workers = values.workers.filter(
      (member, index) =>
        values.workers.findIndex((other) => other.configId === member.configId) === index,
    );
    for (const id of [
      ...workers.map((member) => member.configId),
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
    // The engine sends every implementer report to the one reviewer, so a team has at most one.
    if (workers.filter((member) => this.config(member.configId).role === 'reviewer').length > 1)
      throw new WorkspaceError(400, 'A team has at most one reviewer');
    return { workers };
  }

  teams(): AgentTeam[] {
    return (
      this.sql
        .prepare(`SELECT ${teamColumns} FROM agent_teams ORDER BY lower(name), id`)
        .all() as TeamRow[]
    ).map((row) => this.withRoster(row));
  }
  private withRoster(row: TeamRow): AgentTeam {
    const projectIds = (
      this.sql
        .prepare(
          'SELECT project_id AS id FROM project_agent_settings WHERE team_id=? ORDER BY rowid',
        )
        .all(row.id) as { id: string }[]
    ).map((item) => item.id);
    return { ...row, ...this.roster('team', row.id), projectIds };
  }
  team(id: string): AgentTeam {
    const row = this.sql.prepare(`SELECT ${teamColumns} FROM agent_teams WHERE id=?`).get(id) as
      | TeamRow
      | undefined;
    if (!row) throw new WorkspaceError(404, 'Team not found');
    return this.withRoster(row);
  }
  /** Creates a team, or replaces one's name and roster when `id` is given. */
  saveTeam(id: string | null, input: unknown): AgentTeam {
    const values = agentTeamInput.parse(input);
    return this.transaction(() => {
      const before = id ? this.team(id) : { workers: [], instructions: '' };
      const roster = this.checkRoster(before, values);
      const instructions = values.instructions ?? before.instructions;
      const now = this.timestamp();
      const teamId = id ?? randomUUID();
      if (id)
        this.sql
          .prepare(
            'UPDATE agent_teams SET name=?, description=?, instructions=?, default_worker_config_id=?, updated_at=? WHERE id=?',
          )
          .run(
            values.name,
            values.description,
            instructions,
            values.defaultWorkerConfigId,
            now,
            id,
          );
      else
        this.sql
          .prepare(
            'INSERT INTO agent_teams (id, name, description, instructions, default_worker_config_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            teamId,
            values.name,
            values.description,
            instructions,
            values.defaultWorkerConfigId,
            now,
            now,
          );
      this.writeRoster('team', teamId, roster);
      // Linked projects' settings changed with the roster; bump them so editors reload.
      this.sql
        .prepare('UPDATE project_agent_settings SET updated_at=? WHERE team_id=?')
        .run(now, teamId);
      this.activity(id ? 'agent.team.updated' : 'agent.team.created', { teamId });
      return this.team(teamId);
    });
  }
  /** Deletes a team; projects using it keep a copy of its roster as their own. */
  deleteTeam(id: string) {
    this.transaction(() => {
      const team = this.team(id);
      const now = this.timestamp();
      for (const projectId of team.projectIds) {
        this.writeRoster('project', projectId, team);
        this.sql
          .prepare(
            'UPDATE project_agent_settings SET team_id=NULL, default_worker_config_id=?, instructions=?, updated_at=? WHERE project_id=?',
          )
          .run(team.defaultWorkerConfigId, team.instructions, now, projectId);
      }
      this.sql.prepare('DELETE FROM agent_team_members WHERE team_id=?').run(id);
      this.sql.prepare('DELETE FROM agent_teams WHERE id=?').run(id);
      this.activity('agent.team.deleted', { teamId: id });
    });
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
      teamId: null,
      instructions: '',
      setupCommand: '',
      reviewSchedule: 'off',
      reviewRuntime: null,
      reviewModel: '',
      reviewEffort: '',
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
  /**
   * Saves permission and caps, and either links a team or replaces the project's own roster.
   * With a team linked, the roster in `input` is written to that team, so every project sharing
   * it sees the edit.
   */
  saveProjectSettings(projectId: string, input: unknown): ProjectAgentSettings {
    const values = projectAgentSettingsInput.parse(input);
    return this.transaction(() => {
      const before = this.projectSettings(projectId);
      const team = values.teamId ? this.team(values.teamId) : null;
      // Linking a team keeps its roster; editing a linked team's roster writes through.
      const roster =
        team && before.teamId !== team.id ? team : this.checkRoster(team ?? before, values);
      const defaultWorker =
        team && before.teamId !== team.id
          ? team.defaultWorkerConfigId
          : values.defaultWorkerConfigId;
      const now = this.timestamp();
      this.sql
        .prepare(
          `INSERT INTO project_agent_settings (project_id, default_worker_config_id, permission, max_active_workers, max_tasks, max_turns_per_task, max_revisions, max_stalls, team_id, instructions, setup_command, review_schedule, review_runtime, review_model, review_effort, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET default_worker_config_id=excluded.default_worker_config_id,
             max_revisions=excluded.max_revisions, max_stalls=excluded.max_stalls,
             instructions=excluded.instructions, setup_command=excluded.setup_command,
             review_schedule=excluded.review_schedule, review_runtime=excluded.review_runtime,
             review_model=excluded.review_model, review_effort=excluded.review_effort,
             permission=excluded.permission, max_active_workers=excluded.max_active_workers,
             max_tasks=excluded.max_tasks, max_turns_per_task=excluded.max_turns_per_task,
             team_id=excluded.team_id, updated_at=excluded.updated_at`,
        )
        .run(
          projectId,
          team ? null : defaultWorker,
          values.permission,
          values.maxActiveWorkers,
          values.maxTasks,
          values.maxTurnsPerTask,
          values.maxRevisions ?? before.maxRevisions ?? ORCHESTRATION_LIMITS.revisions,
          values.maxStalls ?? before.maxStalls ?? ORCHESTRATION_LIMITS.stalls,
          team?.id ?? null,
          // A linked project keeps the team's instructions; its own copy waits for an unlink.
          team ? before.instructions : (values.instructions ?? before.instructions),
          values.setupCommand ?? before.setupCommand,
          values.reviewSchedule ?? before.reviewSchedule,
          values.reviewRuntime === undefined ? before.reviewRuntime : values.reviewRuntime,
          values.reviewModel ?? before.reviewModel,
          values.reviewEffort ?? before.reviewEffort,
          now,
        );
      if (team) {
        if (before.teamId === team.id) {
          this.writeRoster('team', team.id, roster);
          this.sql
            .prepare(
              'UPDATE agent_teams SET default_worker_config_id=?, instructions=?, updated_at=? WHERE id=?',
            )
            .run(defaultWorker, values.instructions ?? before.instructions, now, team.id);
          this.sql
            .prepare('UPDATE project_agent_settings SET updated_at=? WHERE team_id=?')
            .run(now, team.id);
        }
      } else this.writeRoster('project', projectId, roster);
      this.activity('project.agentSettings.updated', { projectId });
      return this.projectSettings(projectId);
    });
  }

  plan(coordinatorSessionId: string): AgentPlan | null {
    const row = this.sql
      .prepare(
        `SELECT coordinator_session_id AS coordinatorSessionId, tier, facts, steps, progress,
           stalled_wakes AS stalledWakes, paused, auto, updated_at AS updatedAt
         FROM agent_plans WHERE coordinator_session_id=?`,
      )
      .get(coordinatorSessionId) as
      | (Omit<AgentPlan, 'steps' | 'progress' | 'paused' | 'auto'> & {
          steps: string;
          progress: string | null;
          paused: number;
          auto: number;
        })
      | undefined;
    if (!row) return null;
    return {
      ...row,
      steps: JSON.parse(row.steps) as PlanStep[],
      progress: row.progress ? (JSON.parse(row.progress) as PlanProgress) : null,
      paused: row.paused === 1,
      auto: row.auto === 1,
    };
  }
  plans(): AgentPlan[] {
    return (
      this.sql
        .prepare('SELECT coordinator_session_id AS id FROM agent_plans ORDER BY rowid')
        .all() as {
        id: string;
      }[]
    ).flatMap((row) => this.plan(row.id) ?? []);
  }
  /** Writes or replaces the plan; the stall count and pause carry over. */
  savePlan(
    coordinatorSessionId: string,
    values: { tier: PlanTier; facts?: string; steps: { text: string; taskIds?: string[] }[] },
    auto = false,
  ): AgentPlan {
    const steps = values.steps.slice(0, ORCHESTRATION_LIMITS.planSteps).map((step) => ({
      text: clip(step.text.trim(), ORCHESTRATION_LIMITS.planStepChars),
      taskIds: (step.taskIds ?? []).slice(0, 10),
    }));
    this.sql
      .prepare(
        `INSERT INTO agent_plans (coordinator_session_id, tier, facts, steps, auto, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(coordinator_session_id) DO UPDATE SET tier=excluded.tier, facts=excluded.facts,
           steps=excluded.steps, auto=excluded.auto, updated_at=excluded.updated_at`,
      )
      .run(
        coordinatorSessionId,
        values.tier,
        clip(values.facts?.trim() ?? '', ORCHESTRATION_LIMITS.factsChars),
        JSON.stringify(steps),
        auto ? 1 : 0,
        this.timestamp(),
      );
    this.activity('agent.plan.updated', { coordinatorSessionId, tier: values.tier });
    return this.plan(coordinatorSessionId) as AgentPlan;
  }
  /** The summary the coordinator wrote at its last rebuild; null before the first. */
  summary(coordinatorSessionId: string): string | null {
    const row = this.sql
      .prepare('SELECT body FROM agent_summaries WHERE coordinator_session_id=?')
      .get(coordinatorSessionId) as { body: string } | undefined;
    return row?.body ?? null;
  }
  saveSummary(coordinatorSessionId: string, body: string) {
    this.sql
      .prepare(
        `INSERT INTO agent_summaries (coordinator_session_id, body, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(coordinator_session_id) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at`,
      )
      .run(
        coordinatorSessionId,
        clip(body.trim(), ORCHESTRATION_LIMITS.sessionSummaryChars),
        this.timestamp(),
      );
  }
  /**
   * A project's live memory notes, oldest first; every project when none is given. Rejected
   * proposals are kept but never listed here, so no prompt, count or Needs you item sees them.
   */
  memories(projectId?: string): ProjectMemory[] {
    return this.memoryRows(projectId).filter((item) => item.status !== 'rejected');
  }
  /** Proposals the person rejected, oldest first, for the review pass. */
  rejectedMemories(projectId: string): ProjectMemory[] {
    return this.memoryRows(projectId).filter((item) => item.status === 'rejected');
  }
  private memoryRows(projectId?: string): ProjectMemory[] {
    const columns =
      'id, project_id AS projectId, body, status, session_id AS sessionId, review_pass_id AS reviewPassId, review_evidence AS evidence, created_at AS createdAt, updated_at AS updatedAt';
    const rows = (
      projectId
        ? this.sql
            .prepare(
              `SELECT ${columns} FROM project_memories WHERE project_id=? ORDER BY created_at, rowid`,
            )
            .all(projectId)
        : this.sql
            .prepare(`SELECT ${columns} FROM project_memories ORDER BY created_at, rowid`)
            .all()
    ) as (Omit<ProjectMemory, 'evidence'> & { evidence: string | null })[];
    return rows.map((row) => ({
      ...row,
      evidence: row.evidence ? (JSON.parse(row.evidence) as string[]) : [],
    }));
  }
  memory(id: string): ProjectMemory {
    const found = this.memories().find((item) => item.id === id);
    if (!found) throw new WorkspaceError(404, 'Memory note not found');
    return found;
  }
  /**
   * A coordinator's proposal, waiting for the person in Needs you. A review pass's proposal
   * carries the pass and its evidence, and must leave room for the notes already approved,
   * this pass's other waiting additions and, if it frees any, its waiting retirements.
   */
  proposeMemory(
    projectId: string,
    sessionId: string,
    body: string,
    review?: { passId: string; evidence: string[] },
  ): ProjectMemory {
    return this.transaction(() => {
      const pending = this.memories(projectId).filter((item) => item.status === 'pending');
      if (pending.length >= ORCHESTRATION_LIMITS.memoryPending)
        throw new WorkspaceError(
          409,
          `${pending.length} memory proposals are already waiting for the person`,
        );
      const text = clip(body.trim(), ORCHESTRATION_LIMITS.memoryNoteChars);
      if (review) {
        const used = this.memories(projectId)
          .filter((item) => item.status === 'approved')
          .reduce((total, item) => total + item.body.length, 0);
        const added = pending
          .filter((item) => item.reviewPassId === review.passId)
          .reduce((total, item) => total + item.body.length, 0);
        const freed = this.reviewProposals(projectId, { passId: review.passId, status: 'pending' })
          .filter((item) => item.kind === 'memory_retire' || item.kind === 'memory_revise')
          .reduce(
            (total, item) => total + Math.max(0, item.oldText.length - (item.newText ?? '').length),
            0,
          );
        if (used + added + text.length - freed > ORCHESTRATION_LIMITS.memoryChars)
          throw new WorkspaceError(
            409,
            `Project memory would be over its ${ORCHESTRATION_LIMITS.memoryChars} characters (${used} approved, ${added} already proposed by this pass, ${freed} freed by your retirements and revisions). Propose retirements or shorter revisions with memory_retire and memory_revise first, then propose this again.`,
          );
      }
      const id = randomUUID();
      const now = this.timestamp();
      this.sql
        .prepare(
          "INSERT INTO project_memories (id, project_id, body, status, session_id, review_pass_id, review_evidence, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          projectId,
          text,
          sessionId,
          review?.passId ?? null,
          review ? JSON.stringify(review.evidence) : null,
          now,
          now,
        );
      this.activity('project.memory.proposed', { projectId, id });
      return this.memory(id);
    });
  }
  /**
   * Writes a note as approved: a new one from the person, or an edit or approval of an
   * existing one. Approved notes together stay within the prompt budget.
   */
  saveMemory(projectId: string, id: string | null, body: string): ProjectMemory {
    return this.transaction(() => {
      const text = body.trim();
      if (!text) throw new WorkspaceError(400, 'A memory note needs text');
      if (text.length > ORCHESTRATION_LIMITS.memoryNoteChars)
        throw new WorkspaceError(
          400,
          `Keep a note under ${ORCHESTRATION_LIMITS.memoryNoteChars} characters`,
        );
      const current = id ? this.memory(id) : null;
      if (current && current.projectId !== projectId)
        throw new WorkspaceError(404, 'Memory note not found');
      const used = this.memories(projectId)
        .filter((item) => item.status === 'approved' && item.id !== id)
        .reduce((total, item) => total + item.body.length, 0);
      if (used + text.length > ORCHESTRATION_LIMITS.memoryChars)
        throw new WorkspaceError(
          409,
          `Project memory is full (${ORCHESTRATION_LIMITS.memoryChars} characters); shorten or delete a note first`,
        );
      const now = this.timestamp();
      const noteId = current?.id ?? randomUUID();
      if (current)
        this.sql
          .prepare("UPDATE project_memories SET body=?, status='approved', updated_at=? WHERE id=?")
          .run(text, now, noteId);
      else
        this.sql
          .prepare(
            "INSERT INTO project_memories (id, project_id, body, status, created_at, updated_at) VALUES (?, ?, ?, 'approved', ?, ?)",
          )
          .run(noteId, projectId, text, now, now);
      this.activity('project.memory.saved', { projectId, id: noteId });
      return this.memory(noteId);
    });
  }
  /** Rejects a pending proposal, keeping it as `rejected`. False when it is not pending. */
  rejectMemory(projectId: string, id: string): boolean {
    return this.transaction(() => {
      const current = this.memoryRows().find((item) => item.id === id);
      if (!current || current.projectId !== projectId)
        throw new WorkspaceError(404, 'Memory note not found');
      if (current.status !== 'pending') return false;
      const now = this.timestamp();
      this.sql
        .prepare("UPDATE project_memories SET status='rejected', updated_at=? WHERE id=?")
        .run(now, id);
      this.activity('project.memory.rejected', { projectId, id });
      return true;
    });
  }
  /** Deletes a note, or a proposal the person withdraws. */
  deleteMemory(projectId: string, id: string) {
    const current = this.memory(id);
    if (current.projectId !== projectId) throw new WorkspaceError(404, 'Memory note not found');
    this.sql.prepare('DELETE FROM project_memories WHERE id=?').run(id);
    this.activity('project.memory.deleted', { projectId, id });
  }
  // Review passes and what they propose.

  /** A task of the person's sessions, not of an eval run's hidden coordinator. */
  private static readonly NOT_EVAL = `t.coordinator_session_id NOT IN (${EVAL_COORDINATORS})`;
  private static readonly PASS_COLUMNS =
    'id, project_id AS projectId, session_id AS sessionId, runtime, model, effort, status, origin, since, summary, error, started_at AS startedAt, ended_at AS endedAt';
  private static readonly PROPOSAL_COLUMNS =
    'id, project_id AS projectId, review_pass_id AS reviewPassId, kind, target_id AS targetId, old_text AS oldText, new_text AS newText, reason, evidence, status, created_at AS createdAt, decided_at AS decidedAt, gate_baseline_run_id AS gateBaselineRunId, gate_candidate_run_id AS gateCandidateRunId, gate_verdict AS gateVerdict';

  /**
   * Starts a pass. Only one runs per project, and its input is every outcome row written after
   * the previous finished pass started.
   */
  startReviewPass(input: {
    projectId: string;
    sessionId: string | null;
    runtime: AgentRuntime;
    model: string;
    effort: string;
    origin: 'manual' | 'scheduled';
  }): ReviewPass {
    return this.transaction(() => {
      if (this.runningReviewPass(input.projectId))
        throw new WorkspaceError(409, 'A review pass is already running for this project');
      const id = randomUUID();
      this.sql
        .prepare(
          `INSERT INTO review_passes (id, project_id, session_id, runtime, model, effort, status, origin, since, started_at)
           VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          input.sessionId,
          input.runtime,
          input.model,
          input.effort,
          input.origin,
          this.lastDoneReviewStart(input.projectId),
          this.timestamp(),
        );
      this.activity('project.review.started', { projectId: input.projectId, passId: id });
      return this.reviewPass(id);
    });
  }
  reviewPass(id: string): ReviewPass {
    const found = this.sql
      .prepare(`SELECT ${OrchestrationStore.PASS_COLUMNS} FROM review_passes WHERE id=?`)
      .get(id) as ReviewPass | undefined;
    if (!found) throw new WorkspaceError(404, 'Review pass not found');
    return found;
  }
  /** A project's passes, newest first. */
  reviewPasses(projectId: string, limit = 10): ReviewPass[] {
    return this.sql
      .prepare(
        `SELECT ${OrchestrationStore.PASS_COLUMNS} FROM review_passes WHERE project_id=? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
      )
      .all(projectId, limit) as ReviewPass[];
  }
  runningReviewPass(projectId: string): ReviewPass | null {
    return (
      (this.sql
        .prepare(
          `SELECT ${OrchestrationStore.PASS_COLUMNS} FROM review_passes WHERE project_id=? AND status='running'`,
        )
        .get(projectId) as ReviewPass | undefined) ?? null
    );
  }
  /** The pass a review agent's session belongs to; null for any other session. */
  reviewPassOfSession(sessionId: string): ReviewPass | null {
    return (
      (this.sql
        .prepare(`SELECT ${OrchestrationStore.PASS_COLUMNS} FROM review_passes WHERE session_id=?`)
        .get(sessionId) as ReviewPass | undefined) ?? null
    );
  }
  /** When the latest finished pass started, which is where the next one's input begins. */
  lastDoneReviewStart(projectId: string): string | null {
    const row = this.sql
      .prepare(
        "SELECT started_at AS at FROM review_passes WHERE project_id=? AND status='done' ORDER BY started_at DESC, rowid DESC LIMIT 1",
      )
      .get(projectId) as { at: string } | undefined;
    return row?.at ?? null;
  }
  /** When the latest pass, however it ended, started. */
  lastReviewStart(projectId: string): string | null {
    const row = this.sql
      .prepare(
        'SELECT started_at AS at FROM review_passes WHERE project_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1',
      )
      .get(projectId) as { at: string } | undefined;
    return row?.at ?? null;
  }
  /** Whether any task or session outcome was written after `since` (any at all when null). */
  hasOutcomesSince(projectId: string, since: string | null): boolean {
    return !!this.sql
      .prepare(
        `SELECT 1 FROM agent_task_outcomes WHERE project_id=? AND created_at > ?
         UNION ALL SELECT 1 FROM agent_session_outcomes WHERE project_id=? AND updated_at > ? LIMIT 1`,
      )
      .get(projectId, since ?? '', projectId, since ?? '');
  }
  /** Ends a running pass. False when it was not running, so the first ending wins. */
  finishReviewPass(
    passId: string,
    status: 'done' | 'failed' | 'cancelled',
    details: { summary?: string; error?: string | null } = {},
  ): boolean {
    return this.transaction(() => {
      const changed = this.sql
        .prepare(
          "UPDATE review_passes SET status=?, summary=?, error=?, ended_at=? WHERE id=? AND status='running'",
        )
        .run(
          status,
          clip(details.summary ?? '', ORCHESTRATION_LIMITS.sessionSummaryChars),
          details.error ? clip(details.error, 500) : null,
          this.timestamp(),
          passId,
        ).changes;
      if (changed) this.activity('project.review.ended', { passId, status });
      return changed > 0;
    });
  }
  /** Passes still marked running after a restart cannot continue: their turn is gone. */
  failRunningReviewPasses() {
    this.sql
      .prepare(
        "UPDATE review_passes SET status='failed', error='The engine restarted during the pass', ended_at=? WHERE status='running'",
      )
      .run(this.timestamp());
  }

  private proposalRow(
    row: Omit<ReviewProposal, 'evidence'> & { evidence: string },
  ): ReviewProposal {
    return { ...row, evidence: JSON.parse(row.evidence) as string[] };
  }
  /** A project's proposals, oldest first. */
  reviewProposals(
    projectId: string,
    filter: { passId?: string; status?: ReviewProposal['status'] } = {},
  ): ReviewProposal[] {
    return (
      this.sql
        .prepare(
          `SELECT ${OrchestrationStore.PROPOSAL_COLUMNS} FROM review_proposals WHERE project_id=?
             AND (? IS NULL OR review_pass_id=?) AND (? IS NULL OR status=?) ORDER BY created_at, rowid`,
        )
        .all(
          projectId,
          filter.passId ?? null,
          filter.passId ?? null,
          filter.status ?? null,
          filter.status ?? null,
        ) as (Omit<ReviewProposal, 'evidence'> & { evidence: string })[]
    ).map((row) => this.proposalRow(row));
  }
  reviewProposal(projectId: string, id: string): ReviewProposal {
    const row = this.sql
      .prepare(
        `SELECT ${OrchestrationStore.PROPOSAL_COLUMNS} FROM review_proposals WHERE id=? AND project_id=?`,
      )
      .get(id, projectId) as (Omit<ReviewProposal, 'evidence'> & { evidence: string }) | undefined;
    if (!row) throw new WorkspaceError(404, 'Proposal not found');
    return this.proposalRow(row);
  }
  /** Records a proposal from a running pass, waiting for the person. */
  addReviewProposal(input: {
    projectId: string;
    passId: string;
    kind: ReviewProposal['kind'];
    targetId: string;
    oldText: string;
    newText: string | null;
    reason: string;
    evidence: string[];
  }): ReviewProposal {
    const id = randomUUID();
    this.sql
      .prepare(
        `INSERT INTO review_proposals (id, project_id, review_pass_id, kind, target_id, old_text, new_text, reason, evidence, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        input.projectId,
        input.passId,
        input.kind,
        input.targetId,
        input.oldText,
        input.newText,
        input.reason,
        JSON.stringify(input.evidence),
        this.timestamp(),
      );
    this.activity('project.review.proposed', { projectId: input.projectId, id, kind: input.kind });
    return this.reviewProposal(input.projectId, id);
  }
  private decide(id: string, status: 'accepted' | 'rejected' | 'stale', newText?: string | null) {
    this.sql
      .prepare(
        "UPDATE review_proposals SET status=?, new_text=COALESCE(?, new_text), decided_at=? WHERE id=? AND status='pending'",
      )
      .run(status, newText ?? null, this.timestamp(), id);
  }
  /**
   * Decides a waiting proposal whose target the caller wrote (or found stale) outside the
   * database transaction. A proposal that is no longer waiting is left as it was.
   */
  decideReviewProposal(
    projectId: string,
    id: string,
    status: 'accepted' | 'stale',
    newText?: string,
  ): ReviewProposal {
    return this.transaction(() => {
      this.reviewProposal(projectId, id);
      this.decide(id, status, newText);
      return this.reviewProposal(projectId, id);
    });
  }
  /** Records the eval gate's runs and verdict on a proposal; the proposal's text is untouched. */
  setProposalGate(
    projectId: string,
    id: string,
    gate: {
      baselineRunId: string | null;
      candidateRunId: string | null;
      verdict: ReviewProposal['gateVerdict'];
    },
  ): ReviewProposal {
    this.reviewProposal(projectId, id);
    this.sql
      .prepare(
        'UPDATE review_proposals SET gate_baseline_run_id=?, gate_candidate_run_id=?, gate_verdict=? WHERE id=?',
      )
      .run(gate.baselineRunId, gate.candidateRunId, gate.verdict, id);
    return this.reviewProposal(projectId, id);
  }
  /** Rejects a waiting proposal; it changes nothing else. False when it was not waiting. */
  rejectReviewProposal(projectId: string, id: string): boolean {
    return this.transaction(() => {
      const proposal = this.reviewProposal(projectId, id);
      if (proposal.status !== 'pending') return false;
      this.decide(id, 'rejected');
      return true;
    });
  }
  /**
   * Accepts a waiting proposal. The target is read again first: if it no longer reads as it did
   * when the proposal was made, the proposal goes stale and nothing is written. A note's edit is
   * written here; for a playbook or agent file `apply` writes it and says whether it could (the
   * caller reads the target again inside it). `newText` is the person's edited replacement.
   */
  acceptReviewProposal(
    projectId: string,
    id: string,
    newText: string | undefined,
    apply?: (proposal: ReviewProposal, replacement: string) => boolean,
  ): { result: 'accepted' | 'stale'; proposal: ReviewProposal } {
    return this.transaction(() => {
      const proposal = this.reviewProposal(projectId, id);
      if (proposal.status !== 'pending')
        throw new WorkspaceError(409, 'This proposal has already been decided');
      const replacement = newText ?? proposal.newText ?? '';
      let current = true;
      if (proposal.kind === 'memory_revise' || proposal.kind === 'memory_retire') {
        const note = this.memoryRows(projectId).find((item) => item.id === proposal.targetId);
        if (!note || note.status !== 'approved' || note.body !== proposal.oldText) current = false;
        else if (proposal.kind === 'memory_revise')
          this.saveMemory(projectId, note.id, replacement);
        else {
          this.sql.prepare('DELETE FROM project_memories WHERE id=?').run(note.id);
          this.activity('project.memory.deleted', { projectId, id: note.id });
        }
      } else current = apply ? apply(proposal, replacement) : false;
      if (!current) {
        this.decide(id, 'stale');
        return { result: 'stale' as const, proposal: this.reviewProposal(projectId, id) };
      }
      this.decide(id, 'accepted', newText);
      return { result: 'accepted' as const, proposal: this.reviewProposal(projectId, id) };
    });
  }
  /**
   * Writes an edit to the playbook the project's coordinator reads: its linked team's
   * instructions, or its own. False (nothing written) when that is not the playbook the
   * proposal was made against, or `oldText` no longer occurs exactly once.
   */
  applyPlaybookEdit(
    projectId: string,
    targetId: string,
    oldText: string,
    replacement: string,
  ): boolean {
    return this.transaction(() => {
      const settings = this.projectSettings(projectId);
      if (this.playbookOwner(projectId) !== targetId) return false;
      const parts = settings.instructions.split(oldText);
      if (parts.length !== 2) return false;
      const { projectId: _, updatedAt: __, ...rest } = settings;
      this.saveProjectSettings(projectId, { ...rest, instructions: parts.join(replacement) });
      return true;
    });
  }
  /** Who owns the playbook a project's coordinator reads: `team:<id>` or `project:<id>`. */
  playbookOwner(projectId: string): string {
    const settings = this.projectSettings(projectId);
    return settings.teamId ? `team:${settings.teamId}` : `project:${projectId}`;
  }

  /** Records the coordinator's progress check; a stalled answer counts toward the pause. */
  recordProgress(
    coordinatorSessionId: string,
    progress: Omit<PlanProgress, 'at'>,
    maxStalls: number,
  ): AgentPlan | null {
    const plan = this.plan(coordinatorSessionId);
    if (!plan) return null;
    const stalled = !progress.done && (progress.looping || !progress.progressing);
    const stalledWakes = stalled ? plan.stalledWakes + 1 : 0;
    const paused = plan.paused || stalledWakes >= maxStalls;
    this.sql
      .prepare(
        'UPDATE agent_plans SET progress=?, stalled_wakes=?, paused=?, updated_at=? WHERE coordinator_session_id=?',
      )
      .run(
        JSON.stringify({
          ...progress,
          next: clip(progress.next, ORCHESTRATION_LIMITS.planStepChars),
          at: this.timestamp(),
        }),
        stalledWakes,
        paused ? 1 : 0,
        this.timestamp(),
        coordinatorSessionId,
      );
    if (paused && !plan.paused) {
      this.activity('agent.plan.paused', { coordinatorSessionId, stalledWakes });
      this.touchSessionOutcome(coordinatorSessionId, { stalled: true });
    }
    return this.plan(coordinatorSessionId);
  }
  /** An eval run's hidden coordinator: its tasks never write outcome rows. */
  private isEvalCoordinator(sessionId: string) {
    return !!this.sql
      .prepare('SELECT 1 FROM eval_runs WHERE coordinator_session_id=?')
      .get(sessionId);
  }
  /** The base of a task's first attempt; null for a task from before it was recorded. */
  firstBase(taskId: string): string | null {
    const row = this.sql
      .prepare('SELECT base_revision AS base FROM agent_tasks WHERE id=?')
      .get(taskId) as { base: string | null } | undefined;
    return row?.base ?? null;
  }
  /** The merge-time check on a task's accepted work, as the engine ran or skipped it. */
  setCheckResult(taskId: string, result: TaskCheckResult) {
    this.sql.prepare('UPDATE agent_tasks SET check_result=? WHERE id=?').run(result, taskId);
  }

  /**
   * Writes the task's outcome row now that it is final. One row per task: a task that is
   * resumed and finishes again rewrites it (and its `createdAt`), so the row is always the
   * true final one. Reviews are not rows: a final review's verdict goes to the session row
   * instead, and a per-task review is already counted on the task it judged.
   */
  private recordOutcome(taskId: string, kind?: 'revision_limit') {
    const task = this.sql
      .prepare(
        `SELECT id, title, coordinator_session_id AS coordinatorId, worker_session_id AS workerId,
           config_id AS configId, status, outcome, revisions, review_of AS reviewOf,
           review_task_id AS reviewTaskId, check_result AS checkResult, check_command AS command,
           created_at AS createdAt, updated_at AS endedAt
         FROM agent_tasks WHERE id=?`,
      )
      .get(taskId) as
      | {
          id: string;
          title: string;
          coordinatorId: string;
          workerId: string;
          configId: string;
          status: 'completed' | 'failed' | 'cancelled';
          outcome: AgentTaskOutcome | null;
          revisions: number;
          reviewOf: string | null;
          reviewTaskId: string | null;
          checkResult: TaskCheckResult | null;
          command: string | null;
          createdAt: string;
          endedAt: string;
        }
      | undefined;
    if (!task || this.isEvalCoordinator(task.coordinatorId)) return;
    if (task.reviewOf) {
      if (task.reviewOf === task.coordinatorId && task.status === 'completed' && task.outcome)
        this.touchSessionOutcome(task.coordinatorId, {
          finalReview: task.outcome === 'succeeded' ? 'passed' : 'failed',
        });
      return;
    }
    const project = this.sql
      .prepare('SELECT project_id AS id FROM sessions WHERE id=?')
      .get(task.coordinatorId) as { id: string } | undefined;
    if (!project) return;
    const label: TaskOutcomeKind =
      task.status === 'cancelled'
        ? 'cancelled'
        : task.status === 'failed'
          ? (kind ?? 'error')
          : task.outcome === 'succeeded'
            ? 'accepted'
            : task.outcome === 'failed'
              ? 'reported_failed'
              : 'unreported';
    const config = this.sql
      .prepare(
        "SELECT name, COALESCE(role, 'implementer') AS role, runtime, model, effort FROM agent_configs WHERE id=?",
      )
      .get(task.configId) as
      | { name: string; role: string; runtime: string; model: string; effort: string }
      | undefined;
    const worker = this.sql
      .prepare('SELECT runtime, model FROM agent_sessions WHERE session_id=?')
      .get(task.workerId) as { runtime: string | null; model: string | null } | undefined;
    const judged = task.reviewTaskId
      ? (this.sql
          .prepare('SELECT criteria_results AS results FROM agent_tasks WHERE id=?')
          .get(task.reviewTaskId) as { results: string } | undefined)
      : undefined;
    const results = judged ? (JSON.parse(judged.results) as AgentCriterionResult[]) : [];
    const approvals = this.sql
      .prepare(
        "SELECT COUNT(*) AS asked, COALESCE(SUM(status='denied'), 0) AS denied FROM agent_items WHERE session_id=? AND kind='approval'",
      )
      .get(task.workerId) as { asked: number; denied: number };
    const tokens = this.sql
      .prepare(
        'SELECT COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output FROM agent_token_usage WHERE session_id=?',
      )
      .get(task.workerId) as { input: number; output: number };
    const now = this.timestamp();
    const wallMs = Math.max(0, Date.parse(task.endedAt) - Date.parse(task.createdAt)) || 0;
    this.sql
      .prepare(
        `INSERT INTO agent_task_outcomes (task_id, coordinator_session_id, project_id, title, agent_id, agent_name, role,
           runtime, model, effort, status, outcome, escalated, revisions, review_passed, review_failed, check_result,
           approvals_asked, approvals_denied, input_tokens, output_tokens, started_at, ended_at, wall_ms, created_at)
         VALUES (@taskId, @coordinatorId, @projectId, @title, @agentId, @agentName, @role,
           @runtime, @model, @effort, @status, @outcome, @escalated, @revisions, @reviewPassed, @reviewFailed, @check,
           @asked, @denied, @input, @output, @startedAt, @endedAt, @wallMs, @now)
         ON CONFLICT(task_id) DO UPDATE SET
           title=excluded.title, agent_id=excluded.agent_id, agent_name=excluded.agent_name, role=excluded.role,
           runtime=excluded.runtime, model=excluded.model, effort=excluded.effort, status=excluded.status,
           outcome=excluded.outcome, escalated=excluded.escalated, revisions=excluded.revisions,
           review_passed=excluded.review_passed, review_failed=excluded.review_failed,
           check_result=excluded.check_result, approvals_asked=excluded.approvals_asked,
           approvals_denied=excluded.approvals_denied, input_tokens=excluded.input_tokens,
           output_tokens=excluded.output_tokens, started_at=excluded.started_at, ended_at=excluded.ended_at,
           wall_ms=excluded.wall_ms, created_at=excluded.created_at`,
      )
      .run({
        taskId: task.id,
        coordinatorId: task.coordinatorId,
        projectId: project.id,
        title: task.title,
        agentId: task.configId,
        agentName: config?.name ?? null,
        role: config?.role ?? null,
        runtime: worker?.runtime ?? config?.runtime ?? null,
        model: worker?.model || config?.model || null,
        effort: config?.effort || null,
        status: task.status,
        outcome: label,
        escalated: label === 'revision_limit' ? 1 : 0,
        revisions: task.revisions,
        reviewPassed: judged ? results.filter((result) => result.met).length : null,
        reviewFailed: judged ? results.filter((result) => !result.met).length : null,
        check: task.checkResult ?? (task.command ? 'not_run' : 'none'),
        asked: approvals.asked,
        denied: approvals.denied,
        input: tokens.input,
        output: tokens.output,
        startedAt: task.createdAt,
        endedAt: task.endedAt,
        wallMs,
        now,
      });
    this.touchSessionOutcome(task.coordinatorId, {});
  }
  /**
   * Recounts a coordinator session's outcome row from its task rows and applies what changed.
   * There is no end-of-session event, so this runs whenever something it records happens.
   */
  private touchSessionOutcome(
    coordinatorId: string,
    patch: {
      finalReview?: 'passed' | 'failed';
      stalled?: boolean;
      integrationHead?: string;
      /** A bookkeeping write that is not new activity: `updated_at` stays as it was. */
      quiet?: boolean;
    },
  ) {
    const project = this.sql
      .prepare('SELECT project_id AS id FROM sessions WHERE id=?')
      .get(coordinatorId) as { id: string } | undefined;
    if (!project || this.isEvalCoordinator(coordinatorId)) return;
    const counts = this.sql
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(outcome='accepted'), 0) AS accepted,
           COALESCE(SUM(escalated), 0) AS escalated, COALESCE(SUM(status='cancelled'), 0) AS cancelled
         FROM agent_task_outcomes WHERE coordinator_session_id=?`,
      )
      .get(coordinatorId) as {
      total: number;
      accepted: number;
      escalated: number;
      cancelled: number;
    };
    const now = this.timestamp();
    this.sql
      .prepare(
        `INSERT INTO agent_session_outcomes (coordinator_session_id, project_id, tasks_total, tasks_accepted,
           tasks_escalated, tasks_cancelled, final_review, stalled, integration_head, merged, created_at, updated_at)
         VALUES (@id, @projectId, @total, @accepted, @escalated, @cancelled, @finalReview, @stalled, @head, 0, @now, @now)
         ON CONFLICT(coordinator_session_id) DO UPDATE SET
           tasks_total=excluded.tasks_total, tasks_accepted=excluded.tasks_accepted,
           tasks_escalated=excluded.tasks_escalated, tasks_cancelled=excluded.tasks_cancelled,
           final_review=COALESCE(excluded.final_review, final_review),
           stalled=MAX(stalled, excluded.stalled),
           merged=CASE WHEN excluded.integration_head IS NOT NULL AND excluded.integration_head IS NOT integration_head THEN 0 ELSE merged END,
           integration_head=COALESCE(excluded.integration_head, integration_head),
           updated_at=CASE WHEN @quiet THEN updated_at ELSE excluded.updated_at END`,
      )
      .run({
        id: coordinatorId,
        quiet: patch.quiet ? 1 : 0,
        projectId: project.id,
        ...counts,
        finalReview: patch.finalReview ?? null,
        stalled: patch.stalled ? 1 : 0,
        head: patch.integrationHead ?? null,
        now,
      });
  }
  /** Notes the integration branch's head after something merged into it. */
  recordIntegrationHead(coordinatorId: string, head: string, quiet = false) {
    this.touchSessionOutcome(coordinatorId, { integrationHead: head, quiet });
  }
  private static readonly OUTCOME_COLUMNS =
    `task_id AS taskId, coordinator_session_id AS coordinatorSessionId, project_id AS projectId, title,
           agent_id AS agentId, agent_name AS agentName, role, runtime, model, effort, status, outcome, escalated,
           revisions, review_passed AS reviewPassed, review_failed AS reviewFailed, check_result AS "check",
           approvals_asked AS approvalsAsked, approvals_denied AS approvalsDenied, input_tokens AS inputTokens,
           output_tokens AS outputTokens, started_at AS startedAt, ended_at AS endedAt, wall_ms AS wallMs,
           created_at AS createdAt`;
  private static outcomeRows(
    rows: (Omit<TaskOutcome, 'escalated'> & { escalated: number })[],
  ): TaskOutcome[] {
    return rows.map((row) => ({ ...row, escalated: row.escalated === 1 }));
  }
  /** Recent task outcomes of a project, most recently written first. */
  taskOutcomes(projectId: string, limit = 50, since?: string): TaskOutcome[] {
    return OrchestrationStore.outcomeRows(
      this.sql
        .prepare(
          `SELECT ${OrchestrationStore.OUTCOME_COLUMNS}
         FROM agent_task_outcomes WHERE project_id=? AND created_at > ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(projectId, since ?? '', limit) as never,
    );
  }
  /** The outcome row of one task, or null when it has none. */
  taskOutcome(taskId: string): TaskOutcome | null {
    return this.taskOutcomesById([taskId])[0] ?? null;
  }
  /** The outcome rows of these tasks, whichever of them have one. */
  taskOutcomesById(taskIds: string[]): TaskOutcome[] {
    if (!taskIds.length) return [];
    return OrchestrationStore.outcomeRows(
      this.sql
        .prepare(
          `SELECT ${OrchestrationStore.OUTCOME_COLUMNS} FROM agent_task_outcomes WHERE task_id IN (${taskIds.map(() => '?').join(',')})`,
        )
        .all(...taskIds) as never,
    );
  }
  /** Session outcome rows of a project, most recently updated first. */
  sessionOutcomes(projectId: string, limit = 20): SessionOutcome[] {
    const rows = this.sql
      .prepare(
        `SELECT coordinator_session_id AS coordinatorSessionId, project_id AS projectId, tasks_total AS tasksTotal,
           tasks_accepted AS tasksAccepted, tasks_escalated AS tasksEscalated, tasks_cancelled AS tasksCancelled,
           final_review AS finalReview, stalled, integration_head AS integrationHead, merged,
           merged_checked_at AS mergedCheckedAt, created_at AS createdAt, updated_at AS updatedAt
         FROM agent_session_outcomes WHERE project_id=? ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(projectId, limit) as (Omit<SessionOutcome, 'stalled' | 'merged'> & {
      stalled: number;
      merged: number;
    })[];
    return rows.map((row) => ({ ...row, stalled: row.stalled === 1, merged: row.merged === 1 }));
  }
  /** Per-agent totals over every outcome row of a project, most tasks first. */
  agentOutcomes(projectId: string): AgentOutcomeSummary[] {
    const rows = this.sql
      .prepare(
        `SELECT agent_id AS agentId, MAX(agent_name) AS name, COUNT(*) AS tasks,
           COALESCE(SUM(outcome='accepted'), 0) AS accepted, COALESCE(SUM(escalated), 0) AS escalated,
           COALESCE(SUM(status='cancelled'), 0) AS cancelled
         FROM agent_task_outcomes WHERE project_id=? AND agent_id IS NOT NULL
         GROUP BY agent_id ORDER BY tasks DESC, name`,
      )
      .all(projectId) as Omit<AgentOutcomeSummary, 'acceptanceRate'>[];
    return rows.map((row) => ({
      ...row,
      acceptanceRate:
        row.tasks - row.cancelled > 0 ? row.accepted / (row.tasks - row.cancelled) : null,
    }));
  }
  /**
   * The most recent sessions of a project whose integration branch is not yet known to be
   * merged, leaving out any checked since `checkedBefore`.
   */
  unmergedSessions(
    projectId: string,
    limit: number,
    checkedBefore: string,
  ): { coordinatorSessionId: string; integrationHead: string | null }[] {
    return this.sql
      .prepare(
        `SELECT coordinator_session_id AS coordinatorSessionId, integration_head AS integrationHead
         FROM agent_session_outcomes
         WHERE project_id=? AND merged=0 AND (merged_checked_at IS NULL OR merged_checked_at < ?)
         ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(projectId, checkedBefore, limit) as {
      coordinatorSessionId: string;
      integrationHead: string | null;
    }[];
  }
  /** Records a read-only merge check; `merged` only ever moves from false to true. */
  recordMergeCheck(coordinatorId: string, merged: boolean) {
    this.sql
      .prepare(
        'UPDATE agent_session_outcomes SET merged=MAX(merged, ?), merged_checked_at=? WHERE coordinator_session_id=?',
      )
      .run(merged ? 1 : 0, this.timestamp(), coordinatorId);
  }

  /** The person's message resumes a paused session and restarts the count. */
  resumePlan(coordinatorSessionId: string) {
    this.sql
      .prepare(
        'UPDATE agent_plans SET paused=0, stalled_wakes=0, updated_at=? WHERE coordinator_session_id=? AND (paused=1 OR stalled_wakes>0)',
      )
      .run(this.timestamp(), coordinatorSessionId);
  }
  /** The pause and stall count a plan has now, for a turn that may be refused before it runs. */
  planPause(coordinatorSessionId: string): { paused: number; stalledWakes: number } | null {
    const row = this.sql
      .prepare(
        'SELECT paused, stalled_wakes AS stalledWakes FROM agent_plans WHERE coordinator_session_id=?',
      )
      .get(coordinatorSessionId) as { paused: number; stalledWakes: number } | undefined;
    return row ?? null;
  }
  restorePlanPause(coordinatorSessionId: string, before: { paused: number; stalledWakes: number }) {
    this.sql
      .prepare(
        'UPDATE agent_plans SET paused=?, stalled_wakes=?, updated_at=? WHERE coordinator_session_id=?',
      )
      .run(before.paused, before.stalledWakes, this.timestamp(), coordinatorSessionId);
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
    // The worker's latest step, for live tasks only. UNIQUE(session_id, sequence) serves the
    // order, and the walk stops at the first item that is not the brief itself.
    const latest = FINAL_TASK_STATUSES.includes(row.status)
      ? undefined
      : (this.sql
          .prepare(
            "SELECT kind, text, updated_at AS at FROM agent_items WHERE session_id=? AND kind <> 'user' ORDER BY sequence DESC LIMIT 1",
          )
          .get(row.workerSessionId) as { kind: string; text: string; at: string } | undefined);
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
      criteria: JSON.parse(row.criteria) as string[],
      paths: JSON.parse(row.paths) as string[],
      criteriaResults: JSON.parse(row.criteriaResults) as AgentCriterionResult[],
      cancelRequested: row.cancelRequested === 1,
      contract: row.contract === 1,
      lastMessage: last ? { ...last, body: clip(last.body, 400) } : null,
      latestActivity: latest ? { ...latest, text: clip(latest.text, 160) } : null,
      openQuestion: question && !FINAL_TASK_STATUSES.includes(row.status) ? question : null,
    };
  }
  /** The IDs of every task run by a project's coordinator sessions. */
  taskIdsOfProject(projectId: string): string[] {
    return (
      this.sql
        .prepare(
          `SELECT t.id FROM agent_tasks t JOIN sessions s ON s.id=t.coordinator_session_id WHERE s.project_id=? AND ${OrchestrationStore.NOT_EVAL}`,
        )
        .all(projectId) as { id: string }[]
    ).map((row) => row.id);
  }
  tasks(coordinatorSessionId?: string): AgentTask[] {
    const rows = (
      coordinatorSessionId
        ? this.sql
            .prepare(
              `SELECT ${taskColumns} FROM agent_tasks t WHERE t.coordinator_session_id=? ORDER BY t.rowid`,
            )
            .all(coordinatorSessionId)
        : this.sql
            .prepare(
              `SELECT ${taskColumns} FROM agent_tasks t WHERE ${OrchestrationStore.NOT_EVAL} ORDER BY t.rowid`,
            )
            .all()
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
    criteria: string[];
    check?: string;
    paths?: string[];
    caps: OrchestrationSnapshot;
    /** Set for a reviewer's task: the task whose report it checks. */
    reviewOf?: string;
    contract?: boolean;
    /** Creates the task waiting on this one; it starts with startBlocked once that clears. */
    blockedBy?: string;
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
          `SELECT SUM(CASE WHEN review_of IS NULL THEN 1 ELSE 0 END) AS total,
             SUM(CASE WHEN status IN ${ACTIVE} AND blocked_by IS NULL THEN 1 ELSE 0 END) AS active
           FROM agent_tasks WHERE coordinator_session_id=?`,
        )
        .get(input.coordinatorSessionId) as { total: number | null; active: number | null };
      // A task that only waits takes no worker slot until it starts.
      if (!input.blockedBy && (counts.active ?? 0) >= input.caps.maxActiveWorkers)
        throw new WorkspaceError(
          409,
          `busy: ${counts.active} of ${input.caps.maxActiveWorkers} workers are already active`,
        );
      // Reviews are part of the work they check, so they do not count toward the task cap.
      if (!input.reviewOf && (counts.total ?? 0) >= input.caps.maxTasks)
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
          `INSERT INTO agent_tasks (id, coordinator_session_id, worker_session_id, config_id, title, spec, criteria, check_command, paths, review_of, contract, blocked_by, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(
          taskId,
          input.coordinatorSessionId,
          sessionId,
          input.configId,
          title,
          input.spec,
          JSON.stringify(input.criteria),
          input.check ?? null,
          JSON.stringify(input.paths ?? []),
          input.reviewOf ?? null,
          input.contract ? 1 : 0,
          input.blockedBy ?? null,
          now,
          now,
        );
      if (input.reviewOf)
        this.sql
          .prepare('UPDATE agent_tasks SET review_task_id=?, updated_at=? WHERE id=?')
          .run(taskId, now, input.reviewOf);
      this.activity('session.created', { sessionId });
      this.activity('agent.task.created', {
        taskId,
        coordinatorSessionId: input.coordinatorSessionId,
        workerSessionId: sessionId,
      });
      return this.task(taskId);
    });
  }
  /**
   * Starts the next attempt at a failed or interrupted task: the current attempt is kept in
   * `agent_task_attempts`, a fresh worker session takes over the task and its worktree, and the
   * per-attempt state resets. The old session no longer owns the task, so it cannot report.
   * Returns the new attempt, the one it replaced and the instructions that attempt never received.
   */
  retry(
    taskId: string,
    caps: OrchestrationSnapshot,
  ): { task: AgentTask; previous: AgentTaskAttempt; unreceived: AgentMessage[] } {
    return this.transaction(() => {
      const task = this.task(taskId);
      // A worker's failed or missing report closes the task as `completed` without success.
      const failed =
        task.status === 'failed' || (task.status === 'completed' && task.outcome !== 'succeeded');
      if (!failed && task.status !== 'interrupted')
        throw new WorkspaceError(
          409,
          `Only a failed or interrupted task can be retried (this one is ${task.status})`,
        );
      if (task.attempt >= ORCHESTRATION_LIMITS.attempts)
        throw new WorkspaceError(
          409,
          `Attempt limit reached (${ORCHESTRATION_LIMITS.attempts} attempts)`,
        );
      const { active } = this.sql
        .prepare(
          `SELECT COUNT(*) AS active FROM agent_tasks WHERE coordinator_session_id=? AND status IN ${ACTIVE}`,
        )
        .get(task.coordinatorSessionId) as { active: number };
      if (active >= caps.maxActiveWorkers)
        throw new WorkspaceError(
          409,
          `busy: ${active} of ${caps.maxActiveWorkers} workers are already active`,
        );
      const now = this.timestamp();
      this.sql
        .prepare(
          `INSERT INTO agent_task_attempts (task_id, attempt, worker_session_id, status, outcome, summary, files, criteria_results, turns, revisions, ended_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          task.id,
          task.attempt,
          task.workerSessionId,
          task.status,
          task.outcome,
          task.summary,
          JSON.stringify(task.files),
          JSON.stringify(task.criteriaResults),
          task.turns,
          task.revisions,
          now,
        );
      const unreceived = this.undeliveredDown(task.id);
      this.markDelivered(unreceived.map((message) => message.id));
      // The worker that asked is gone; its questions no longer wait for an answer.
      const unanswered = this.sql
        .prepare(
          `SELECT q.id FROM agent_messages q
           WHERE q.task_id=? AND q.kind='question' AND q.direction='up'
             AND NOT EXISTS (SELECT 1 FROM agent_messages a WHERE a.in_reply_to=q.id)`,
        )
        .all(task.id) as { id: string }[];
      for (const question of unanswered)
        this.addMessage({
          taskId: task.id,
          direction: 'down',
          kind: 'answer',
          origin: 'engine',
          body: 'Not answered: the task was retried.',
          inReplyTo: question.id,
          delivered: true,
        });
      const old = this.sql
        .prepare(
          `SELECT s.project_id AS projectId, s.title, a.runtime, a.worktree_path AS path, a.branch, a.base_revision AS baseRevision, a.worktree_status AS worktreeStatus
           FROM sessions s JOIN agent_sessions a ON a.session_id=s.id WHERE s.id=?`,
        )
        .get(task.workerSessionId) as {
        projectId: string;
        title: string;
        runtime: AgentRuntime;
        path: string | null;
        branch: string | null;
        baseRevision: string | null;
        worktreeStatus: string | null;
      };
      const sessionId = randomUUID();
      this.sql
        .prepare(
          'INSERT INTO sessions (id, project_id, title, created_at, parent_session_id) VALUES (?, ?, ?, ?, ?)',
        )
        .run(sessionId, old.projectId, old.title, now, task.coordinatorSessionId);
      this.sql
        .prepare(
          `INSERT INTO agent_sessions (session_id, role, config_id, runtime, permission, status, worktree_path, branch, base_revision, worktree_status, updated_at)
           VALUES (?, 'worker', ?, ?, ?, 'idle', ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          task.configId,
          old.runtime,
          caps.permission,
          old.path,
          old.branch,
          old.baseRevision,
          old.worktreeStatus,
          now,
        );
      // One session owns a worktree, so discarding from the old session cannot remove live work.
      if (old.worktreeStatus === 'active')
        this.sql
          .prepare(
            "UPDATE agent_sessions SET worktree_status='discarded', updated_at=? WHERE session_id=?",
          )
          .run(now, task.workerSessionId);
      this.sql
        .prepare(
          `UPDATE agent_tasks SET worker_session_id=?, attempt=attempt+1, status='queued', outcome=NULL, summary=NULL,
             files='[]', criteria_results='[]', turns=0, revisions=0, cancel_requested=0, reported_at=NULL, check_result=NULL, updated_at=?
           WHERE id=?`,
        )
        .run(sessionId, now, task.id);
      this.activity('session.created', { sessionId });
      this.activity('agent.task.retried', {
        taskId: task.id,
        attempt: task.attempt + 1,
        workerSessionId: sessionId,
      });
      return {
        task: this.task(task.id),
        previous: this.attempts(task.id).at(-1) as AgentTaskAttempt,
        unreceived,
      };
    });
  }
  /** Earlier attempts at a task, oldest first. */
  attempts(taskId: string): AgentTaskAttempt[] {
    const rows = this.sql
      .prepare(
        `SELECT attempt, worker_session_id AS workerSessionId, status, outcome, summary, files,
           criteria_results AS criteriaResults, turns, revisions, ended_at AS endedAt
         FROM agent_task_attempts WHERE task_id=? ORDER BY attempt`,
      )
      .all(taskId) as (Omit<AgentTaskAttempt, 'files' | 'criteriaResults'> & {
      files: string;
      criteriaResults: string;
    })[];
    return rows.map((row) => ({
      ...row,
      files: JSON.parse(row.files) as string[],
      criteriaResults: JSON.parse(row.criteriaResults) as AgentCriterionResult[],
    }));
  }
  /** Removes a task that never started (for example, its worktree could not be created). */
  abandonTask(taskId: string, reason: string): AgentTask {
    return this.setStatus(taskId, 'failed', { outcome: 'failed', summary: reason });
  }
  /**
   * Moves a task between states; a final task never changes again. Reported work only closes
   * here: reopening it takes a review, so a late status update cannot discard a report.
   */
  setStatus(
    taskId: string,
    status: AgentTaskStatus,
    extra: { outcome?: AgentTaskOutcome; summary?: string | null } = {},
  ): AgentTask {
    return this.transaction(() => {
      const current = this.task(taskId);
      if (FINAL_TASK_STATUSES.includes(current.status) || current.status === status) return current;
      if (current.status === 'reported' && !FINAL_TASK_STATUSES.includes(status)) return current;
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
      if (FINAL_TASK_STATUSES.includes(status)) this.recordOutcome(taskId);
      return this.task(taskId);
    });
  }
  /**
   * The worker's completion report, keyed by task and worker session: once, or once more after
   * each revision. Success waits for review as `reported`; failure closes the task. A second
   * call, or one from another session, changes nothing.
   */
  report(
    taskId: string,
    workerSessionId: string,
    values: {
      outcome: 'succeeded' | 'failed';
      summary: string;
      files: string[];
      criteriaResults: AgentCriterionResult[];
    },
  ): AgentTask {
    return this.transaction(() => {
      const now = this.timestamp();
      // A review is not reviewed itself: its report closes it.
      const reviewOf = (
        this.sql.prepare('SELECT review_of AS id FROM agent_tasks WHERE id=?').get(taskId) as
          | { id: string | null }
          | undefined
      )?.id;
      const status = values.outcome === 'succeeded' && !reviewOf ? 'reported' : 'completed';
      const changed = this.sql
        .prepare(
          `UPDATE agent_tasks SET status=?, outcome=?, summary=?, files=?, criteria_results=?, reported_at=?, updated_at=?
           WHERE id=? AND worker_session_id=? AND reported_at IS NULL AND status NOT IN ${FINAL}`,
        )
        .run(
          status,
          values.outcome,
          clip(values.summary, ORCHESTRATION_LIMITS.summaryChars),
          JSON.stringify(values.files.slice(0, ORCHESTRATION_LIMITS.files)),
          JSON.stringify(
            values.criteriaResults.map((result) => ({
              met: result.met,
              evidence: clip(result.evidence, ORCHESTRATION_LIMITS.evidenceChars),
            })),
          ),
          now,
          now,
          taskId,
          workerSessionId,
        ).changes;
      if (!changed) throw new WorkspaceError(409, 'This task has already been reported or closed');
      this.activity(`agent.task.${status}`, { taskId, outcome: values.outcome });
      if (status === 'completed') this.recordOutcome(taskId);
      return this.task(taskId);
    });
  }
  /**
   * The coordinator's verdict on reported work. Accepting completes it. Revising reopens it for
   * another report, or fails it once it has been sent back `ORCHESTRATION_LIMITS.revisions` times.
   */
  review(
    taskId: string,
    verdict: 'accept' | 'revise',
    maxRevisions: number = ORCHESTRATION_LIMITS.revisions,
  ): AgentTask {
    return this.transaction(() => {
      const task = this.task(taskId);
      if (task.status !== 'reported')
        throw new WorkspaceError(409, `This task is not waiting for review (${task.status})`);
      const now = this.timestamp();
      if (verdict === 'accept') {
        this.sql
          .prepare("UPDATE agent_tasks SET status='completed', updated_at=? WHERE id=?")
          .run(now, taskId);
        this.activity('agent.task.completed', { taskId, outcome: task.outcome });
        this.recordOutcome(taskId);
      } else if (task.revisions >= maxRevisions) {
        this.sql
          .prepare(
            "UPDATE agent_tasks SET status='failed', outcome='failed', summary=?, updated_at=? WHERE id=?",
          )
          .run(
            `Revision limit reached (${maxRevisions} revisions). Last report: ${task.summary ?? ''}`.slice(
              0,
              ORCHESTRATION_LIMITS.summaryChars,
            ),
            now,
            taskId,
          );
        this.activity('agent.task.failed', { taskId });
        this.recordOutcome(taskId, 'revision_limit');
      } else {
        // Queued until the notes reach the worker as its next turn.
        this.sql
          .prepare(
            "UPDATE agent_tasks SET status='queued', revisions=revisions+1, reported_at=NULL, updated_at=? WHERE id=?",
          )
          .run(now, taskId);
        this.activity('agent.task.revised', { taskId });
      }
      return this.task(taskId);
    });
  }
  /**
   * Clears a waiting task to start, or points it at the task it still waits on. Starting checks
   * the active-worker cap, so a cleared task may stay queued until a slot frees up.
   */
  unblock(taskId: string, blockedBy: string | null, maxActiveWorkers: number): boolean {
    return this.transaction(() => {
      const task = this.task(taskId);
      if (task.status !== 'queued' || !task.blockedBy) return false;
      if (blockedBy) {
        this.sql
          .prepare('UPDATE agent_tasks SET blocked_by=?, updated_at=? WHERE id=?')
          .run(blockedBy, this.timestamp(), taskId);
        return false;
      }
      const { active } = this.sql
        .prepare(
          `SELECT COUNT(*) AS active FROM agent_tasks
           WHERE coordinator_session_id=? AND status IN ${ACTIVE} AND blocked_by IS NULL`,
        )
        .get(task.coordinatorSessionId) as { active: number };
      if (active >= maxActiveWorkers) return false;
      this.sql
        .prepare('UPDATE agent_tasks SET blocked_by=NULL, updated_at=? WHERE id=?')
        .run(this.timestamp(), taskId);
      return true;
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
      // A review pass runs in the engine only, so none survives a restart.
      this.failRunningReviewPasses();
      // An eval run is driven by the engine, so none survives a restart; Resume requeues it.
      this.sql
        .prepare(
          "UPDATE eval_runs SET status='interrupted', ended_at=? WHERE status IN ('queued','running')",
        )
        .run(this.timestamp());
    });
  }
}
