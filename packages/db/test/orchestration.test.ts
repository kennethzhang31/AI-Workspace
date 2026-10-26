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
       DROP TABLE agent_messages; DROP TABLE agent_tasks; DROP TABLE project_agent_settings;
       ALTER TABLE agent_sessions DROP COLUMN config_id; ALTER TABLE agent_sessions DROP COLUMN worktree_path;
       ALTER TABLE agent_sessions DROP COLUMN branch; ALTER TABLE agent_sessions DROP COLUMN base_revision;
       ALTER TABLE agent_sessions DROP COLUMN worktree_status; ALTER TABLE agent_sessions DROP COLUMN role;
       ALTER TABLE agent_sessions DROP COLUMN orchestration; DROP TABLE project_agent_members;
       ALTER TABLE agent_sessions DROP COLUMN agent_snapshot; ALTER TABLE agent_sessions DROP COLUMN instructions_snapshot;
       DROP TABLE agent_configs;
       ALTER TABLE sessions DROP COLUMN parent_session_id;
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
      coordinator: null,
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
    expect(() =>
      store.orchestration.report(task.id, session.id, {
        outcome: 'succeeded',
        summary: 'x',
        files: [],
      }),
    ).toThrow('already been reported');
    const reported = store.orchestration.report(task.id, task.workerSessionId, {
      outcome: 'succeeded',
      summary: 'Done',
      files: ['a.ts'],
    });
    expect(reported).toMatchObject({ status: 'completed', outcome: 'succeeded', files: ['a.ts'] });
    expect(() =>
      store.orchestration.report(task.id, task.workerSessionId, {
        outcome: 'failed',
        summary: 'y',
        files: [],
      }),
    ).toThrow('already been reported');
    expect(store.orchestration.setStatus(task.id, 'running').status).toBe('completed');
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
      runtime: 'claude',
      model: 'claude-opus-5-5',
      effort: '',
      prompt: 'Plan it.',
      sha256: 'a'.repeat(64),
      error: null,
    });
    expect(config).toMatchObject({ id: 'opus', status: 'ok', prompt: 'Plan it.' });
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
      coordinator: { configId: 'opus', note: 'Lead the work' },
      workers: [
        { configId: CODEX, note: '' },
        { configId: CODEX, note: 'duplicate' },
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
      coordinator: { configId: 'opus', note: 'Lead the work' },
      workers: [{ configId: CODEX, note: '' }],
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

  it('applies 0012 to a populated migration-11 database, moving teams into members', async () => {
    const project = await store.createProject({ name: 'Kept', path: directory });
    const filename = join(directory, 'm11.sqlite');
    const legacy = new Database(filename);
    legacy.pragma('foreign_keys = ON');
    const folder = join(directory, 'migrations');
    await cp(fileURLToPath(new URL('../migrations', import.meta.url)), folder, { recursive: true });
    const later = ['0012_agent_library', '0013_live_runners', '0014_app_settings'];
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
        coordinator: { configId: CLAUDE, note: '' },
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
      expect(upgraded.agent.session('s1')).toMatchObject({ configId: 'custom', agent: null });
      // Two agents may now share a name while one of them is invalid.
      upgraded.sqlite.exec(
        "INSERT INTO agent_configs (id, name, runtime, status, created_at, updated_at) VALUES ('dup', 'Custom', 'codex', 'invalid', 'x', 'x')",
      );
    } finally {
      upgraded.close();
    }
  });
});
