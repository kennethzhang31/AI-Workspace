import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrchestrationSnapshot } from '@ai-workspace/shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../src/index.js';

const CODEX = '00000000-0000-4000-8000-000000000001';
const CLAUDE = '00000000-0000-4000-8000-000000000002';
const caps: OrchestrationSnapshot = {
  workerConfigIds: [CODEX],
  defaultWorkerConfigId: CODEX,
  permission: 'ask',
  maxActiveWorkers: 1,
  maxTasks: 2,
  maxTurnsPerTask: 5,
};

describe('orchestration state', () => {
  let directory: string;
  let store: Store;
  let clock: Date;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-orch-db-'));
    clock = new Date('2026-10-26T10:00:00.000Z');
    store = new Store(join(directory, 'state.sqlite'), () => clock);
  });
  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function coordinator() {
    const project = await store.createProject({ name: 'Repo', path: directory });
    const session = store.createSession({ projectId: project.id, title: 'Coordinate' });
    store.agent.prepare(session.id, {
      role: 'coordinator',
      configId: CLAUDE,
      runtime: 'claude',
      orchestration: caps,
    });
    return { project, session };
  }
  const delegate = (coordinatorSessionId: string, title = 'Task') =>
    store.orchestration.createTask({
      coordinatorSessionId,
      configId: CODEX,
      runtime: 'codex',
      permission: 'ask',
      title,
      spec: 'Do it',
      criteria: ['Done'],
      caps,
    });

  it('applies 0010 to 0013 to a populated migration-9 database without changing its data', async () => {
    const project = await store.createProject({ name: 'Kept', path: directory });
    const session = store.createSession({ projectId: project.id, title: 'Kept session' });
    store.agent.beginTurn(session.id, { text: 'hello', runtime: 'codex', permission: 'auto' });
    store.agent.finishTurn(session.id, 'completed', null);
    const items = store.agent.items(session.id);
    store.sqlite.exec(
      `DROP TABLE live_tool_calls; DROP TABLE live_commands; DROP TABLE live_runs; DROP INDEX one_active_run_per_project; PRAGMA foreign_keys=OFF; CREATE TABLE runs_old (id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id), project_id TEXT NOT NULL REFERENCES projects(id), runtime TEXT NOT NULL CONSTRAINT run_runtime CHECK(runtime IN ('claude','codex')), status TEXT NOT NULL CONSTRAINT run_status CHECK(status IN ('created','running','cancelPending','cancelled','completed','failed','runtimeUnavailable')), incarnation_id TEXT, config_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL); INSERT INTO runs_old SELECT id,session_id,project_id,runtime,status,incarnation_id,config_version,created_at FROM runs; DROP TABLE runs; ALTER TABLE runs_old RENAME TO runs; PRAGMA foreign_keys=ON; CREATE UNIQUE INDEX one_active_run_per_project ON runs(project_id) WHERE status IN ('created','running','cancelPending'); ALTER TABLE agent_sessions DROP COLUMN host; ALTER TABLE agent_items DROP COLUMN approval_id;
       DROP TABLE eval_trials; DROP TABLE eval_runs; DROP TABLE eval_cases; DROP TABLE review_proposals; DROP TABLE review_passes; DROP TABLE agent_task_outcomes; DROP TABLE agent_session_outcomes; DROP TABLE agent_token_usage; DROP TABLE mail_uploads; DROP TABLE mail_messages; DROP TABLE mail_accounts; DROP TABLE agent_summaries; DROP TABLE project_memories; DROP TABLE agent_plans; DROP TABLE agent_team_members; DROP TABLE agent_teams; DROP TABLE agent_task_attempts; DROP TABLE agent_messages; DROP TABLE agent_tasks; DROP TABLE project_agent_settings;
       ALTER TABLE agent_sessions DROP COLUMN config_id; ALTER TABLE agent_sessions DROP COLUMN worktree_path;
       ALTER TABLE agent_sessions DROP COLUMN branch; ALTER TABLE agent_sessions DROP COLUMN base_revision;
       ALTER TABLE agent_sessions DROP COLUMN worktree_status; ALTER TABLE agent_sessions DROP COLUMN role;
       ALTER TABLE agent_sessions DROP COLUMN orchestration; DROP TABLE project_agent_members;
       ALTER TABLE agent_sessions DROP COLUMN agent_snapshot; ALTER TABLE agent_sessions DROP COLUMN instructions_snapshot;
       DROP TABLE agent_configs;
       ALTER TABLE sessions DROP COLUMN parent_session_id;
       ALTER TABLE chat_messages DROP COLUMN tools; ALTER TABLE chat_messages DROP COLUMN thinking;
       DELETE FROM __drizzle_migrations WHERE created_at>=1792843200009`,
    );
    store.close();
    store = new Store(join(directory, 'state.sqlite'), () => clock);
    expect(store.sqlite.pragma('foreign_key_check')).toEqual([]);
    expect(store.agent.items(session.id)).toEqual(items);
    expect(store.agent.session(session.id)).toMatchObject({
      role: 'single',
      configId: null,
      worktree: null,
      orchestration: null,
      runtime: 'codex',
      permission: 'auto',
    });
    expect(store.state().sessions).toEqual([{ ...session, parentSessionId: null }]);
    expect(store.orchestration.configs().map((config) => [config.id, config.runtime])).toEqual([
      [CLAUDE, 'claude'],
      [CODEX, 'codex'],
    ]);
    expect(store.orchestration.projectSettings(project.id)).toMatchObject({
      workers: [],
      permission: 'ask',
      maxActiveWorkers: 3,
      maxTasks: 8,
      maxTurnsPerTask: 20,
      updatedAt: null,
    });
  });

  it('creates nested worker sessions within the active and total caps', async () => {
    const { project, session } = await coordinator();
    const first = delegate(session.id, 'First');
    expect(first).toMatchObject({ status: 'queued', turns: 0, title: 'First' });
    expect(store.state().sessions.at(-1)).toMatchObject({
      id: first.workerSessionId,
      projectId: project.id,
      parentSessionId: session.id,
    });
    expect(store.agent.session(first.workerSessionId)).toMatchObject({
      role: 'worker',
      configId: CODEX,
      permission: 'ask',
    });
    expect(() => delegate(session.id)).toThrow('busy');
    store.orchestration.setStatus(first.id, 'failed', { outcome: 'failed' });
    delegate(session.id, 'Second');
    store.orchestration.setStatus(store.orchestration.tasks(session.id)[1]?.id ?? '', 'cancelled');
    expect(() => delegate(session.id)).toThrow('Task cap reached');
    const single = store.createSession({ projectId: project.id, title: 'Single' });
    expect(() => delegate(single.id)).toThrow('Coordinator session not found');
  });

  it('accepts one completion report per task and session, and never reopens a final task', async () => {
    const { session } = await coordinator();
    const task = delegate(session.id);
    store.orchestration.setStatus(task.id, 'running');
    const met = [{ met: true, evidence: 'tests pass' }];
    expect(() =>
      store.orchestration.report(task.id, session.id, {
        outcome: 'succeeded',
        summary: 'x',
        files: [],
        criteriaResults: met,
      }),
    ).toThrow('already been reported');
    const reported = store.orchestration.report(task.id, task.workerSessionId, {
      outcome: 'succeeded',
      summary: 'Done',
      files: ['a.ts'],
      criteriaResults: met,
    });
    // Success waits for the coordinator's review.
    expect(reported).toMatchObject({
      status: 'reported',
      outcome: 'succeeded',
      files: ['a.ts'],
      criteriaResults: met,
    });
    expect(() =>
      store.orchestration.report(task.id, task.workerSessionId, {
        outcome: 'failed',
        summary: 'y',
        files: [],
        criteriaResults: [],
      }),
    ).toThrow('already been reported');
    expect(store.orchestration.setStatus(task.id, 'running').status).toBe('reported');
    expect(store.orchestration.review(task.id, 'accept').status).toBe('completed');
    expect(() => store.orchestration.review(task.id, 'revise')).toThrow('not waiting for review');
    expect(store.orchestration.setStatus(task.id, 'running').status).toBe('completed');
  });

  it('reopens revised work for one more report, and fails it at the revision limit', async () => {
    const { session } = await coordinator();
    const task = delegate(session.id);
    const report = () =>
      store.orchestration.report(task.id, task.workerSessionId, {
        outcome: 'succeeded',
        summary: 'Done',
        files: [],
        criteriaResults: [{ met: true, evidence: 'ok' }],
      });
    report();
    expect(store.orchestration.review(task.id, 'revise')).toMatchObject({
      status: 'queued',
      revisions: 1,
      reportedAt: null,
    });
    report();
    expect(store.orchestration.review(task.id, 'revise').revisions).toBe(2);
    report();
    // The team's limit decides; the default is three.
    expect(store.orchestration.review(task.id, 'revise', 2)).toMatchObject({
      status: 'failed',
      outcome: 'failed',
      revisions: 2,
      summary: expect.stringContaining('Revision limit reached (2 revisions)'),
    });
  });

  it('retries a failed or interrupted task as a new attempt in a fresh session on the same worktree', async () => {
    const { session } = await coordinator();
    const task = delegate(session.id);
    const worktree = {
      path: join(directory, 'wt'),
      branch: 'ai/abc',
      baseRevision: 'f'.repeat(40),
    };
    store.agent.attachWorktree(task.workerSessionId, worktree);
    store.orchestration.setStatus(task.id, 'running');
    expect(() => store.orchestration.retry(task.id, caps)).toThrow('failed or interrupted');
    const question = store.orchestration.addMessage({
      taskId: task.id,
      direction: 'up',
      kind: 'question',
      origin: 'worker',
      body: 'Which?',
    });
    store.orchestration.addMessage({
      taskId: task.id,
      direction: 'down',
      kind: 'instruction',
      origin: 'coordinator',
      body: 'Also B',
    });
    store.orchestration.countTurn(task.id, 2);
    store.orchestration.report(task.id, task.workerSessionId, {
      outcome: 'failed',
      summary: 'Ran out of time',
      files: ['a.ts'],
      criteriaResults: [],
    });
    const { task: retried, previous, unreceived } = store.orchestration.retry(task.id, caps);
    expect(previous).toMatchObject({
      attempt: 1,
      workerSessionId: task.workerSessionId,
      status: 'completed',
      outcome: 'failed',
      summary: 'Ran out of time',
      files: ['a.ts'],
      turns: 2,
    });
    expect(unreceived.map((message) => message.body)).toEqual(['Also B']);
    expect(store.orchestration.undeliveredDown(task.id)).toEqual([]);
    expect(retried).toMatchObject({
      attempt: 2,
      status: 'queued',
      outcome: null,
      summary: null,
      files: [],
      turns: 0,
      revisions: 0,
      reportedAt: null,
      // The superseded question no longer waits for an answer.
      openQuestion: null,
      branch: 'ai/abc',
    });
    expect(retried.workerSessionId).not.toBe(task.workerSessionId);
    expect(store.orchestration.message(question.id).kind).toBe('question');
    expect(store.orchestration.attempts(task.id)).toEqual([previous]);
    // The worktree moves: the old session can no longer discard it, and can no longer report.
    expect(store.agent.session(retried.workerSessionId)).toMatchObject({
      role: 'worker',
      worktree: { ...worktree, status: 'active' },
    });
    expect(store.agent.session(task.workerSessionId).worktree?.status).toBe('discarded');
    expect(store.orchestration.taskForWorker(task.workerSessionId)).toBeNull();
    expect(
      store.state().sessions.find((item) => item.id === retried.workerSessionId)?.parentSessionId,
    ).toBe(session.id);
    expect(() =>
      store.orchestration.report(task.id, task.workerSessionId, {
        outcome: 'succeeded',
        summary: 'late',
        files: [],
        criteriaResults: [{ met: true, evidence: 'x' }],
      }),
    ).toThrow('already been reported');
    // Interrupted work can be retried too, up to the attempt limit.
    store.orchestration.setStatus(task.id, 'interrupted');
    expect(store.orchestration.retry(task.id, caps).task.attempt).toBe(3);
    store.orchestration.setStatus(task.id, 'interrupted');
    expect(() => store.orchestration.retry(task.id, caps)).toThrow('Attempt limit reached');
  });

  it('tracks questions until answered and delivers messages once', async () => {
    const { session } = await coordinator();
    const task = delegate(session.id);
    const question = store.orchestration.addMessage({
      taskId: task.id,
      direction: 'up',
      kind: 'question',
      origin: 'worker',
      body: 'Which?',
    });
    expect(store.orchestration.task(task.id).openQuestion).toMatchObject({ id: question.id });
    expect(store.orchestration.openQuestions([session.id]).map((m) => m.id)).toEqual([question.id]);
    expect(store.orchestration.undeliveredUp(session.id).map((m) => m.id)).toEqual([question.id]);
    store.orchestration.markDelivered([question.id]);
    expect(store.orchestration.undeliveredUp(session.id)).toEqual([]);
    store.orchestration.addMessage({
      taskId: task.id,
      direction: 'down',
      kind: 'answer',
      origin: 'coordinator',
      body: 'This one',
      inReplyTo: question.id,
    });
    expect(store.orchestration.task(task.id).openQuestion).toBeNull();
    expect(store.orchestration.undeliveredDown(task.id)).toHaveLength(1);
  });

  it('marks unfinished tasks interrupted on recovery and keeps final ones', async () => {
    const { session } = await coordinator();
    const running = delegate(session.id);
    store.orchestration.setStatus(running.id, 'awaiting');
    store.orchestration.recover();
    expect(store.orchestration.task(running.id)).toMatchObject({
      status: 'interrupted',
      lastMessage: { kind: 'status', body: expect.stringContaining('restarted') },
    });
    store.orchestration.setStatus(running.id, 'cancelled');
    store.orchestration.recover();
    expect(store.orchestration.task(running.id).status).toBe('cancelled');
  });

  it('indexes agent files and validates project teams', async () => {
    const { project } = await coordinator();
    const config = store.orchestration.indexAgent({
      id: 'opus',
      status: 'ok',
      name: 'Opus',
      description: 'Plans',
      role: 'explorer',
      useFor: 'Planning and research',
      runtime: 'claude',
      model: 'claude-opus-5-5',
      effort: '',
      prompt: 'Plan it.',
      sha256: 'a'.repeat(64),
      error: null,
    });
    expect(config).toMatchObject({
      id: 'opus',
      status: 'ok',
      prompt: 'Plan it.',
      role: 'explorer',
      useFor: 'Planning and research',
    });
    store.orchestration.indexAgent({
      ...config,
      id: 'broken',
      status: 'invalid',
      name: '',
      sha256: 'b'.repeat(64),
      error: 'Unknown field: x',
    });
    expect(store.orchestration.config('broken')).toMatchObject({
      name: 'broken',
      status: 'invalid',
    });
    const team = {
      workers: [
        { configId: CODEX, note: '' },
        { configId: CODEX, note: 'duplicate' },
        { configId: 'opus', note: 'Plan it' },
      ],
      defaultWorkerConfigId: CODEX,
      permission: 'auto' as const,
      maxActiveWorkers: 1,
      maxTasks: 4,
      maxTurnsPerTask: 10,
    };
    expect(() =>
      store.orchestration.saveProjectSettings(project.id, {
        ...team,
        defaultWorkerConfigId: CLAUDE,
      }),
    ).toThrow('default worker');
    expect(() =>
      store.orchestration.saveProjectSettings(project.id, { ...team, maxActiveWorkers: 7 }),
    ).toThrow();
    expect(() =>
      store.orchestration.saveProjectSettings(project.id, {
        ...team,
        workers: [{ configId: 'broken', note: '' }],
        defaultWorkerConfigId: null,
      }),
    ).toThrow('invalid');
    store.orchestration.saveProjectSettings(project.id, team);
    expect(store.orchestration.projectSettings(project.id)).toMatchObject({
      workers: [
        { configId: CODEX, note: '' },
        { configId: 'opus', note: 'Plan it' },
      ],
      permission: 'auto',
      maxTasks: 4,
    });
    expect(store.orchestration.teamsUsing('opus')).toEqual(['Repo']);
    expect(store.orchestration.listing().find((item) => item.id === 'opus')).toMatchObject({
      usedBy: 1,
    });
    // Forgetting a referenced agent keeps it as missing; an unreferenced one leaves the index.
    store.orchestration.forgetAgent('opus');
    expect(store.orchestration.config('opus').status).toBe('missing');
    store.orchestration.forgetAgent('broken');
    expect(() => store.orchestration.config('broken')).toThrow('not found');
  });

  it('shares a team between projects and copies its roster back when deleted', async () => {
    const one = await store.createProject({ name: 'One', path: directory });
    const two = await store.createProject({ name: 'Two', path: directory });
    const team = store.orchestration.saveTeam(null, {
      name: 'Reviewers',
      instructions: 'Plan first.',
      workers: [{ configId: CODEX, note: '' }],
      defaultWorkerConfigId: CODEX,
    });
    const caps = {
      permission: 'ask' as const,
      maxActiveWorkers: 2,
      maxTasks: 4,
      maxTurnsPerTask: 10,
    };
    // Linking keeps the team's roster even when the input carries another one.
    store.orchestration.saveProjectSettings(one.id, {
      ...caps,
      teamId: team.id,
      workers: [],
      defaultWorkerConfigId: null,
    });
    store.orchestration.saveProjectSettings(two.id, {
      ...caps,
      permission: 'auto',
      teamId: team.id,
      workers: [],
      defaultWorkerConfigId: null,
    });
    expect(store.orchestration.projectSettings(one.id)).toMatchObject({
      teamId: team.id,
      defaultWorkerConfigId: CODEX,
    });
    expect(store.orchestration.team(team.id).projectIds).toEqual([one.id, two.id]);
    expect(store.orchestration.listing().find((item) => item.id === CODEX)).toMatchObject({
      usedBy: 2,
    });
    // A roster edit from one linked project writes through to the other.
    store.orchestration.saveProjectSettings(one.id, {
      ...caps,
      teamId: team.id,
      workers: [{ configId: CODEX, note: 'Tests first' }],
      defaultWorkerConfigId: CODEX,
    });
    expect(store.orchestration.projectSettings(two.id)).toMatchObject({
      permission: 'auto',
      workers: [{ configId: CODEX, note: 'Tests first' }],
    });
    expect(() => store.orchestration.saveTeam(team.id, { ...team, name: ' ' })).toThrow();
    expect(store.orchestration.projectSettings(two.id).instructions).toBe('Plan first.');
    store.orchestration.deleteTeam(team.id);
    expect(store.orchestration.teams()).toEqual([]);
    expect(store.orchestration.projectSettings(two.id)).toMatchObject({
      teamId: null,
      instructions: 'Plan first.',
      workers: [{ configId: CODEX, note: 'Tests first' }],
      defaultWorkerConfigId: CODEX,
    });
  });

  it('applies 0020 and 0021, moving coordinator notes into team instructions', async () => {
    const project = await store.createProject({ name: 'Notes', path: directory });
    store.orchestration.saveProjectSettings(project.id, {
      workers: [{ configId: CODEX, note: 'Worker note' }],
      defaultWorkerConfigId: CODEX,
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 2,
      maxTurnsPerTask: 5,
    });
    store.sqlite.exec(
      `INSERT INTO project_agent_members (project_id, config_id, role, note, position)
         VALUES ('${project.id}', '${CLAUDE}', 'coordinator', 'Lead the work', 0);
       ALTER TABLE agent_teams DROP COLUMN instructions;
       ALTER TABLE project_agent_settings DROP COLUMN instructions;
       ALTER TABLE agent_tasks DROP COLUMN review_of;
       ALTER TABLE agent_tasks DROP COLUMN review_task_id;
       ALTER TABLE project_agent_settings DROP COLUMN max_revisions;
       ALTER TABLE project_agent_settings DROP COLUMN max_stalls;
       ALTER TABLE project_agent_settings DROP COLUMN setup_command;
       ALTER TABLE project_agent_settings DROP COLUMN review_schedule;
       ALTER TABLE project_agent_settings DROP COLUMN review_runtime;
       ALTER TABLE project_agent_settings DROP COLUMN review_model;
       ALTER TABLE project_agent_settings DROP COLUMN review_effort;
       DROP TABLE agent_plans;
       ALTER TABLE agent_tasks DROP COLUMN contract;
       ALTER TABLE agent_tasks DROP COLUMN blocked_by;
       ALTER TABLE agent_tasks DROP COLUMN check_result;
       ALTER TABLE agent_tasks DROP COLUMN base_revision;
       DROP TABLE eval_trials; DROP TABLE eval_runs; DROP TABLE eval_cases; DROP TABLE review_proposals; DROP TABLE review_passes; DROP TABLE agent_task_outcomes; DROP TABLE agent_session_outcomes; DROP TABLE agent_token_usage; DROP TABLE mail_uploads; DROP TABLE mail_messages; DROP TABLE mail_accounts; DROP TABLE agent_summaries;
       DROP TABLE project_memories;
       ALTER TABLE chat_messages DROP COLUMN tools; ALTER TABLE chat_messages DROP COLUMN thinking;
       DELETE FROM __drizzle_migrations WHERE created_at>=1792843200019`,
    );
    store.close();
    store = new Store(join(directory, 'state.sqlite'), () => clock);
    expect(store.orchestration.projectSettings(project.id)).toMatchObject({
      instructions: 'Lead the work',
      workers: [{ configId: CODEX, note: 'Worker note' }],
    });
  });

  it('applies 0012 to a populated migration-11 database, moving teams into members', async () => {
    const project = await store.createProject({ name: 'Kept', path: directory });
    const filename = join(directory, 'm11.sqlite');
    const legacy = new Database(filename);
    legacy.pragma('foreign_keys = ON');
    const folder = join(directory, 'migrations');
    await cp(fileURLToPath(new URL('../migrations', import.meta.url)), folder, { recursive: true });
    const later = [
      '0012_agent_library',
      '0013_live_runners',
      '0014_app_settings',
      '0015_task_criteria',
      '0016_task_review',
      '0017_task_attempts',
      '0018_agent_teams',
      '0019_agent_roles',
      '0020_team_instructions',
      '0021_builtin_coordinator',
      '0022_task_reviews',
      '0023_plan_ledger',
      '0024_task_contracts',
      '0025_memory',
      '0026_mail',
      '0027_chat_thinking',
      '0028_token_usage',
      '0029_single_sessions_bare',
      '0030_project_setup_command',
      '0031_outcomes',
      '0032_review_passes',
      '0033_evals',
      '0034_chat_tools',
      '0035_opencode_runtime',
      '0036_opencode_live_runs',
    ];
    for (const tag of later) await rm(join(folder, `${tag}.sql`));
    const journal = JSON.parse(await readFile(join(folder, 'meta', '_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter(
      (entry: { tag: string }) => !later.includes(entry.tag),
    );
    await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
    migrate(drizzle(legacy), { migrationsFolder: folder });
    const row = store.sqlite.prepare('SELECT * FROM projects WHERE id=?').get(project.id) as Record<
      string,
      unknown
    >;
    legacy
      .prepare(
        `INSERT INTO projects (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row)
          .map((key) => `@${key}`)
          .join(', ')})`,
      )
      .run(row);
    legacy.exec(
      `INSERT INTO agent_configs (id, name, runtime, model, effort, created_at, updated_at) VALUES ('custom', 'Custom', 'codex', 'm', 'low', 'x', 'x');
       INSERT INTO project_agent_settings (project_id, coordinator_config_id, worker_config_ids, default_worker_config_id, permission, max_active_workers, max_tasks, max_turns_per_task, updated_at)
         VALUES ('${project.id}', '${CLAUDE}', '["${CODEX}","custom"]', 'custom', 'auto', 1, 5, 7, 'x');
       INSERT INTO sessions (id, project_id, title, created_at) VALUES ('s1', '${project.id}', 'Old', 'x');
       INSERT INTO agent_sessions (session_id, config_id, runtime, permission, status, updated_at) VALUES ('s1', 'custom', 'codex', 'ask', 'idle', 'x');`,
    );
    legacy.close();
    const upgraded = new Store(filename);
    try {
      expect(upgraded.sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(upgraded.orchestration.pendingConfigs().map((config) => config.id)).toEqual([
        CODEX,
        CLAUDE,
        'custom',
      ]);
      expect(upgraded.orchestration.config('custom')).toMatchObject({
        name: 'Custom',
        model: 'm',
        effort: 'low',
        description: '',
        prompt: '',
        status: 'ok',
      });
      expect(upgraded.orchestration.projectSettings(project.id)).toMatchObject({
        workers: [
          { configId: CODEX, note: '' },
          { configId: 'custom', note: '' },
        ],
        defaultWorkerConfigId: 'custom',
        permission: 'auto',
        maxActiveWorkers: 1,
        maxTasks: 5,
        maxTurnsPerTask: 7,
      });
      // 0012 kept this single session's agent; 0029 then moves single sessions to bare runtimes.
      expect(upgraded.agent.session('s1')).toMatchObject({ configId: null, agent: null });
      // Two agents may now share a name while one of them is invalid.
      upgraded.sqlite.exec(
        "INSERT INTO agent_configs (id, name, runtime, status, created_at, updated_at) VALUES ('dup', 'Custom', 'codex', 'invalid', 'x', 'x')",
      );
    } finally {
      upgraded.close();
    }
  });
  it('applies 0016 to a populated migration-15 database, keeping tasks and their messages', async () => {
    const project = await store.createProject({ name: 'Kept', path: directory });
    const filename = join(directory, 'm15.sqlite');
    const legacy = new Database(filename);
    legacy.pragma('foreign_keys = ON');
    const folder = join(directory, 'migrations');
    await cp(fileURLToPath(new URL('../migrations', import.meta.url)), folder, { recursive: true });
    const later = [
      '0016_task_review',
      '0017_task_attempts',
      '0018_agent_teams',
      '0019_agent_roles',
      '0020_team_instructions',
      '0021_builtin_coordinator',
      '0022_task_reviews',
      '0023_plan_ledger',
      '0024_task_contracts',
      '0025_memory',
      '0026_mail',
      '0027_chat_thinking',
      '0028_token_usage',
      '0029_single_sessions_bare',
      '0030_project_setup_command',
      '0031_outcomes',
      '0032_review_passes',
      '0033_evals',
      '0034_chat_tools',
      '0035_opencode_runtime',
      '0036_opencode_live_runs',
    ];
    for (const tag of later) await rm(join(folder, `${tag}.sql`));
    const journal = JSON.parse(await readFile(join(folder, 'meta', '_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter(
      (entry: { tag: string }) => !later.includes(entry.tag),
    );
    await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
    migrate(drizzle(legacy), { migrationsFolder: folder });
    const row = store.sqlite.prepare('SELECT * FROM projects WHERE id=?').get(project.id) as Record<
      string,
      unknown
    >;
    legacy
      .prepare(
        `INSERT INTO projects (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row)
          .map((key) => `@${key}`)
          .join(', ')})`,
      )
      .run(row);
    legacy.exec(
      `INSERT INTO sessions (id, project_id, title, created_at) VALUES ('c1', '${project.id}', 'Coordinator', 'x');
       INSERT INTO sessions (id, project_id, title, created_at, parent_session_id) VALUES ('w1', '${project.id}', 'Worker', 'x', 'c1');
       INSERT INTO agent_tasks (id, coordinator_session_id, worker_session_id, config_id, title, spec, criteria, check_command, paths, status, outcome, summary, files, turns, created_at, updated_at, reported_at)
         VALUES ('t1', 'c1', 'w1', '${CODEX}', 'Old', 'Do it', '["Done"]', 'pnpm test', '["a.ts"]', 'completed', 'succeeded', 'Did it', '["a.ts"]', 2, 'x', 'x', 'x');
       INSERT INTO agent_messages (id, task_id, direction, kind, origin, body, created_at) VALUES ('m1', 't1', 'up', 'status', 'worker', 'Finished', 'x');`,
    );
    legacy.close();
    const upgraded = new Store(filename);
    try {
      expect(upgraded.sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(upgraded.orchestration.task('t1')).toMatchObject({
        status: 'completed',
        outcome: 'succeeded',
        criteria: ['Done'],
        check: 'pnpm test',
        paths: ['a.ts'],
        files: ['a.ts'],
        turns: 2,
        criteriaResults: [],
        revisions: 0,
      });
      expect(upgraded.orchestration.message('m1')).toMatchObject({
        taskId: 't1',
        body: 'Finished',
      });
      // The widened status check accepts the new state.
      upgraded.sqlite.exec("UPDATE agent_tasks SET status='reported' WHERE id='t1'");
    } finally {
      upgraded.close();
    }
  });

  it('applies 0033 to a populated migration-32 database, keeping tasks and proposals', async () => {
    const project = await store.createProject({ name: 'Kept', path: directory });
    const filename = join(directory, 'm32.sqlite');
    const legacy = new Database(filename);
    legacy.pragma('foreign_keys = ON');
    const folder = join(directory, 'migrations');
    await cp(fileURLToPath(new URL('../migrations', import.meta.url)), folder, { recursive: true });
    await rm(join(folder, '0033_evals.sql'));
    await rm(join(folder, '0034_chat_tools.sql'));
    await rm(join(folder, '0035_opencode_runtime.sql'));
    await rm(join(folder, '0036_opencode_live_runs.sql'));
    const journal = JSON.parse(await readFile(join(folder, 'meta', '_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter(
      (entry: { tag: string }) =>
        ![
          '0033_evals',
          '0034_chat_tools',
          '0035_opencode_runtime',
          '0036_opencode_live_runs',
        ].includes(entry.tag),
    );
    await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
    migrate(drizzle(legacy), { migrationsFolder: folder });
    const row = store.sqlite.prepare('SELECT * FROM projects WHERE id=?').get(project.id) as Record<
      string,
      unknown
    >;
    legacy
      .prepare(
        `INSERT INTO projects (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row)
          .map((key) => `@${key}`)
          .join(', ')})`,
      )
      .run(row);
    legacy.exec(
      `INSERT INTO sessions (id, project_id, title, created_at) VALUES ('c1', '${project.id}', 'Coordinator', 'x');
       INSERT INTO sessions (id, project_id, title, created_at, parent_session_id) VALUES ('w1', '${project.id}', 'Worker', 'x', 'c1');
       INSERT INTO agent_tasks (id, coordinator_session_id, worker_session_id, config_id, title, spec, status, outcome, created_at, updated_at)
         VALUES ('t1', 'c1', 'w1', '${CODEX}', 'Old', 'Do it', 'completed', 'succeeded', 'x', 'x');
       INSERT INTO review_passes (id, project_id, runtime, status, started_at) VALUES ('p1', '${project.id}', 'claude', 'done', 'x');
       INSERT INTO review_proposals (id, project_id, review_pass_id, kind, target_id, old_text, new_text, reason, created_at)
         VALUES ('r1', '${project.id}', 'p1', 'agent', 'codex', 'a', 'b', 'why', 'x');`,
    );
    legacy.close();
    const upgraded = new Store(filename);
    try {
      expect(upgraded.sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(upgraded.orchestration.task('t1')).toMatchObject({ status: 'completed' });
      expect(upgraded.orchestration.firstBase('t1')).toBeNull();
      expect(upgraded.orchestration.reviewProposal(project.id, 'r1')).toMatchObject({
        kind: 'agent',
        status: 'pending',
      });
      expect(
        upgraded.sqlite
          .prepare(
            'SELECT gate_baseline_run_id, gate_candidate_run_id, gate_verdict FROM review_proposals',
          )
          .get(),
      ).toEqual({ gate_baseline_run_id: null, gate_candidate_run_id: null, gate_verdict: null });
      expect(upgraded.evals.cases(project.id)).toEqual([]);
      expect(upgraded.evals.runs(project.id)).toEqual([]);
      expect(upgraded.state().sessions.map((item) => item.id)).toEqual(['c1', 'w1']);
    } finally {
      upgraded.close();
    }
  });

  describe('eval suite', () => {
    const newCase = (projectId: string, id = randomUUID()) =>
      store.evals.createCase({
        projectId,
        id,
        kind: 'capability',
        title: 'Add DONE.md',
        sourceTaskId: 't',
        sourceSessionId: 's',
        sourceOutcome: 'revision_limit',
        baseRevision: 'a'.repeat(40),
        baseRef: `refs/ai-workspace/evals/${id}`,
        baseSubdir: '',
        baseSource: 'first_attempt',
        prompt: 'Create DONE.md',
        criteria: ['DONE.md exists'],
        checkCommand: 'test -f DONE.md',
        paths: ['DONE.md'],
        setupCommand: '',
        agent: {
          configId: CODEX,
          name: 'Codex',
          role: 'implementer',
          runtime: 'codex',
          model: '',
          effort: '',
          sha256: null,
        },
      });

    it('keeps a case through edits, clears Validate when what is checked changes, and limits active cases', async () => {
      const { project } = await coordinator();
      const made = newCase(project.id);
      expect(made).toMatchObject({
        level: 'task',
        status: 'draft',
        criteria: ['DONE.md exists'],
        paths: ['DONE.md'],
        validation: null,
        agent: { configId: CODEX, role: 'implementer' },
      });
      const validation = {
        at: clock.toISOString(),
        baseFailed: true,
        baseOutput: 'no',
        referencePassed: null,
        referenceOutput: '',
        setupFailed: false,
        problems: [],
        ok: true,
      };
      expect(store.evals.recordValidation(project.id, made.id, validation).validation).toEqual(
        validation,
      );
      // A title or kind change keeps the validation; the check changing clears it.
      expect(
        store.evals.updateCase(project.id, made.id, { title: 'Renamed', kind: 'regression' }),
      ).toMatchObject({ title: 'Renamed', kind: 'regression', validation });
      expect(
        store.evals.updateCase(project.id, made.id, { checkCommand: 'test -s DONE.md' }),
      ).toMatchObject({ checkCommand: 'test -s DONE.md', validation: null, validatedAt: null });
      // Another project cannot read or change it.
      const other = await store.createProject({ name: 'Other', path: directory });
      expect(() => store.evals.case(other.id, made.id)).toThrow('not found');
      expect(store.evals.cases(other.id)).toEqual([]);
      // The task it came from is found while the case is not retired.
      expect(store.evals.caseForTask(project.id, 't')?.id).toBe(made.id);
      expect(store.evals.setCaseStatus(project.id, made.id, 'retired').status).toBe('retired');
      expect(store.evals.caseForTask(project.id, 't')).toBeNull();
      // Only task cases activate for now, and 50 is the limit.
      store.sqlite.prepare("UPDATE eval_cases SET level='session' WHERE id=?").run(made.id);
      expect(() => store.evals.setCaseStatus(project.id, made.id, 'active')).toThrow('task cases');
      for (let i = 0; i < 50; i++)
        store.evals.setCaseStatus(project.id, newCase(project.id).id, 'active');
      expect(() => store.evals.setCaseStatus(project.id, newCase(project.id).id, 'active')).toThrow(
        '50 active',
      );
    });

    it('stores runs and trials, keeps one trial per run, case and n, and sums usage', async () => {
      const { project, session } = await coordinator();
      const made = newCase(project.id);
      const run = store.evals.createRun({
        projectId: project.id,
        role: 'candidate',
        proposalId: 'p',
        subject: { kind: 'agent', targetId: CODEX, textSha256: 'b'.repeat(64), newText: 'new' },
        caseIds: [made.id],
        k: 2,
        budget: { maxCases: 20, maxTrials: 60, maxTokens: null, parallel: 1 },
        estimate: { tokens: 5 },
      });
      expect(run).toMatchObject({
        status: 'queued',
        role: 'candidate',
        k: 2,
        caseIds: [made.id],
        coordinatorSessionId: null,
        subject: { kind: 'agent', newText: 'new' },
        budget: { maxTokens: null },
      });
      store.evals.setRunStatus(run.id, 'running');
      expect(store.evals.run(run.id).startedAt).toBe(clock.toISOString());
      const trial = store.evals.createTrial(run.id, made.id, 1);
      expect(store.evals.createTrial(run.id, made.id, 1).id).toBe(trial.id);
      expect(store.evals.createTrial(run.id, made.id, 2).id).not.toBe(trial.id);
      const worker = delegate(session.id, 'Eval task');
      store.evals.startTrial(trial.id, worker.workerSessionId);
      store.sqlite.exec(
        `INSERT INTO agent_items (id, session_id, turn_id, sequence, kind, status, text, created_at, updated_at) VALUES
           ('i1', '${worker.workerSessionId}', 't', 1, 'approval', 'denied', 'a', 'x', 'x'),
           ('i2', '${worker.workerSessionId}', 't', 2, 'approval', 'approved', 'b', 'x', 'x');
         INSERT INTO agent_token_usage (id, session_id, turn_id, runtime, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at)
           VALUES ('u1', '${worker.workerSessionId}', 't1', 'codex', 100, 10, 0, 0, 'x');`,
      );
      expect(store.evals.sessionUsage([worker.workerSessionId])).toEqual({
        inputTokens: 100,
        outputTokens: 10,
        approvalsDenied: 1,
      });
      expect(store.evals.sessionUsage([])).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        approvalsDenied: 0,
      });
      const finished = store.evals.finishTrial(trial.id, {
        status: 'done',
        checkPassed: true,
        scopeOk: true,
        reviewer: 'passed',
        criteriaMet: 1,
        criteriaTotal: 1,
        passed: true,
        diff: '+x',
        inputTokens: 100,
        outputTokens: 10,
        wallMs: 5,
      });
      expect(finished).toMatchObject({
        status: 'done',
        checkPassed: true,
        scopeOk: true,
        passed: true,
        reviewer: 'passed',
        sessionId: worker.workerSessionId,
        taint: null,
        error: null,
      });
      // A trial with no check keeps null, not false.
      expect(
        store.evals.finishTrial(store.evals.createTrial(run.id, made.id, 3).id, {
          status: 'error',
          error: 'boom',
        }),
      ).toMatchObject({ checkPassed: null, passed: null, error: 'boom' });
      expect(store.evals.trials(run.id).map((item) => item.n)).toEqual([1, 2, 3]);
      store.evals.setRunStatus(run.id, 'over_budget');
      expect(store.evals.run(run.id)).toMatchObject({
        status: 'over_budget',
        endedAt: clock.toISOString(),
      });
    });

    it('hides a run and its tasks from lists, and writes no outcome rows for them', async () => {
      const { project, session } = await coordinator();
      const visible = delegate(session.id, 'Real');
      const run = store.evals.createRun({
        projectId: project.id,
        role: 'manual',
        caseIds: [],
        k: 1,
        budget: { maxCases: 1, maxTrials: 1, maxTokens: null, parallel: 1 },
      });
      const hidden = store.createSession({ projectId: project.id, title: 'Eval run' });
      store.agent.prepare(hidden.id, {
        role: 'coordinator',
        configId: null,
        runtime: 'claude',
        orchestration: caps,
      });
      store.evals.setRunCoordinator(run.id, hidden.id);
      const trialTask = store.orchestration.createTask({
        coordinatorSessionId: hidden.id,
        configId: CODEX,
        runtime: 'codex',
        permission: 'ask',
        title: 'Trial',
        spec: 'Do it',
        criteria: ['Done'],
        caps,
      });
      store.orchestration.setStatus(visible.id, 'running');
      store.orchestration.report(visible.id, visible.workerSessionId, {
        outcome: 'succeeded',
        summary: 'ok',
        files: [],
        criteriaResults: [{ met: true, evidence: 'ok' }],
      });
      store.orchestration.review(visible.id, 'accept');
      store.orchestration.setStatus(trialTask.id, 'running');
      store.orchestration.report(trialTask.id, trialTask.workerSessionId, {
        outcome: 'succeeded',
        summary: 'ok',
        files: [],
        criteriaResults: [{ met: true, evidence: 'ok' }],
      });
      store.orchestration.review(trialTask.id, 'accept');
      // Only the person's task wrote an outcome row, and only its session a session row.
      expect(store.orchestration.taskOutcomes(project.id).map((row) => row.taskId)).toEqual([
        visible.id,
      ]);
      expect(
        store.orchestration.sessionOutcomes(project.id).map((row) => row.coordinatorSessionId),
      ).toEqual([session.id]);
      expect(store.evals.isEvalSession(hidden.id)).toBe(true);
      expect(store.evals.isEvalSession(trialTask.workerSessionId)).toBe(true);
      expect(store.evals.isEvalSession(session.id)).toBe(false);
      expect(store.evals.isEvalSession(visible.workerSessionId)).toBe(false);
      expect(store.state().sessions.map((item) => item.id)).not.toContain(hidden.id);
      expect(store.state().sessions.map((item) => item.id)).not.toContain(
        trialTask.workerSessionId,
      );
      expect(store.sessionsOf(project.id).map((item) => item.id)).toEqual([
        session.id,
        visible.workerSessionId,
      ]);
      expect((store.state().tasks ?? []).map((task) => task.id)).toEqual([visible.id]);
      expect(store.orchestration.taskIdsOfProject(project.id)).toEqual([visible.id]);
      // Deleting the run's coordinator removes its sessions and unlinks the run and trial rows.
      store.deleteSession(hidden.id, () => false);
      expect(store.evals.run(run.id).coordinatorSessionId).toBeNull();
    });

    it('records a task base once, when the worker gets its worktree, and keeps it through a rebase', async () => {
      const { session } = await coordinator();
      const task = delegate(session.id);
      expect(store.orchestration.firstBase(task.id)).toBeNull();
      store.agent.attachWorktree(task.workerSessionId, {
        path: directory,
        branch: 'ai/x',
        baseRevision: 'a'.repeat(40),
      });
      expect(store.orchestration.firstBase(task.id)).toBe('a'.repeat(40));
      store.agent.rebaseWorktree(task.workerSessionId, 'b'.repeat(40));
      expect(store.orchestration.firstBase(task.id)).toBe('a'.repeat(40));
      expect(store.orchestration.task(task.id).baseRevision).toBe('b'.repeat(40));
    });
  });

  describe('outcome log', () => {
    const report = (
      taskId: string,
      workerSessionId: string,
      outcome: 'succeeded' | 'failed' = 'succeeded',
    ) =>
      store.orchestration.report(taskId, workerSessionId, {
        outcome,
        summary: 'Done',
        files: [],
        criteriaResults: [{ met: true, evidence: 'ok' }],
      });

    it('writes one row per final task, with check, approvals and tokens, and counts them per session', async () => {
      const { project, session } = await coordinator();
      const accepted = delegate(session.id, 'Accepted');
      store.sqlite.exec(
        `INSERT INTO agent_items (id, session_id, turn_id, sequence, kind, status, text, created_at, updated_at) VALUES
           ('i1', '${accepted.workerSessionId}', 't', 1, 'approval', 'approved', 'a', 'x', 'x'),
           ('i2', '${accepted.workerSessionId}', 't', 2, 'approval', 'denied', 'b', 'x', 'x'),
           ('i3', '${accepted.workerSessionId}', 't', 3, 'command', 'complete', 'c', 'x', 'x');
         INSERT INTO agent_token_usage (id, session_id, turn_id, runtime, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at) VALUES
           ('u1', '${accepted.workerSessionId}', 't1', 'codex', 100, 10, 0, 0, 'x'),
           ('u2', '${accepted.workerSessionId}', 't2', 'codex', 50, 5, 0, 0, 'x');`,
      );
      store.orchestration.setStatus(accepted.id, 'running');
      report(accepted.id, accepted.workerSessionId);
      // Nothing is written while the task waits for review.
      expect(store.orchestration.taskOutcomes(project.id)).toEqual([]);
      clock = new Date('2026-10-26T10:05:00.000Z');
      store.orchestration.setCheckResult(accepted.id, 'passed');
      store.orchestration.review(accepted.id, 'accept');
      const [row] = store.orchestration.taskOutcomes(project.id);
      expect(row).toMatchObject({
        taskId: accepted.id,
        coordinatorSessionId: session.id,
        projectId: project.id,
        agentId: CODEX,
        role: 'implementer',
        runtime: 'codex',
        status: 'completed',
        outcome: 'accepted',
        escalated: false,
        check: 'passed',
        approvalsAsked: 2,
        approvalsDenied: 1,
        inputTokens: 150,
        outputTokens: 15,
        wallMs: 300_000,
        reviewPassed: null,
      });
      const escalated = delegate(session.id, 'Escalated');
      for (let round = 0; round < 2; round++) {
        report(escalated.id, escalated.workerSessionId);
        store.orchestration.review(escalated.id, 'revise', 1);
      }
      expect(store.orchestration.task(escalated.id).status).toBe('failed');
      expect(store.orchestration.taskOutcomes(project.id)[0]).toMatchObject({
        taskId: escalated.id,
        status: 'failed',
        outcome: 'revision_limit',
        escalated: true,
        revisions: 1,
        check: 'none',
      });
      expect(store.orchestration.sessionOutcomes(project.id)).toEqual([
        expect.objectContaining({
          coordinatorSessionId: session.id,
          tasksTotal: 2,
          tasksAccepted: 1,
          tasksEscalated: 1,
          tasksCancelled: 0,
          finalReview: null,
          stalled: false,
          merged: false,
        }),
      ]);
      expect(store.orchestration.agentOutcomes(project.id)).toEqual([
        {
          agentId: CODEX,
          name: expect.any(String),
          tasks: 2,
          accepted: 1,
          escalated: 1,
          cancelled: 0,
          acceptanceRate: 0.5,
        },
      ]);
    });

    it('rewrites the row when a task finishes again, and reads rows since a time', async () => {
      const { project, session } = await coordinator();
      const task = delegate(session.id);
      store.orchestration.setStatus(task.id, 'failed', { outcome: 'failed' });
      expect(store.orchestration.taskOutcomes(project.id)[0]).toMatchObject({
        outcome: 'error',
        status: 'failed',
      });
      clock = new Date('2026-10-26T11:00:00.000Z');
      // A retry opens a new attempt; finishing it replaces the row.
      store.orchestration.retry(task.id, caps);
      expect(store.orchestration.taskOutcomes(project.id)).toHaveLength(1);
      const retried = store.orchestration.task(task.id);
      report(task.id, retried.workerSessionId);
      store.orchestration.review(task.id, 'accept');
      const rows = store.orchestration.taskOutcomes(project.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: 'accepted', createdAt: '2026-10-26T11:00:00.000Z' });
      expect(
        store.orchestration.taskOutcomes(project.id, 50, '2026-10-26T10:30:00.000Z'),
      ).toHaveLength(1);
      expect(
        store.orchestration.taskOutcomes(project.id, 50, '2026-10-26T11:00:00.000Z'),
      ).toHaveLength(0);
      expect(store.orchestration.sessionOutcomes(project.id)[0]).toMatchObject({
        tasksTotal: 1,
        tasksAccepted: 1,
        tasksCancelled: 0,
      });
    });

    it('records a cancelled task as its own outcome', async () => {
      const { project, session } = await coordinator();
      const task = delegate(session.id);
      store.orchestration.setStatus(task.id, 'cancelled');
      expect(store.orchestration.taskOutcomes(project.id)[0]).toMatchObject({
        outcome: 'cancelled',
        status: 'cancelled',
      });
      expect(store.orchestration.sessionOutcomes(project.id)[0]).toMatchObject({
        tasksCancelled: 1,
      });
    });

    it('a quiet head record does not make the session look new to the schedule', async () => {
      const { project, session } = await coordinator();
      const task = delegate(session.id);
      report(task.id, task.workerSessionId);
      store.orchestration.review(task.id, 'accept');
      const before = store.orchestration.sessionOutcomes(project.id)[0];
      store.orchestration.recordIntegrationHead(session.id, 'abc123', true);
      const after = store.orchestration.sessionOutcomes(project.id)[0];
      expect(after).toMatchObject({ integrationHead: 'abc123', updatedAt: before?.updatedAt });
      expect(store.orchestration.hasOutcomesSince(project.id, before?.updatedAt ?? null)).toBe(
        false,
      );
    });

    it('records reviews as the session verdict, not as task rows, and the stall and merge flags', async () => {
      const { project, session } = await coordinator();
      const task = delegate(session.id);
      report(task.id, task.workerSessionId);
      store.orchestration.review(task.id, 'accept');
      const review = store.orchestration.createTask({
        coordinatorSessionId: session.id,
        configId: CODEX,
        runtime: 'codex',
        permission: 'ask',
        title: 'Final review',
        spec: 'Review',
        criteria: ['Fits together'],
        caps: { ...caps, maxTasks: 5 },
        reviewOf: session.id,
      });
      store.orchestration.report(review.id, review.workerSessionId, {
        outcome: 'failed',
        summary: 'Broken',
        files: [],
        criteriaResults: [{ met: false, evidence: 'no' }],
      });
      expect(store.orchestration.taskOutcomes(project.id)).toHaveLength(1);
      store.orchestration.recordIntegrationHead(session.id, 'abc123');
      expect(store.orchestration.unmergedSessions(project.id, 20, '9999')).toEqual([
        { coordinatorSessionId: session.id, integrationHead: 'abc123' },
      ]);
      // A session checked since the cutoff waits, and the list is capped.
      store.orchestration.recordMergeCheck(session.id, false);
      expect(store.orchestration.unmergedSessions(project.id, 20, '0000')).toEqual([]);
      expect(store.orchestration.unmergedSessions(project.id, 0, '9999')).toEqual([]);
      store.orchestration.recordMergeCheck(session.id, true);
      store.orchestration.recordIntegrationHead(session.id, 'abc123');
      expect(store.orchestration.sessionOutcomes(project.id)[0]).toMatchObject({
        finalReview: 'failed',
        integrationHead: 'abc123',
        merged: true,
        stalled: false,
      });
      // More work on the branch means it is not merged any more.
      store.orchestration.recordIntegrationHead(session.id, 'def456');
      expect(store.orchestration.sessionOutcomes(project.id)[0]).toMatchObject({ merged: false });
      store.orchestration.savePlan(session.id, {
        tier: 'standard',
        facts: 'f',
        steps: [{ text: 'one' }],
      });
      store.orchestration.recordProgress(
        session.id,
        { done: false, looping: true, progressing: false, next: 'n' },
        1,
      );
      expect(store.orchestration.sessionOutcomes(project.id)[0]).toMatchObject({ stalled: true });
    });

    it('removes a deleted session tree rows', async () => {
      const { project, session } = await coordinator();
      const task = delegate(session.id);
      store.orchestration.setStatus(task.id, 'cancelled');
      expect(store.orchestration.sessionOutcomes(project.id)).toHaveLength(1);
      store.deleteSession(session.id, () => false);
      expect(store.orchestration.taskOutcomes(project.id)).toEqual([]);
      expect(store.orchestration.sessionOutcomes(project.id)).toEqual([]);
    });
  });

  describe('rejected memory', () => {
    it('keeps a rejected proposal out of every reader, including the pending cap', async () => {
      const { project, session } = await coordinator();
      const note = store.orchestration.proposeMemory(project.id, session.id, 'Use pnpm');
      expect(store.orchestration.rejectMemory(project.id, note.id)).toBe(true);
      expect(store.orchestration.memories(project.id)).toEqual([]);
      expect(store.orchestration.memories()).toEqual([]);
      expect(store.orchestration.rejectedMemories(project.id)).toEqual([
        expect.objectContaining({ id: note.id, status: 'rejected', body: 'Use pnpm' }),
      ]);
      expect(() => store.orchestration.memory(note.id)).toThrow('not found');
      expect(() => store.orchestration.saveMemory(project.id, note.id, 'Revived')).toThrow(
        'not found',
      );
      // Only a pending proposal can be rejected.
      expect(store.orchestration.rejectMemory(project.id, note.id)).toBe(false);
      const approved = store.orchestration.saveMemory(project.id, null, 'Approved');
      expect(store.orchestration.rejectMemory(project.id, approved.id)).toBe(false);
      expect(() => store.orchestration.rejectMemory('other', approved.id)).toThrow('not found');
      // Ten rejections do not fill the cap of ten waiting proposals.
      for (let index = 0; index < 12; index++) {
        const proposed = store.orchestration.proposeMemory(project.id, session.id, `Note ${index}`);
        store.orchestration.rejectMemory(project.id, proposed.id);
      }
      expect(store.orchestration.proposeMemory(project.id, session.id, 'Still room').status).toBe(
        'pending',
      );
      expect(store.orchestration.rejectedMemories(project.id)).toHaveLength(13);
    });
  });

  it('applies 0031 to a populated migration-30 database, keeping memory and tasks', async () => {
    const project = await store.createProject({ name: 'Kept', path: directory });
    const filename = join(directory, 'm30.sqlite');
    const legacy = new Database(filename);
    legacy.pragma('foreign_keys = ON');
    const folder = join(directory, 'migrations');
    await cp(fileURLToPath(new URL('../migrations', import.meta.url)), folder, { recursive: true });
    await rm(join(folder, '0031_outcomes.sql'));
    await rm(join(folder, '0032_review_passes.sql'));
    await rm(join(folder, '0033_evals.sql'));
    await rm(join(folder, '0034_chat_tools.sql'));
    await rm(join(folder, '0035_opencode_runtime.sql'));
    await rm(join(folder, '0036_opencode_live_runs.sql'));
    const journal = JSON.parse(await readFile(join(folder, 'meta', '_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter(
      (entry: { tag: string }) =>
        ![
          '0031_outcomes',
          '0032_review_passes',
          '0033_evals',
          '0034_chat_tools',
          '0035_opencode_runtime',
          '0036_opencode_live_runs',
        ].includes(entry.tag),
    );
    await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
    migrate(drizzle(legacy), { migrationsFolder: folder });
    const row = store.sqlite.prepare('SELECT * FROM projects WHERE id=?').get(project.id) as Record<
      string,
      unknown
    >;
    legacy
      .prepare(
        `INSERT INTO projects (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row)
          .map((key) => `@${key}`)
          .join(', ')})`,
      )
      .run(row);
    legacy.exec(
      `INSERT INTO project_memories (id, project_id, body, status, session_id, created_at, updated_at) VALUES
         ('m1', '${project.id}', 'Approved note', 'approved', NULL, '2026-10-01', '2026-10-02'),
         ('m2', '${project.id}', 'Waiting', 'pending', NULL, '2026-10-03', '2026-10-03');
       INSERT INTO sessions (id, project_id, title, created_at) VALUES ('c1', '${project.id}', 'Coordinator', 'x');
       INSERT INTO sessions (id, project_id, title, created_at, parent_session_id) VALUES ('w1', '${project.id}', 'Worker', 'x', 'c1');
       INSERT INTO agent_tasks (id, coordinator_session_id, worker_session_id, config_id, title, spec, status, outcome, created_at, updated_at)
         VALUES ('t1', 'c1', 'w1', '${CODEX}', 'Old', 'Do it', 'completed', 'succeeded', 'x', 'x');`,
    );
    legacy.close();
    const upgraded = new Store(filename);
    try {
      expect(upgraded.sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(
        upgraded.orchestration
          .memories(project.id)
          .map((note) => [note.id, note.status, note.body]),
      ).toEqual([
        ['m1', 'approved', 'Approved note'],
        ['m2', 'pending', 'Waiting'],
      ]);
      expect(upgraded.orchestration.rejectMemory(project.id, 'm2')).toBe(true);
      expect(upgraded.orchestration.task('t1')).toMatchObject({ status: 'completed' });
      expect(upgraded.orchestration.taskOutcomes(project.id)).toEqual([]);
      expect(
        upgraded.sqlite.prepare('SELECT check_result FROM agent_tasks WHERE id=?').get('t1'),
      ).toEqual({
        check_result: null,
      });
    } finally {
      upgraded.close();
    }
  });

  it('applies 0032 to a populated migration-31 database, keeping notes and settings', async () => {
    const project = await store.createProject({ name: 'Kept', path: directory });
    const filename = join(directory, 'm31.sqlite');
    const legacy = new Database(filename);
    legacy.pragma('foreign_keys = ON');
    const folder = join(directory, 'migrations');
    await cp(fileURLToPath(new URL('../migrations', import.meta.url)), folder, { recursive: true });
    await rm(join(folder, '0032_review_passes.sql'));
    await rm(join(folder, '0033_evals.sql'));
    await rm(join(folder, '0034_chat_tools.sql'));
    await rm(join(folder, '0035_opencode_runtime.sql'));
    await rm(join(folder, '0036_opencode_live_runs.sql'));
    const journal = JSON.parse(await readFile(join(folder, 'meta', '_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter(
      (entry: { tag: string }) =>
        ![
          '0032_review_passes',
          '0033_evals',
          '0034_chat_tools',
          '0035_opencode_runtime',
          '0036_opencode_live_runs',
        ].includes(entry.tag),
    );
    await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
    migrate(drizzle(legacy), { migrationsFolder: folder });
    const row = store.sqlite.prepare('SELECT * FROM projects WHERE id=?').get(project.id) as Record<
      string,
      unknown
    >;
    legacy
      .prepare(
        `INSERT INTO projects (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row)
          .map((key) => `@${key}`)
          .join(', ')})`,
      )
      .run(row);
    legacy.exec(
      `INSERT INTO project_memories (id, project_id, body, status, session_id, created_at, updated_at) VALUES
         ('m1', '${project.id}', 'Approved note', 'approved', NULL, '2026-10-01', '2026-10-02');
       INSERT INTO project_agent_settings (project_id, default_worker_config_id, permission, max_active_workers, max_tasks, max_turns_per_task, updated_at)
         VALUES ('${project.id}', '${CODEX}', 'ask', 2, 4, 6, 'x');`,
    );
    legacy.close();
    const upgraded = new Store(filename);
    try {
      expect(upgraded.sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(upgraded.orchestration.memories(project.id)).toEqual([
        expect.objectContaining({
          id: 'm1',
          body: 'Approved note',
          reviewPassId: null,
          evidence: [],
        }),
      ]);
      // Existing settings read as no schedule, and a pass can start.
      expect(upgraded.orchestration.projectSettings(project.id)).toMatchObject({
        maxTasks: 4,
        reviewSchedule: 'off',
        reviewRuntime: null,
        reviewModel: '',
      });
      expect(upgraded.orchestration.reviewPasses(project.id)).toEqual([]);
      expect(
        upgraded.orchestration.startReviewPass({
          projectId: project.id,
          sessionId: null,
          runtime: 'claude',
          model: '',
          effort: '',
          origin: 'manual',
        }),
      ).toMatchObject({ status: 'running', since: null });
    } finally {
      upgraded.close();
    }
  });

  describe('review passes', () => {
    const start = (projectId: string, sessionId: string | null = null) =>
      store.orchestration.startReviewPass({
        projectId,
        sessionId,
        runtime: 'claude',
        model: 'm',
        effort: 'high',
        origin: 'manual',
      });
    const propose = (
      projectId: string,
      passId: string,
      kind: 'memory_revise' | 'memory_retire' | 'playbook' | 'agent',
      targetId: string,
      oldText: string,
      newText: string | null,
    ) =>
      store.orchestration.addReviewProposal({
        projectId,
        passId,
        kind,
        targetId,
        oldText,
        newText,
        reason: 'Because',
        evidence: ['s1'],
      });

    it('keeps one running pass per project and starts the next from the last finished one', async () => {
      const { project } = await coordinator();
      const first = start(project.id);
      expect(() => start(project.id)).toThrow('already running');
      expect(store.orchestration.finishReviewPass(first.id, 'done', { summary: 'Fine' })).toBe(
        true,
      );
      // The first ending wins.
      expect(store.orchestration.finishReviewPass(first.id, 'failed', { error: 'x' })).toBe(false);
      clock = new Date('2026-10-27T10:00:00.000Z');
      const failed = start(project.id);
      expect(failed.since).toBe(first.startedAt);
      store.orchestration.finishReviewPass(failed.id, 'failed', { error: 'Boom' });
      // A failed pass does not move the start of the next input.
      clock = new Date('2026-10-28T10:00:00.000Z');
      expect(start(project.id).since).toBe(first.startedAt);
      expect(store.orchestration.reviewPasses(project.id).map((pass) => pass.status)).toEqual([
        'running',
        'failed',
        'done',
      ]);
    });

    it('finds new outcome rows after the last finished pass', async () => {
      const { project, session } = await coordinator();
      expect(store.orchestration.hasOutcomesSince(project.id, null)).toBe(false);
      const task = delegate(session.id);
      store.orchestration.setStatus(task.id, 'running');
      store.orchestration.report(task.id, task.workerSessionId, {
        outcome: 'succeeded',
        summary: 'Done',
        files: [],
        criteriaResults: [{ met: true, evidence: 'ok' }],
      });
      store.orchestration.review(task.id, 'accept');
      expect(store.orchestration.hasOutcomesSince(project.id, null)).toBe(true);
      clock = new Date('2026-10-26T12:00:00.000Z');
      const pass = start(project.id);
      store.orchestration.finishReviewPass(pass.id, 'done');
      expect(
        store.orchestration.hasOutcomesSince(
          project.id,
          store.orchestration.lastDoneReviewStart(project.id),
        ),
      ).toBe(false);
    });

    it('tags review additions, and refuses ones that would overflow unless retirements free room', async () => {
      const { project, session } = await coordinator();
      const pass = start(project.id, session.id);
      const big = 'a'.repeat(500);
      const approved = Array.from({ length: 7 }, (_, index) =>
        store.orchestration.saveMemory(project.id, null, `${index}${big}`.slice(0, 500)),
      );
      // 3,500 approved: room for one more 500-character note, not two.
      const note = store.orchestration.proposeMemory(project.id, session.id, big, {
        passId: pass.id,
        evidence: ['s1'],
      });
      expect(note).toMatchObject({ status: 'pending', reviewPassId: pass.id, evidence: ['s1'] });
      expect(() =>
        store.orchestration.proposeMemory(project.id, session.id, big, {
          passId: pass.id,
          evidence: ['s1'],
        }),
      ).toThrow('memory_retire');
      // A retirement frees its note's whole size; a revision frees the difference.
      const [first, second] = approved;
      propose(project.id, pass.id, 'memory_retire', first?.id ?? '', first?.body ?? '', null);
      expect(
        store.orchestration.proposeMemory(project.id, session.id, big, {
          passId: pass.id,
          evidence: ['s1'],
        }).status,
      ).toBe('pending');
      propose(project.id, pass.id, 'memory_revise', second?.id ?? '', second?.body ?? '', 'short');
      expect(() =>
        store.orchestration.proposeMemory(project.id, session.id, 'b'.repeat(500), {
          passId: pass.id,
          evidence: ['s1'],
        }),
      ).toThrow('memory_retire');
    });

    it('accepts a revision into the note, and marks it stale when the note changed or is gone', async () => {
      const { project } = await coordinator();
      const pass = start(project.id);
      const keep = store.orchestration.saveMemory(project.id, null, 'Tests are in test/');
      const edited = store.orchestration.saveMemory(project.id, null, 'Use npm');
      const gone = store.orchestration.saveMemory(project.id, null, 'Old fact');
      const revise = propose(
        project.id,
        pass.id,
        'memory_revise',
        keep.id,
        keep.body,
        'Tests are in packages/*/test',
      );
      const stale = propose(
        project.id,
        pass.id,
        'memory_revise',
        edited.id,
        edited.body,
        'Use pnpm',
      );
      const retire = propose(project.id, pass.id, 'memory_retire', gone.id, gone.body, null);
      const retireEdited = propose(project.id, pass.id, 'memory_retire', 'nope', 'x', null);
      const retireChanged = store.orchestration.saveMemory(project.id, null, 'Retire me');
      const retireOld = propose(
        project.id,
        pass.id,
        'memory_retire',
        retireChanged.id,
        retireChanged.body,
        null,
      );
      store.orchestration.saveMemory(project.id, retireChanged.id, 'Retire me, rewritten');

      // The person edits the replacement when approving.
      const accepted = store.orchestration.acceptReviewProposal(
        project.id,
        revise.id,
        'Tests live in packages/*/test',
      );
      expect(accepted.result).toBe('accepted');
      expect(accepted.proposal).toMatchObject({
        status: 'accepted',
        newText: 'Tests live in packages/*/test',
      });
      expect(store.orchestration.memory(keep.id).body).toBe('Tests live in packages/*/test');

      // Someone edited the note after the proposal: nothing is written and it goes stale.
      store.orchestration.saveMemory(project.id, edited.id, 'Use pnpm, always');
      const outdated = store.orchestration.acceptReviewProposal(project.id, stale.id, undefined);
      expect(outdated.result).toBe('stale');
      expect(store.orchestration.memory(edited.id).body).toBe('Use pnpm, always');
      expect(store.orchestration.reviewProposal(project.id, stale.id).status).toBe('stale');

      // A retirement of a note that was rewritten since is stale and keeps the note.
      expect(
        store.orchestration.acceptReviewProposal(project.id, retireOld.id, undefined).result,
      ).toBe('stale');
      expect(store.orchestration.memory(retireChanged.id).body).toBe('Retire me, rewritten');
      expect(
        store.orchestration.acceptReviewProposal(project.id, retire.id, undefined).result,
      ).toBe('accepted');
      expect(() => store.orchestration.memory(gone.id)).toThrow('not found');
      // A retirement of a note that is not there is stale, not an error.
      expect(
        store.orchestration.acceptReviewProposal(project.id, retireEdited.id, undefined).result,
      ).toBe('stale');
      // Decided proposals cannot be decided again, and other projects cannot reach them.
      expect(() =>
        store.orchestration.acceptReviewProposal(project.id, revise.id, undefined),
      ).toThrow('already been decided');
      expect(store.orchestration.rejectReviewProposal(project.id, revise.id)).toBe(false);
      expect(() => store.orchestration.reviewProposal('other', revise.id)).toThrow('not found');
    });

    it('rejecting a proposal writes nothing', async () => {
      const { project } = await coordinator();
      const pass = start(project.id);
      const note = store.orchestration.saveMemory(project.id, null, 'Keep me');
      const proposal = propose(project.id, pass.id, 'memory_retire', note.id, note.body, null);
      expect(store.orchestration.rejectReviewProposal(project.id, proposal.id)).toBe(true);
      expect(store.orchestration.memory(note.id).body).toBe('Keep me');
      expect(store.orchestration.reviewProposals(project.id, { status: 'pending' })).toEqual([]);
    });

    it('edits the playbook the project reads, and goes stale when the text moved', async () => {
      const { project } = await coordinator();
      const {
        projectId: _,
        updatedAt: __,
        ...settings
      } = store.orchestration.projectSettings(project.id);
      store.orchestration.saveProjectSettings(project.id, {
        ...settings,
        workers: [{ configId: CODEX, note: '' }],
        defaultWorkerConfigId: CODEX,
        instructions: 'Plan first. Run tests. Run tests twice.',
      });
      const own = store.orchestration.playbookOwner(project.id);
      expect(own).toBe(`project:${project.id}`);
      // Text that is not there once is refused, and so is another owner's playbook.
      expect(store.orchestration.applyPlaybookEdit(project.id, own, 'Run tests', 'x')).toBe(false);
      expect(store.orchestration.applyPlaybookEdit(project.id, own, 'missing', 'x')).toBe(false);
      expect(
        store.orchestration.applyPlaybookEdit(project.id, 'team:other', 'Plan first.', 'x'),
      ).toBe(false);
      expect(store.orchestration.projectSettings(project.id).instructions).toBe(
        'Plan first. Run tests. Run tests twice.',
      );
      expect(
        store.orchestration.applyPlaybookEdit(
          project.id,
          own,
          'Plan first.',
          'Plan, then delegate.',
        ),
      ).toBe(true);
      expect(store.orchestration.projectSettings(project.id).instructions).toBe(
        'Plan, then delegate. Run tests. Run tests twice.',
      );
      // With a team linked, the edit goes to the team, which every linked project reads.
      const team = store.orchestration.saveTeam(null, {
        name: 'Team',
        description: '',
        instructions: 'Team rule one.',
        workers: [{ configId: CODEX, note: '' }],
        defaultWorkerConfigId: CODEX,
      });
      const {
        projectId: ___,
        updatedAt: ____,
        ...linked
      } = store.orchestration.projectSettings(project.id);
      store.orchestration.saveProjectSettings(project.id, { ...linked, teamId: team.id });
      expect(store.orchestration.playbookOwner(project.id)).toBe(`team:${team.id}`);
      expect(store.orchestration.applyPlaybookEdit(project.id, own, 'Team rule one.', 'x')).toBe(
        false,
      );
      expect(
        store.orchestration.applyPlaybookEdit(project.id, `team:${team.id}`, 'rule one', 'rule 1'),
      ).toBe(true);
      expect(store.orchestration.team(team.id).instructions).toBe('Team rule 1.');
      expect(store.orchestration.projectSettings(project.id).instructions).toBe('Team rule 1.');
    });

    it('stores the schedule with the runtime, model and effort it will use, keeping them when left out', async () => {
      const { project } = await coordinator();
      const {
        projectId: _,
        updatedAt: __,
        ...settings
      } = store.orchestration.projectSettings(project.id);
      const base = { ...settings, workers: [], defaultWorkerConfigId: null };
      store.orchestration.saveProjectSettings(project.id, {
        ...base,
        reviewSchedule: 'nightly',
        reviewRuntime: 'codex',
        reviewModel: 'gpt-x',
        reviewEffort: 'high',
      });
      const {
        reviewSchedule: ___,
        reviewRuntime: ____,
        reviewModel: _____,
        reviewEffort: ______,
        ...plain
      } = base;
      store.orchestration.saveProjectSettings(project.id, plain);
      expect(store.orchestration.projectSettings(project.id)).toMatchObject({
        reviewSchedule: 'nightly',
        reviewRuntime: 'codex',
        reviewModel: 'gpt-x',
        reviewEffort: 'high',
      });
    });

    it('fails a pass still running at recovery and clears a deleted session link', async () => {
      const { project } = await coordinator();
      const session = store.createSession({ projectId: project.id, title: 'Review pass' });
      const pass = start(project.id, session.id);
      expect(store.orchestration.reviewPassOfSession(session.id)?.id).toBe(pass.id);
      store.orchestration.recover();
      expect(store.orchestration.reviewPass(pass.id)).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('restarted'),
      });
      store.deleteSession(session.id, () => false);
      expect(store.orchestration.reviewPass(pass.id).sessionId).toBeNull();
    });
  });

  describe('deleting a session tree', () => {
    /** Every text value in the database that mentions one of the IDs, by table and column. */
    function mentions(ids: string[]) {
      const tables = store.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];
      const found: string[] = [];
      for (const { name } of tables) {
        const columns = store.sqlite.prepare(`PRAGMA table_info(${name})`).all() as {
          name: string;
          type: string;
        }[];
        for (const column of columns.filter((item) => item.type === 'TEXT')) {
          for (const id of ids) {
            const count = store.sqlite
              .prepare(`SELECT COUNT(*) AS n FROM ${name} WHERE ${column.name} LIKE ?`)
              .get(`%${id}%`) as { n: number };
            if (count.n) found.push(`${name}.${column.name} mentions ${id}`);
          }
        }
      }
      return found;
    }
    const count = (table: string) =>
      (store.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

    it('deletes a coordinator tree and every row that points into it, keeping unrelated work', async () => {
      const { project, session } = await coordinator();
      const sibling = store.createSession({ projectId: project.id, title: 'Sibling' });
      store.agent.prepare(sibling.id, {
        role: 'coordinator',
        configId: CLAUDE,
        runtime: 'claude',
        orchestration: caps,
      });
      const other = delegate(sibling.id, 'Other work');
      store.orchestration.savePlan(sibling.id, { tier: 'quick', steps: [{ text: 'Keep' }] });
      store.orchestration.saveSummary(sibling.id, 'Other summary');

      // Coordinator: a turn with an approval item, a plan, a summary and a proposed memory.
      const turn = store.agent.beginTurn(session.id, {
        text: 'Plan it',
        runtime: 'claude',
        permission: 'ask',
      });
      store.agent.finishTurn(session.id, 'completed', null);
      store.orchestration.savePlan(session.id, {
        tier: 'standard',
        steps: [{ text: 'Build' }],
      });
      store.orchestration.saveSummary(session.id, 'Coordinator summary');
      const note = store.orchestration.proposeMemory(project.id, session.id, 'Use pnpm');
      store.orchestration.saveMemory(project.id, null, 'Approved note');

      // Worker: a task that failed, was retried, and has messages that answer each other.
      const task = delegate(session.id, 'Build');
      const firstWorker = task.workerSessionId;
      const question = store.orchestration.addMessage({
        taskId: task.id,
        direction: 'up',
        kind: 'question',
        origin: 'worker',
        body: 'Which?',
      });
      const answer = store.orchestration.addMessage({
        taskId: task.id,
        direction: 'down',
        kind: 'answer',
        origin: 'coordinator',
        body: 'B',
        inReplyTo: question.id,
      });
      store.orchestration.addMessage({
        taskId: task.id,
        direction: 'up',
        kind: 'status',
        origin: 'worker',
        body: 'Thanks',
        inReplyTo: answer.id,
      });
      store.orchestration.setStatus(task.id, 'failed', { outcome: 'failed', summary: 'Stuck' });
      store.orchestration.retry(task.id, caps);
      const secondWorker = store.orchestration.task(task.id).workerSessionId;
      expect(secondWorker).not.toBe(firstWorker);

      // Approvals, live rows, credentials, runner events and an approval item on a live run.
      const run = store.createRun({ sessionId: secondWorker, runtime: 'codex' });
      const incarnation = randomUUID();
      store.registerIncarnation(run.id, incarnation);
      const approval = store.createApproval({
        runId: run.id,
        incarnationId: incarnation,
        requestId: 'request-1',
        operation: { tool: 'write' },
        expiresAt: '2026-10-26T12:00:00.000Z',
      });
      store.sqlite
        .prepare('INSERT INTO runner_events (incarnation_id, sequence, payload) VALUES (?,1,?)')
        .run(incarnation, '{}');
      store.provisionRunnerCredential({
        runId: run.id,
        incarnationId: incarnation,
        expiresAt: '2026-10-26T12:00:00.000Z',
      });
      store.agent.addLiveApproval(
        secondWorker,
        turn.item.turnId,
        { key: 'k1', title: 'Write', detail: null, data: {} },
        approval.id,
      );
      store.cancelRun(run.id);
      store.confirmCancellation(run.id, incarnation);
      const live = store.createLiveRun({
        sessionId: session.id,
        runtime: 'claude',
        cwd: directory,
      });
      store.registerIncarnation(live.runId, live.incarnationId);
      store.enqueueLiveCommand(live.runId, { type: 'stop', turnId: randomUUID() });
      store.beginLiveToolCall(live.runId, 'call-1', 'read', 'hash');
      store.abandonLiveRun(live.runId, 'Stopped');

      // The unrelated sibling keeps its own task and its own plan.
      const siblingTasks = store.orchestration.tasks(sibling.id).length;
      const tree = [session.id, firstWorker, secondWorker];
      expect(store.sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(store.deleteSession(session.id, () => false).sort()).toEqual([...tree].sort());

      expect(store.sqlite.pragma('foreign_key_check')).toEqual([]);
      // Tables that only this tree used are empty; the sibling keeps its own rows elsewhere.
      for (const table of [
        'agent_items',
        'agent_messages',
        'agent_task_attempts',
        'runs',
        'incarnations',
        'approvals',
        'runner_credentials',
        'runner_events',
        'live_runs',
        'live_commands',
        'live_tool_calls',
      ])
        expect({ table, rows: count(table) }).toEqual({ table, rows: 0 });
      expect(
        store.sqlite
          .prepare(
            'SELECT COUNT(*) AS n FROM agent_sessions WHERE session_id IN (?,?,?) UNION ALL SELECT COUNT(*) FROM sessions WHERE id IN (?,?,?)',
          )
          .all(...tree, ...tree),
      ).toEqual([{ n: 0 }, { n: 0 }]);
      expect(mentions(tree)).toEqual([]);

      // Project memory is project knowledge: kept, with its link to the session cleared.
      expect(
        store.orchestration.memories(project.id).map((item) => [item.body, item.sessionId]),
      ).toEqual([
        [note.body, null],
        ['Approved note', null],
      ]);
      // The unrelated sibling is untouched.
      expect(store.orchestration.tasks(sibling.id)).toHaveLength(siblingTasks);
      expect(store.orchestration.task(other.id).coordinatorSessionId).toBe(sibling.id);
      expect(store.orchestration.plan(sibling.id)?.steps).toHaveLength(1);
      expect(store.orchestration.summary(sibling.id)).toBe('Other summary');
      expect(store.sessionsOf(project.id).map((item) => item.id)).toContain(sibling.id);
      // The deletion itself is recorded without naming the deleted session.
      const record = store.state().activity.filter((item) => item.type === 'session.deleted');
      expect(record).toEqual([expect.objectContaining({ runId: null, data: { sessions: 3 } })]);
      expect(() => store.agent.session(session.id)).toThrow('Session not found');
    });

    it('refuses a worker, an unknown session and a tree that is still working, changing nothing', async () => {
      const { project, session } = await coordinator();
      const task = delegate(session.id, 'Build');
      const before = store.state();
      expect(() => store.deleteSession(task.workerSessionId, () => false)).toThrow(
        'Delete its coordinator',
      );
      expect(() => store.deleteSession(randomUUID(), () => false)).toThrow('Session not found');
      // A running worker blocks the whole tree, whether the coordinator or the worker is asked.
      store.agent.beginTurn(task.workerSessionId, {
        text: 'Work',
        runtime: 'codex',
        permission: 'ask',
      });
      expect(() => store.deleteSession(session.id, () => false)).toThrow('still working');
      store.agent.finishTurn(task.workerSessionId, 'completed', null);
      // The engine's own knowledge of a running turn also blocks, even with an idle row.
      expect(() => store.deleteSession(session.id, (id) => id === session.id)).toThrow(
        'still working',
      );
      expect(store.sessionsOf(project.id).map((item) => item.id)).toContain(session.id);
      expect(store.orchestration.tasks(session.id)).toHaveLength(1);
      expect(store.state().activity.length).toBeGreaterThan(before.activity.length);
    });
  });
});
