import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../src/index.js';

describe('managed runtime dispatch state', () => {
  let directory: string;
  let store: Store;
  const clock = new Date('2026-10-25T01:00:00.000Z');
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-managed-'));
    store = new Store(join(directory, 'state.sqlite'), () => clock);
  });
  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function setup() {
    const project = await store.createProject({
      name: 'Unattached',
      instructions: 'Original context',
    });
    const session = store.createSession({ projectId: project.id, title: 'Session' });
    return { project, session };
  }
  async function queued() {
    const values = await setup();
    const run = store.createManagedRun({
      sessionId: values.session.id,
      prompt: '  Explain the design  ',
    });
    const job = store.listManagedJobs()[0];
    if (!job) throw new Error('Missing job');
    return { ...values, run, job };
  }
  function identity(job: { incarnationId: string; unitName: string }) {
    return {
      incarnationId: job.incarnationId,
      unitName: job.unitName,
      invocationId: 'a'.repeat(32),
    };
  }
  it('bounds accepted active jobs and serialized snapshot sizes before dispatch', async () => {
    const { project, session } = await setup();
    await store.updateProject(project.id, { instructions: '\u0001'.repeat(8000) });
    const before = store.state();
    expect(() => store.createManagedRun({ sessionId: session.id, prompt: 'Task' })).toThrow(
      'payload limit',
    );
    expect(store.state()).toEqual(before);
    await store.updateProject(project.id, { instructions: '' });
    for (let index = 0; index < 8; index++) {
      const next = await setup();
      store.createManagedRun({ sessionId: next.session.id, prompt: 'Task' });
    }
    expect(() => store.createManagedRun({ sessionId: session.id, prompt: 'Task' })).toThrow(
      'capacity',
    );
    expect(store.listManagedJobs()).toHaveLength(8);
  });
  it('persists an immutable snapshot without exposing prompt or profile in public state', async () => {
    const { project, run, job } = await queued();
    expect(run).toMatchObject({ runtime: 'codex', status: 'created', incarnationId: null });
    expect(job).toEqual({
      runId: run.id,
      incarnationId: expect.any(String),
      unitName: `ai-workspace-runner-${run.id}-${job.incarnationId}.service`,
      status: 'created',
      invocationId: null,
      prompt: 'Explain the design',
      instructions: 'Original context',
      runtime: 'codex',
      projectId: project.id,
      mode: 'text-only',
      directory: null,
      rootDev: null,
      rootIno: null,
    });
    expect(store.sqlite.prepare('SELECT profile FROM managed_runs').get()).toEqual({
      profile: JSON.stringify({
        version: 1,
        runtimeVersion: '0.164.0',
        mode: 'text-only',
        tools: [],
        sandbox: 'read-only',
        networkAccess: false,
        approvalPolicy: 'never',
        ephemeral: true,
      }),
    });
    await store.updateProject(project.id, { instructions: 'New context' });
    expect(store.listManagedJobs()).toEqual([job]);
    expect(JSON.stringify(store.state())).not.toContain('Explain the design');
    expect(JSON.stringify(store.state())).not.toContain('runtimeVersion');
    const activity = store.state().activity.find((event) => event.type === 'run.created');
    expect(activity?.data.runtimeAvailable).toBe(true);
    store.close();
    store = new Store(join(directory, 'state.sqlite'), () => clock);
    expect(store.listManagedJobs()).toEqual([job]);
    expect(store.state().runs).toEqual([run]);
  });
  it('rejects extra authority and bounds prompts before acquiring an active project slot', async () => {
    const { session } = await setup();
    for (const prompt of ['', '  ', 'a'.repeat(8001)])
      expect(() => store.createManagedRun({ sessionId: session.id, prompt })).toThrow();
    expect(() =>
      store.createManagedRun({ sessionId: session.id, prompt: 'Text', runtime: 'unsupported' }),
    ).toThrow();
    expect(() => store.createManagedRun({ sessionId: randomUUID(), prompt: 'Text' })).toThrow(
      'Session not found',
    );
    expect(store.state().runs).toEqual([]);
    store.createManagedRun({ sessionId: session.id, prompt: 'a'.repeat(8000) });
    expect(() => store.createUnavailableRun({ sessionId: session.id, runtime: 'claude' })).toThrow(
      'active run',
    );
  });
  it('rolls creation back when snapshot persistence fails', async () => {
    const { session } = await setup();
    const before = store.state();
    store.sqlite.exec(
      "CREATE TRIGGER fail_snapshot BEFORE INSERT ON managed_runs BEGIN SELECT RAISE(ABORT, 'snapshot failed'); END",
    );
    expect(() => store.createManagedRun({ sessionId: session.id, prompt: 'Text' })).toThrow(
      'snapshot failed',
    );
    expect(store.state()).toEqual(before);
    expect(store.listManagedJobs()).toEqual([]);
  });
  it.each(['claude', 'codex'] as const)(
    'snapshots the attached root identity and repository profile for %s',
    async (runtime) => {
      const root = join(directory, 'repo');
      await mkdir(root);
      const project = await store.createProject({
        name: 'Repo',
        path: root,
        instructions: 'Repository context',
      });
      const session = store.createSession({ projectId: project.id, title: 'Edit' });
      const run = await store.createManagedRepositoryRun({
        sessionId: session.id,
        prompt: 'Read and edit',
        runtime,
        mode: 'repository',
      });
      expect(
        store.sqlite.prepare('SELECT config_version AS version FROM runs WHERE id=?').get(run.id),
      ).toEqual({ version: 2 });
      const info = await lstat(root, { bigint: true });
      const job = store.listManagedJobs()[0];
      expect(job).toMatchObject({
        runId: run.id,
        runtime,
        projectId: project.id,
        mode: 'repository',
        directory: root,
        rootDev: info.dev.toString(),
        rootIno: info.ino.toString(),
      });
      const saved = store.sqlite
        .prepare('SELECT profile FROM managed_runs WHERE run_id=?')
        .get(run.id) as { profile: string };
      expect(JSON.parse(saved.profile)).toMatchObject({
        version: 2,
        runtimeVersion: runtime === 'claude' ? '2.1.309' : '0.164.0',
        mode: 'repository',
        tools: ['repo_list', 'repo_read', 'repo_write'],
        nativeTools: false,
        shell: false,
        writePolicy: 'exact-one-shot',
        rootId: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      await store.updateProject(project.id, { instructions: 'Later context' });
      expect(store.listManagedJobs()[0]?.instructions).toBe('Repository context');
      expect(JSON.stringify(store.state())).not.toContain('Read and edit');
      store.close();
      store = new Store(join(directory, 'state.sqlite'), () => clock);
      expect(store.listManagedJobs()).toEqual([job]);
    },
  );
  it('supports Claude text tasks without granting repository authority', async () => {
    const { session } = await setup();
    const run = store.createManagedRun({
      sessionId: session.id,
      prompt: 'Text',
      runtime: 'claude',
      mode: 'text-only',
    });
    expect(run.runtime).toBe('claude');
    expect(store.listManagedJobs()[0]).toMatchObject({
      runtime: 'claude',
      mode: 'text-only',
      directory: null,
      rootDev: null,
      rootIno: null,
    });
    const saved = store.sqlite.prepare('SELECT profile FROM managed_runs').get() as {
      profile: string;
    };
    expect(JSON.parse(saved.profile)).toMatchObject({
      runtimeVersion: '2.1.309',
      sdkVersion: '0.3.309',
      tools: [],
    });
  });
  it('rejects unattached, symlink and overly broad roots without creating an attempt', async () => {
    const { session } = await setup();
    await expect(
      store.createManagedRepositoryRun({ sessionId: session.id, prompt: 'Edit' }),
    ).rejects.toThrow('attached');
    const root = join(directory, 'repo');
    await mkdir(root);
    const alias = join(directory, 'alias');
    await symlink(root, alias);
    for (const path of [alias, '/', tmpdir() === '/' ? '/' : (await import('node:os')).homedir()]) {
      const project = await store.createProject({ name: 'Invalid root', path });
      const next = store.createSession({ projectId: project.id, title: 'Edit' });
      await expect(
        store.createManagedRepositoryRun({ sessionId: next.id, prompt: 'Edit' }),
      ).rejects.toThrow();
    }
    expect(store.state().runs).toEqual([]);
  });
  it('detects a project directory rebound during asynchronous root qualification', async () => {
    const root = join(directory, 'before'),
      after = join(directory, 'after');
    await mkdir(root);
    await mkdir(after);
    const project = await store.createProject({ name: 'Racing', path: root });
    const session = store.createSession({ projectId: project.id, title: 'Edit' });
    const pending = store.createManagedRepositoryRun({ sessionId: session.id, prompt: 'Edit' });
    store.sqlite.prepare('UPDATE projects SET directory=? WHERE id=?').run(after, project.id);
    await expect(pending).rejects.toThrow('changed');
    expect(store.state().runs).toEqual([]);
  });
  it('rolls back a repository attempt when the bound snapshot cannot be stored', async () => {
    const root = join(directory, 'repo');
    await mkdir(root);
    const project = await store.createProject({ name: 'Repo', path: root });
    const session = store.createSession({ projectId: project.id, title: 'Edit' });
    const before = store.state();
    store.sqlite.exec(
      "CREATE TRIGGER fail_repo_snapshot BEFORE INSERT ON managed_runs BEGIN SELECT RAISE(ABORT, 'snapshot failed'); END",
    );
    await expect(
      store.createManagedRepositoryRun({
        sessionId: session.id,
        prompt: 'Edit',
        runtime: 'claude',
      }),
    ).rejects.toThrow('snapshot failed');
    expect(store.state()).toEqual(before);
  });
  it('registers only the exact planned identity and issues one scoped credential atomically', async () => {
    const { run, job } = await queued();
    expect(() =>
      store.registerManagedRunner(run.id, { ...identity(job), unitName: 'other.service' }),
    ).toThrow('identity');
    expect(() =>
      store.registerManagedRunner(run.id, { ...identity(job), incarnationId: randomUUID() }),
    ).toThrow('identity');
    expect(() =>
      store.registerManagedRunner(run.id, { ...identity(job), invocationId: 'pid-123' }),
    ).toThrow();
    const credential = store.registerManagedRunner(run.id, identity(job));
    expect(credential.expiresAt).toBe('2026-10-25T02:00:00.000Z');
    expect(store.authenticateRunnerCredential(credential.token)).toEqual({
      runId: run.id,
      incarnationId: job.incarnationId,
    });
    expect(store.listManagedJobs()[0]).toMatchObject({
      status: 'running',
      invocationId: 'a'.repeat(32),
    });
    expect(JSON.stringify(store.state())).not.toContain(credential.token);
    expect(() => store.registerManagedRunner(run.id, identity(job))).toThrow('unavailable');
    store.close();
    store = new Store(join(directory, 'state.sqlite'), () => clock);
    expect(() => store.registerManagedRunner(run.id, identity(job))).toThrow('unavailable');
    expect(store.authenticateRunnerCredential(credential.token).runId).toBe(run.id);
  });
  it('rolls incarnation and credential back when registration persistence fails', async () => {
    const { run, job } = await queued();
    const before = store.state();
    store.sqlite.exec(
      "CREATE TRIGGER fail_registration BEFORE UPDATE ON managed_runs BEGIN SELECT RAISE(ABORT, 'registration failed'); END",
    );
    expect(() => store.registerManagedRunner(run.id, identity(job))).toThrow('registration failed');
    expect(store.state()).toEqual(before);
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM runner_credentials').get()).toEqual({
      n: 0,
    });
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM incarnations').get()).toEqual({ n: 0 });
    store.sqlite.exec('DROP TRIGGER fail_registration');
    expect(store.registerManagedRunner(run.id, identity(job)).token).toMatch(/^aw_runner_/);
  });
  it('records uncertain loss once, revokes authority and never resets the attempt', async () => {
    const { run, job } = await queued();
    const credential = store.registerManagedRunner(run.id, identity(job));
    const approval = store.createApproval({
      runId: run.id,
      incarnationId: job.incarnationId,
      requestId: 'old',
      operation: { tool: 'test' },
      expiresAt: '2026-10-25T01:30:00.000Z',
    });
    store.decideApproval(approval.id, {
      runId: run.id,
      incarnationId: job.incarnationId,
      fingerprint: approval.fingerprint,
      decision: 'approve',
    });
    expect(() =>
      store.markManagedLost(run.id, { incarnationId: job.incarnationId, reason: 'runnerLost' }),
    ).toThrow('identity');
    expect(() =>
      store.markManagedLost(run.id, {
        incarnationId: job.incarnationId,
        invocationId: 'b'.repeat(32),
        reason: 'runnerLost',
      }),
    ).toThrow('identity');
    const input = {
      incarnationId: job.incarnationId,
      invocationId: identity(job).invocationId,
      reason: 'runnerLost',
    };
    expect(store.markManagedLost(run.id, input).status).toBe('failed');
    expect(store.markManagedLost(run.id, input).status).toBe('failed');
    expect(store.listManagedJobs()).toEqual([]);
    expect(() => store.authenticateRunnerCredential(credential.token)).toThrow('Unauthorized');
    expect(store.state().approvals[0]?.status).toBe('invalidated');
    expect(store.state().activity.filter((event) => event.type === 'run.interrupted')).toEqual([
      expect.objectContaining({
        data: {
          incarnationId: job.incarnationId,
          invocationId: identity(job).invocationId,
          outcome: 'unknown',
          reason: 'runnerLost',
        },
      }),
    ]);
    expect(() => store.registerManagedRunner(run.id, identity(job))).toThrow('unavailable');
  });
  it('rejects a loss report for a replaced incarnation', async () => {
    const { run, job } = await queued();
    store.registerManagedRunner(run.id, identity(job));
    const replacement = randomUUID();
    store.registerIncarnation(run.id, replacement);
    expect(() =>
      store.markManagedLost(run.id, {
        incarnationId: job.incarnationId,
        invocationId: identity(job).invocationId,
        reason: 'runnerLost',
      }),
    ).toThrow('identity');
    store.ingestEvent({
      runId: run.id,
      incarnationId: replacement,
      sequence: 1,
      kind: 'completed',
      data: {},
    });
    expect(store.state().runs[0]?.status).toBe('completed');
  });
  it('does not overwrite a completed run when inventory reports its exited unit', async () => {
    const { run, job } = await queued();
    store.registerManagedRunner(run.id, identity(job));
    store.ingestEvent({
      runId: run.id,
      incarnationId: job.incarnationId,
      sequence: 1,
      kind: 'completed',
      data: {},
    });
    expect(
      store.markManagedLost(run.id, {
        incarnationId: job.incarnationId,
        invocationId: identity(job).invocationId,
        reason: 'runnerLost',
      }).status,
    ).toBe('completed');
    expect(store.state().activity.some((event) => event.type === 'run.interrupted')).toBe(false);
  });
  it('rolls loss transitions and credential revocation back if its audit cannot be persisted', async () => {
    const { run, job } = await queued();
    const credential = store.registerManagedRunner(run.id, identity(job));
    const before = store.state();
    store.sqlite.exec(
      "CREATE TRIGGER fail_loss BEFORE INSERT ON activity WHEN NEW.type='run.interrupted' BEGIN SELECT RAISE(ABORT, 'audit failed'); END",
    );
    expect(() =>
      store.markManagedLost(run.id, {
        incarnationId: job.incarnationId,
        invocationId: identity(job).invocationId,
        reason: 'runnerLost',
      }),
    ).toThrow('audit failed');
    expect(store.state()).toEqual(before);
    expect(store.authenticateRunnerCredential(credential.token)).toEqual({
      runId: run.id,
      incarnationId: job.incarnationId,
    });
  });
  it('allows a pre-registration uncertain dispatch to terminate without granting authority', async () => {
    const { run, job } = await queued();
    expect(
      store.markManagedLost(run.id, {
        incarnationId: job.incarnationId,
        reason: 'dispatchUncertain',
      }).status,
    ).toBe('failed');
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM runner_credentials').get()).toEqual({
      n: 0,
    });
    expect(() =>
      store.markManagedLost(run.id, { incarnationId: randomUUID(), reason: 'dispatchUncertain' }),
    ).toThrow('identity');
  });
  it('does not register or report uncertain failure over a locally cancelled queued run', async () => {
    const { run, job } = await queued();
    expect(store.cancelRun(run.id).status).toBe('cancelled');
    expect(() => store.registerManagedRunner(run.id, identity(job))).toThrow('unavailable');
    expect(
      store.markManagedLost(run.id, {
        incarnationId: job.incarnationId,
        reason: 'dispatchUncertain',
      }).status,
    ).toBe('cancelled');
    expect(store.listManagedJobs()).toEqual([]);
  });
  it('adds nullable root snapshots to a populated migration-7 managed table', async () => {
    const { run, job } = await queued();
    store.registerManagedRunner(run.id, identity(job));
    const before = store.state();
    const profileBefore = store.sqlite.prepare('SELECT profile FROM managed_runs').get();
    store.sqlite.exec(
      // Later migrations are rewound too, since Drizzle only applies migrations newer than the last.
      "DROP TABLE live_tool_calls; DROP TABLE live_commands; DROP TABLE live_runs; DROP INDEX one_active_run_per_project; PRAGMA foreign_keys=OFF; CREATE TABLE runs_old (id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id), project_id TEXT NOT NULL REFERENCES projects(id), runtime TEXT NOT NULL CONSTRAINT run_runtime CHECK(runtime IN ('claude','codex')), status TEXT NOT NULL CONSTRAINT run_status CHECK(status IN ('created','running','cancelPending','cancelled','completed','failed','runtimeUnavailable')), incarnation_id TEXT, config_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL); INSERT INTO runs_old SELECT id,session_id,project_id,runtime,status,incarnation_id,config_version,created_at FROM runs; DROP TABLE runs; ALTER TABLE runs_old RENAME TO runs; PRAGMA foreign_keys=ON; CREATE UNIQUE INDEX one_active_run_per_project ON runs(project_id) WHERE status IN ('created','running','cancelPending'); DROP TABLE eval_trials; DROP TABLE eval_runs; DROP TABLE eval_cases; DROP TABLE review_proposals; DROP TABLE review_passes; DROP TABLE agent_task_outcomes; DROP TABLE agent_session_outcomes; DROP TABLE agent_token_usage; DROP TABLE mail_uploads; DROP TABLE mail_messages; DROP TABLE mail_accounts; DROP TABLE agent_summaries; DROP TABLE project_memories; DROP TABLE agent_plans; DROP TABLE agent_team_members; DROP TABLE agent_teams; DROP TABLE agent_task_attempts; DROP TABLE agent_messages; DROP TABLE agent_tasks; DROP TABLE project_agent_settings; DROP TABLE project_agent_members; DROP TABLE agent_items; DROP TABLE agent_sessions; DROP TABLE agent_configs; ALTER TABLE sessions DROP COLUMN parent_session_id; ALTER TABLE managed_runs DROP COLUMN directory; ALTER TABLE managed_runs DROP COLUMN root_dev; ALTER TABLE managed_runs DROP COLUMN root_ino; ALTER TABLE chat_messages DROP COLUMN tools; ALTER TABLE chat_messages DROP COLUMN thinking; DELETE FROM __drizzle_migrations WHERE created_at>=1792843200007",
    );
    store.close();
    store = new Store(join(directory, 'state.sqlite'), () => clock);
    expect(store.state()).toEqual(before);
    expect(store.sqlite.prepare('SELECT profile FROM managed_runs').get()).toEqual(profileBefore);
    expect(store.listManagedJobs()[0]).toMatchObject({
      mode: 'text-only',
      directory: null,
      rootDev: null,
      rootIno: null,
    });
    expect(store.sqlite.pragma('foreign_key_check')).toEqual([]);
  });
  it('adds the managed table to a populated migration-6 database without changing existing data or schema', async () => {
    const { run, job } = await queued();
    store.registerManagedRunner(run.id, identity(job));
    const before = store.state();
    const schemaBefore = store.sqlite
      .prepare(
        "SELECT name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND name != 'managed_runs' AND name NOT LIKE 'managed_%' ORDER BY name",
      )
      .all();
    store.close();
    const filename = join(directory, 'state.sqlite');
    const previous = new Database(filename);
    previous.exec(
      "DROP TABLE live_tool_calls; DROP TABLE live_commands; DROP TABLE live_runs; DROP INDEX one_active_run_per_project; PRAGMA foreign_keys=OFF; CREATE TABLE runs_old (id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id), project_id TEXT NOT NULL REFERENCES projects(id), runtime TEXT NOT NULL CONSTRAINT run_runtime CHECK(runtime IN ('claude','codex')), status TEXT NOT NULL CONSTRAINT run_status CHECK(status IN ('created','running','cancelPending','cancelled','completed','failed','runtimeUnavailable')), incarnation_id TEXT, config_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL); INSERT INTO runs_old SELECT id,session_id,project_id,runtime,status,incarnation_id,config_version,created_at FROM runs; DROP TABLE runs; ALTER TABLE runs_old RENAME TO runs; PRAGMA foreign_keys=ON; CREATE UNIQUE INDEX one_active_run_per_project ON runs(project_id) WHERE status IN ('created','running','cancelPending'); DROP TABLE eval_trials; DROP TABLE eval_runs; DROP TABLE eval_cases; DROP TABLE review_proposals; DROP TABLE review_passes; DROP TABLE agent_task_outcomes; DROP TABLE agent_session_outcomes; DROP TABLE agent_token_usage; DROP TABLE mail_uploads; DROP TABLE mail_messages; DROP TABLE mail_accounts; DROP TABLE agent_summaries; DROP TABLE project_memories; DROP TABLE agent_plans; DROP TABLE agent_team_members; DROP TABLE agent_teams; DROP TABLE agent_task_attempts; DROP TABLE agent_messages; DROP TABLE agent_tasks; DROP TABLE project_agent_settings; DROP TABLE project_agent_members; DROP TABLE agent_items; DROP TABLE agent_sessions; DROP TABLE agent_configs; ALTER TABLE sessions DROP COLUMN parent_session_id; DROP TABLE managed_runs; ALTER TABLE chat_messages DROP COLUMN tools; ALTER TABLE chat_messages DROP COLUMN thinking; DELETE FROM __drizzle_migrations WHERE created_at>=1792843200006",
    );
    previous.close();
    store = new Store(filename, () => clock);
    expect(store.state()).toEqual(before);
    expect(store.listManagedJobs()).toEqual([]);
    expect(
      store.sqlite
        .prepare(
          "SELECT name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND name != 'managed_runs' AND name NOT LIKE 'managed_%' ORDER BY name",
        )
        .all(),
    ).toEqual(schemaBefore);
    expect(store.sqlite.pragma('foreign_key_check')).toEqual([]);
  });
});
