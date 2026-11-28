import { randomUUID } from 'node:crypto';
import {
  EVAL_LIMITS,
  type EvalAgentSnapshot,
  type EvalBaseSource,
  type EvalBudget,
  type EvalCase,
  type EvalCaseStatus,
  type EvalKind,
  type EvalLevel,
  type EvalReviewer,
  type EvalRun,
  type EvalRunRole,
  type EvalRunStatus,
  type EvalSubject,
  type EvalTrial,
  type EvalTrialStatus,
  type EvalTrialSummary,
  type EvalValidation,
  WorkspaceError,
} from '@ai-workspace/shared';
import type Database from 'better-sqlite3';

const CASE_COLUMNS =
  'id, project_id AS projectId, level, kind, status, title, notes, source_task_id AS sourceTaskId, source_session_id AS sourceSessionId, source_outcome AS sourceOutcome, base_revision AS baseRevision, base_ref AS baseRef, base_subdir AS baseSubdir, base_source AS baseSource, prompt, criteria, check_command AS checkCommand, paths, setup_command AS setupCommand, agent_snapshot AS agent, reference_revision AS referenceRevision, validated_at AS validatedAt, validation, created_at AS createdAt, updated_at AS updatedAt';
const RUN_COLUMNS =
  'id, project_id AS projectId, coordinator_session_id AS coordinatorSessionId, role, proposal_id AS proposalId, subject, case_ids AS caseIds, k, budget, estimate, status, input_tokens AS inputTokens, output_tokens AS outputTokens, wall_ms AS wallMs, summary, started_at AS startedAt, ended_at AS endedAt, created_at AS createdAt';
const LIGHT_TRIAL_COLUMNS =
  'id, run_id AS runId, case_id AS caseId, n, session_id AS sessionId, status, check_passed AS checkPassed, scope_ok AS scopeOk, criteria_met AS criteriaMet, criteria_total AS criteriaTotal, reviewer, passed, approvals_denied AS approvalsDenied, taint, input_tokens AS inputTokens, output_tokens AS outputTokens, wall_ms AS wallMs, error';
const TRIAL_COLUMNS = LIGHT_TRIAL_COLUMNS.replace(
  'taint,',
  'taint, diff, check_output AS checkOutput,',
);

type CaseRow = Omit<EvalCase, 'criteria' | 'paths' | 'agent' | 'validation'> & {
  criteria: string;
  paths: string;
  agent: string | null;
  validation: string | null;
};
type RunRow = Omit<EvalRun, 'subject' | 'caseIds' | 'budget' | 'estimate' | 'summary'> & {
  subject: string | null;
  caseIds: string;
  budget: string;
  estimate: string | null;
  summary: string | null;
};
type TrialRow = Omit<EvalTrial, 'checkPassed' | 'scopeOk' | 'passed'> & {
  checkPassed: number | null;
  scopeOk: number | null;
  passed: number | null;
};
/** Hidden coordinators of eval runs: the one place that says which sessions belong to an eval. */
export const EVAL_COORDINATORS =
  'SELECT coordinator_session_id FROM eval_runs WHERE coordinator_session_id IS NOT NULL';
/** The condition, over a sessions table, for an eval run's hidden coordinator and its task sessions. */
export const evalSessionSql = (id = 'id', parent = 'parent_session_id') =>
  `(${id} IN (${EVAL_COORDINATORS}) OR ${parent} IN (${EVAL_COORDINATORS}))`;
const flag = (value: number | null) => (value === null ? null : value === 1);
const bit = (value: boolean | null | undefined) => (value == null ? null : value ? 1 : 0);
const parse = <T>(value: string | null): T | null =>
  value === null ? null : (JSON.parse(value) as T);

/** Eval cases, runs and trials. Eval sessions and tasks are told apart by their run. */
export class EvalStore {
  constructor(
    private readonly sql: Database.Database,
    private readonly now: () => Date,
  ) {}
  private timestamp() {
    return this.now().toISOString();
  }

