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
      `DROP TABLE live_tool_calls; DROP TABLE live_commands; DROP TABLE live_runs; DROP INDEX one_active_run_per_project; ALTER TABLE runs DROP COLUMN kind; CREATE UNIQUE INDEX one_active_run_per_project ON runs(project_id) WHERE status IN ('created','running','cancelPending'); ALTER TABLE agent_sessions DROP COLUMN host; ALTER TABLE agent_items DROP COLUMN approval_id;
       DROP TABLE agent_token_usage; DROP TABLE mail_uploads; DROP TABLE mail_messages; DROP TABLE mail_accounts; DROP TABLE agent_summaries; DROP TABLE project_memories; DROP TABLE agent_plans; DROP TABLE agent_team_members; DROP TABLE agent_teams; DROP TABLE agent_task_attempts; DROP TABLE agent_messages; DROP TABLE agent_tasks; DROP TABLE project_agent_settings;
       ALTER TABLE agent_sessions DROP COLUMN config_id; ALTER TABLE agent_sessions DROP COLUMN worktree_path;
       ALTER TABLE agent_sessions DROP COLUMN branch; ALTER TABLE agent_sessions DROP COLUMN base_revision;
       ALTER TABLE agent_sessions DROP COLUMN worktree_status; ALTER TABLE agent_sessions DROP COLUMN role;
       ALTER TABLE agent_sessions DROP COLUMN orchestration; DROP TABLE project_agent_members;
       ALTER TABLE agent_sessions DROP COLUMN agent_snapshot; ALTER TABLE agent_sessions DROP COLUMN instructions_snapshot;
       DROP TABLE agent_configs;
       ALTER TABLE sessions DROP COLUMN parent_session_id;
       ALTER TABLE chat_messages DROP COLUMN thinking;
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
       DROP TABLE agent_plans;
       ALTER TABLE agent_tasks DROP COLUMN contract;
       ALTER TABLE agent_tasks DROP COLUMN blocked_by;
       DROP TABLE agent_token_usage; DROP TABLE mail_uploads; DROP TABLE mail_messages; DROP TABLE mail_accounts; DROP TABLE agent_summaries;
       DROP TABLE project_memories;
       ALTER TABLE chat_messages DROP COLUMN thinking;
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