  private hydrateCase(row: CaseRow): EvalCase {
    return {
      ...row,
      criteria: JSON.parse(row.criteria) as string[],
      paths: JSON.parse(row.paths) as string[],
      agent: parse<EvalAgentSnapshot>(row.agent),
      validation: parse<EvalValidation>(row.validation),
    };
  }
  cases(projectId: string): EvalCase[] {
    return (
      this.sql
        .prepare(
          `SELECT ${CASE_COLUMNS} FROM eval_cases WHERE project_id=? ORDER BY created_at DESC, rowid DESC`,
        )
        .all(projectId) as CaseRow[]
    ).map((row) => this.hydrateCase(row));
  }
  /** One case of the project; 404 for another project's. */
  case(projectId: string, id: string): EvalCase {
    const row = this.sql
      .prepare(`SELECT ${CASE_COLUMNS} FROM eval_cases WHERE id=? AND project_id=?`)
      .get(id, projectId) as CaseRow | undefined;
    if (!row) throw new WorkspaceError(404, 'Eval case not found');
    return this.hydrateCase(row);
  }
  /** The case frozen from a task, when there is one that is not retired. */
  caseForTask(projectId: string, taskId: string): EvalCase | null {
    const row = this.sql
      .prepare(
        `SELECT ${CASE_COLUMNS} FROM eval_cases WHERE project_id=? AND source_task_id=? AND status!='retired' ORDER BY rowid DESC LIMIT 1`,
      )
      .get(projectId, taskId) as CaseRow | undefined;
    return row ? this.hydrateCase(row) : null;
  }
  createCase(input: {
    projectId: string;
    id: string;
    kind: EvalKind;
    level?: EvalLevel;
    title: string;
    sourceTaskId: string | null;
    sourceSessionId: string | null;
    sourceOutcome: string | null;
    baseRevision: string;
    baseRef: string;
    baseSubdir: string;
    baseSource: EvalBaseSource;
    prompt: string;
    criteria: string[];
    checkCommand: string | null;
    paths: string[];
    setupCommand: string;
    agent: EvalAgentSnapshot | null;
  }): EvalCase {
    const now = this.timestamp();
    this.sql
      .prepare(
        `INSERT INTO eval_cases (id, project_id, level, kind, status, title, source_task_id, source_session_id, source_outcome,
           base_revision, base_ref, base_subdir, base_source, prompt, criteria, check_command, paths, setup_command,
           agent_snapshot, created_at, updated_at)
         VALUES (@id, @projectId, @level, @kind, 'draft', @title, @sourceTaskId, @sourceSessionId, @sourceOutcome,
           @baseRevision, @baseRef, @baseSubdir, @baseSource, @prompt, @criteria, @checkCommand, @paths, @setupCommand,
           @agent, @now, @now)`,
      )
      .run({
        ...input,
        level: input.level ?? 'task',
        criteria: JSON.stringify(input.criteria),
        paths: JSON.stringify(input.paths),
        agent: input.agent && JSON.stringify(input.agent),
        now,
      });
    return this.case(input.projectId, input.id);
  }
  /** The person's edits. A changed prompt, criteria, check, paths, setup or base clears Validate. */
  updateCase(
    projectId: string,
    id: string,
    patch: Partial<
      Pick<
        EvalCase,
        | 'title'
        | 'notes'
        | 'kind'
        | 'level'
        | 'prompt'
        | 'criteria'
        | 'checkCommand'
        | 'paths'
        | 'setupCommand'
        | 'referenceRevision'
      >
    >,
  ): EvalCase {
    const current = this.case(projectId, id);
    const next = { ...current, ...patch };
    const frozen =
      next.prompt !== current.prompt ||
      JSON.stringify(next.criteria) !== JSON.stringify(current.criteria) ||
      next.checkCommand !== current.checkCommand ||
      JSON.stringify(next.paths) !== JSON.stringify(current.paths) ||
      next.setupCommand !== current.setupCommand ||
      next.referenceRevision !== current.referenceRevision;
    // Only an edit of what a trial runs moves updated_at, so a title or note edit changes nothing.
    this.sql
      .prepare(
        `UPDATE eval_cases SET title=?, notes=?, kind=?, level=?, prompt=?, criteria=?, check_command=?, paths=?,
           setup_command=?, reference_revision=?, validated_at=?, validation=?, updated_at=? WHERE id=?`,
      )
      .run(
        next.title,
        next.notes,
        next.kind,
        next.level,
        next.prompt,
        JSON.stringify(next.criteria),
        next.checkCommand || null,
        JSON.stringify(next.paths),
        next.setupCommand,
        next.referenceRevision,
        frozen ? null : current.validatedAt,
        frozen ? null : current.validation && JSON.stringify(current.validation),
        frozen ? this.timestamp() : current.updatedAt,
        id,
      );
    return this.case(projectId, id);
  }
  /** Moves a case between draft, active and retired; at most 50 cases are active at once. */
  setCaseStatus(projectId: string, id: string, status: EvalCaseStatus): EvalCase {
    const current = this.case(projectId, id);
    if (status === 'active' && current.status !== 'active') {
      if (current.level !== 'task')
        throw new WorkspaceError(400, 'Only task cases can be activated for now');
      const { n } = this.sql
        .prepare("SELECT COUNT(*) AS n FROM eval_cases WHERE project_id=? AND status='active'")
        .get(projectId) as { n: number };
      if (n >= EVAL_LIMITS.activeCases)
        throw new WorkspaceError(
          409,
          `A project can have ${EVAL_LIMITS.activeCases} active cases at most; retire one first`,
        );
    }
    this.sql
      .prepare('UPDATE eval_cases SET status=?, updated_at=? WHERE id=?')
      .run(status, this.timestamp(), id);
    return this.case(projectId, id);
  }
  recordValidation(projectId: string, id: string, validation: EvalValidation): EvalCase {
    this.case(projectId, id);
    this.sql
      .prepare('UPDATE eval_cases SET validated_at=?, validation=?, updated_at=? WHERE id=?')
      .run(validation.at, JSON.stringify(validation), this.timestamp(), id);
    return this.case(projectId, id);
  }

  private hydrateRun(row: RunRow): EvalRun {
    return {
      ...row,
      subject: parse<EvalSubject>(row.subject),
      caseIds: JSON.parse(row.caseIds) as string[],
      budget: JSON.parse(row.budget) as EvalBudget,
      estimate: parse<Record<string, unknown>>(row.estimate),
      summary: parse<Record<string, unknown>>(row.summary),
    };
  }
  createRun(input: {
    projectId: string;
    role: EvalRunRole;
    proposalId?: string | null;
    subject?: EvalSubject | null;
    caseIds: string[];
    k: number;
    budget: EvalBudget;
    estimate?: Record<string, unknown> | null;
  }): EvalRun {
    const id = randomUUID();
    this.sql
      .prepare(
        `INSERT INTO eval_runs (id, project_id, role, proposal_id, subject, case_ids, k, budget, estimate, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(
        id,
        input.projectId,
        input.role,
        input.proposalId ?? null,
        input.subject ? JSON.stringify(input.subject) : null,
        JSON.stringify(input.caseIds),
        input.k,
        JSON.stringify(input.budget),
        input.estimate ? JSON.stringify(input.estimate) : null,
        this.timestamp(),
      );
    return this.run(id);
  }
  run(id: string): EvalRun {
    const row = this.sql.prepare(`SELECT ${RUN_COLUMNS} FROM eval_runs WHERE id=?`).get(id) as
      | RunRow
      | undefined;
    if (!row) throw new WorkspaceError(404, 'Eval run not found');
    return this.hydrateRun(row);
  }
  runs(projectId: string, limit = 10): EvalRun[] {
    return (
      this.sql
        .prepare(
          `SELECT ${RUN_COLUMNS} FROM eval_runs WHERE project_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(projectId, limit) as RunRow[]
    ).map((row) => this.hydrateRun(row));
  }
  /** The run of a project that is queued or running, when there is one. */
  activeRun(projectId: string): EvalRun | null {
    const row = this.sql
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM eval_runs WHERE project_id=? AND status IN ('queued','running') ORDER BY rowid LIMIT 1`,
      )
      .get(projectId) as RunRow | undefined;
    return row ? this.hydrateRun(row) : null;
  }
  /** Ends a run with its totals and metrics. `wallMs` is the whole run's, resumes included. */
  finishRun(
    runId: string,
    status: EvalRunStatus,
    result: { inputTokens: number; outputTokens: number; wallMs: number; summary: unknown },
  ): EvalRun {
    this.sql
      .prepare(
        'UPDATE eval_runs SET input_tokens=?, output_tokens=?, wall_ms=?, summary=? WHERE id=?',
      )
      .run(
        result.inputTokens,
        result.outputTokens,
        result.wallMs,
        JSON.stringify(result.summary),
        runId,
      );
    this.setRunStatus(runId, status);
    return this.run(runId);
  }
  /** Marks a run resumed: running again, with no end time. */
  reopenRun(runId: string) {
    this.sql.prepare("UPDATE eval_runs SET status='queued', ended_at=NULL WHERE id=?").run(runId);
  }
  /** Trials that did not finish go, so Resume runs exactly those (run, case, n) again. */
  dropUnfinishedTrials(runId: string): number {
    return this.sql
      .prepare(
        "DELETE FROM eval_trials WHERE run_id=? AND status IN ('queued','running','skipped','stopped')",
      )
      .run(runId).changes;
  }
  /** The sessions of trials that did not finish, so their working copies can be marked gone. */
  unfinishedTrialSessions(runId: string): string[] {
    return (
      this.sql
        .prepare(
          "SELECT session_id AS id FROM eval_trials WHERE run_id=? AND session_id IS NOT NULL AND status IN ('queued','running','skipped','stopped')",
        )
        .all(runId) as { id: string }[]
    ).map((row) => row.id);
  }
  skipTrial(runId: string, caseId: string, n: number) {
    this.createTrial(runId, caseId, n);
    this.sql
      .prepare(
        "UPDATE eval_trials SET status='skipped' WHERE run_id=? AND case_id=? AND n=? AND status='queued'",
      )
      .run(runId, caseId, n);
  }
  /**
   * The runs past the newest `keep` of a project, oldest first. A run that is active, or that a
   * waiting proposal's gate points at, is never listed.
   */
  expiredRuns(projectId: string, keep: number): EvalRun[] {
    return (
      this.sql
        .prepare(
          `SELECT ${RUN_COLUMNS} FROM eval_runs WHERE project_id=? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?`,
        )
        .all(projectId, keep) as RunRow[]
    )
      .map((row) => this.hydrateRun(row))
      .filter((run) => !['queued', 'running'].includes(run.status))
      .filter(
        (run) =>
          !this.sql
            .prepare(
              "SELECT 1 FROM review_proposals WHERE status='pending' AND (gate_baseline_run_id=@id OR gate_candidate_run_id=@id)",
            )
            .get({ id: run.id }),
      )
      .reverse();
  }
  deleteRun(runId: string) {
    this.sql.prepare('DELETE FROM eval_runs WHERE id=?').run(runId);
  }
  /** The hidden coordinator session that owns the run's tasks. */
  setRunCoordinator(runId: string, sessionId: string) {
    this.sql
      .prepare('UPDATE eval_runs SET coordinator_session_id=? WHERE id=?')
      .run(sessionId, runId);
  }
  setRunStatus(runId: string, status: EvalRunStatus) {
    const now = this.timestamp();
    const final = !['queued', 'running'].includes(status);
    this.sql
      .prepare(
        `UPDATE eval_runs SET status=?, started_at=CASE WHEN ?='running' AND started_at IS NULL THEN ? ELSE started_at END,
           ended_at=CASE WHEN ? THEN ? ELSE ended_at END WHERE id=?`,
      )
      .run(status, status, now, final ? 1 : 0, now, runId);
  }
  /** Whether a session or task belongs to an eval: it is hidden, and writes no outcome rows. */
  isEvalSession(sessionId: string): boolean {
    return !!this.sql
      .prepare(
        `SELECT 1 FROM sessions s WHERE s.id=@id AND ${evalSessionSql('s.id', 's.parent_session_id')}`,
      )
      .get({ id: sessionId });
  }
  private hydrateTrial(row: TrialRow): EvalTrial {
    return {
      ...row,
      checkPassed: flag(row.checkPassed),
      scopeOk: flag(row.scopeOk),
      passed: flag(row.passed),
    };
  }
  /** A trial row for (run, case, n); an existing one is returned as it is. */
  createTrial(runId: string, caseId: string, n: number): EvalTrial {
    this.sql
      .prepare(
        "INSERT OR IGNORE INTO eval_trials (id, run_id, case_id, n, status) VALUES (?, ?, ?, ?, 'queued')",
      )
      .run(randomUUID(), runId, caseId, n);
    return this.hydrateTrial(
      this.sql
        .prepare(`SELECT ${TRIAL_COLUMNS} FROM eval_trials WHERE run_id=? AND case_id=? AND n=?`)
        .get(runId, caseId, n) as TrialRow,
    );
  }
  trial(id: string): EvalTrial {
    const row = this.sql.prepare(`SELECT ${TRIAL_COLUMNS} FROM eval_trials WHERE id=?`).get(id) as
      | TrialRow
      | undefined;
    if (!row) throw new WorkspaceError(404, 'Eval trial not found');
    return this.hydrateTrial(row);
  }
  trials(runId: string): EvalTrial[] {
    return (
      this.sql
        .prepare(`SELECT ${TRIAL_COLUMNS} FROM eval_trials WHERE run_id=? ORDER BY n, rowid`)
        .all(runId) as TrialRow[]
    ).map((row) => this.hydrateTrial(row));
  }
  /** The run's trials without their diff and check output, which only the trial view needs. */
  trialSummaries(runId: string): EvalTrialSummary[] {
    return (
      this.sql
        .prepare(`SELECT ${LIGHT_TRIAL_COLUMNS} FROM eval_trials WHERE run_id=? ORDER BY n, rowid`)
        .all(runId) as (Omit<EvalTrialSummary, 'checkPassed' | 'scopeOk' | 'passed'> & {
        checkPassed: number | null;
        scopeOk: number | null;
        passed: number | null;
      })[]
    ).map((row) => ({
      ...row,
      checkPassed: flag(row.checkPassed),
      scopeOk: flag(row.scopeOk),
      passed: flag(row.passed),
    }));
  }
  /** Tokens the run's trials have used so far. */
  spentTokens(runId: string): number {
    const row = this.sql
      .prepare(
        'SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS n FROM eval_trials WHERE run_id=?',
      )
      .get(runId) as { n: number };
    return row.n;
  }
  startTrial(id: string, sessionId: string | null) {
    this.sql
      .prepare("UPDATE eval_trials SET status='running', session_id=? WHERE id=?")
      .run(sessionId, id);
  }
  setTrialSession(id: string, sessionId: string) {
    this.sql.prepare('UPDATE eval_trials SET session_id=? WHERE id=?').run(sessionId, id);
  }
  finishTrial(
    id: string,
    result: {
      status: EvalTrialStatus;
      checkPassed?: boolean | null;
      scopeOk?: boolean | null;
      criteriaMet?: number | null;
      criteriaTotal?: number | null;
      reviewer?: EvalReviewer | null;
      passed?: boolean | null;
      approvalsDenied?: number;
      taint?: string | null;
      diff?: string;
      checkOutput?: string;
      inputTokens?: number;
      outputTokens?: number;
      wallMs?: number;
      error?: string | null;
    },
  ): EvalTrial {
    this.sql
      .prepare(
        `UPDATE eval_trials SET status=?, check_passed=?, scope_ok=?, criteria_met=?, criteria_total=?, reviewer=?, passed=?,
           approvals_denied=?, taint=?, diff=?, check_output=?, input_tokens=?, output_tokens=?, wall_ms=?, error=? WHERE id=?`,
      )
      .run(
        result.status,
        bit(result.checkPassed),
        bit(result.scopeOk),
        result.criteriaMet ?? null,
        result.criteriaTotal ?? null,
        result.reviewer ?? null,
        bit(result.passed),
        result.approvalsDenied ?? 0,
        result.taint ?? null,
        result.diff ?? '',
        result.checkOutput ?? '',
        result.inputTokens ?? 0,
        result.outputTokens ?? 0,
        result.wallMs ?? 0,
        result.error ?? null,
        id,
      );
    return this.trial(id);
  }
  /** Tokens and denied approvals over a trial's sessions (the worker's and the reviewer's). */
  sessionUsage(sessionIds: string[]): {
    inputTokens: number;
    outputTokens: number;
    approvalsDenied: number;
  } {
    if (!sessionIds.length) return { inputTokens: 0, outputTokens: 0, approvalsDenied: 0 };
    const list = sessionIds.map(() => '?').join(',');
    const tokens = this.sql
      .prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o FROM agent_token_usage WHERE session_id IN (${list})`,
      )
      .get(...sessionIds) as { i: number; o: number };
    const approvals = this.sql
      .prepare(
        `SELECT COUNT(*) AS n FROM agent_items WHERE kind='approval' AND status='denied' AND session_id IN (${list})`,
      )
      .get(...sessionIds) as { n: number };
    return { inputTokens: tokens.i, outputTokens: tokens.o, approvalsDenied: approvals.n };
  }
}
