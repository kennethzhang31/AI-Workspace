import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fingerprintOperation, Store } from '../src/index.js';

describe('durable coordination', () => {
  let directory: string;
  let store: Store;
  let clock: Date;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-store-'));
    clock = new Date('2026-10-24T12:00:00.000Z');
    store = new Store(join(directory, 'state.sqlite'), () => clock);
  });
  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function setup() {
    const project = await store.createProject({ name: 'Research', path: directory });
    const session = store.createSession({ projectId: project.id, title: 'First' });
    const run = store.createRun({ sessionId: session.id, runtime: 'claude' });
    return { project, session, run };
  }
  async function active() {
    const values = await setup();
    const incarnationId = randomUUID();
    store.registerIncarnation(values.run.id, incarnationId);
    return { ...values, incarnationId };
  }
  function approval(runId: string, incarnationId: string) {
    return store.createApproval({
      runId,
      incarnationId,
      requestId: 'request-1',
      operation: { tool: 'write', arguments: { path: 'a.txt', content: 'exact' } },
      expiresAt: '2026-10-24T12:01:00.000Z',
    });
  }
  it('migrates once, enables WAL, persists exact state and sequence dedup across reopen', async () => {
    const { run, incarnationId } = await active();
    approval(run.id, incarnationId);
    const event = {
      runId: run.id,
      incarnationId,
      sequence: 1,
      kind: 'progress',
      data: { message: 'durable' },
    };
    store.ingestEvent(event);
    const state = store.state();
    expect(store.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    store.close();
    store = new Store(join(directory, 'state.sqlite'), () => clock);
    expect(store.state()).toEqual(state);
    expect(store.ingestEvent(event)).toEqual({ duplicate: true });
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get()).toEqual({
      n: 36,
    });
  });
  it.each([1, 2, 3, 4, 5])(
    'applies remaining Drizzle migrations to a populated database at migration %s',
    async (count) => {
      const migrations = join(directory, 'first-migration');
      await mkdir(join(migrations, 'meta'), { recursive: true });
      const journal = JSON.parse(
        await readFile(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
      ) as { entries: unknown[] };
      await writeFile(
        join(migrations, 'meta/_journal.json'),
        JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }),
      );
      await copyFile(
        new URL('../migrations/0001_foundation.sql', import.meta.url),
        join(migrations, '0001_foundation.sql'),
      );
      if (count >= 2)
        await copyFile(
          new URL('../migrations/0002_runner_events.sql', import.meta.url),
          join(migrations, '0002_runner_events.sql'),
        );
      if (count >= 3)
        await copyFile(
          new URL('../migrations/0003_runner_credentials.sql', import.meta.url),
          join(migrations, '0003_runner_credentials.sql'),
        );
      if (count >= 4)
        await copyFile(
          new URL('../migrations/0004_project_containers.sql', import.meta.url),
          join(migrations, '0004_project_containers.sql'),
        );
      if (count >= 5)
        await copyFile(
          new URL('../migrations/0005_approval_consumption.sql', import.meta.url),
          join(migrations, '0005_approval_consumption.sql'),
        );
      const filename = join(directory, 'incremental.sqlite');
      const legacy = {
        data: {},
        incarnationId: randomUUID(),
        kind: 'progress',
        runId: randomUUID(),
        sequence: 1,
      };
      const previous = new Database(filename);
      const preservedTables = [
        'sessions',
        'runs',
        'incarnations',
        'approvals',
        'activity',
        'runner_events',
        'runner_credentials',
      ];
      const preserved = new Map<string, unknown[]>();
      let schemaBefore: unknown[] = [];
      try {
        migrate(drizzle(previous), { migrationsFolder: migrations });
        previous
          .prepare('INSERT INTO projects(id,name,path,created_at) VALUES (?,?,?,?)')
          .run('preserved-project', 'Preserved', directory, clock.toISOString());
        if (count >= 2) {
          previous
            .prepare('INSERT INTO sessions VALUES (?,?,?,?)')
            .run('preserved-session', 'preserved-project', 'Preserved', clock.toISOString());
          previous
            .prepare(
              'INSERT INTO runs(id,session_id,project_id,runtime,status,incarnation_id,created_at) VALUES (?,?,?,?,?,?,?)',
            )
            .run(
              legacy.runId,
              'preserved-session',
              'preserved-project',
              'codex',
              'running',
              legacy.incarnationId,
              clock.toISOString(),
            );
          previous
            .prepare('INSERT INTO incarnations VALUES (?,?,?)')
            .run(legacy.incarnationId, legacy.runId, 1);
          previous
            .prepare('INSERT INTO runner_events VALUES (?,?,?)')
            .run(legacy.incarnationId, 1, JSON.stringify(legacy));
          previous
            .prepare(
              'INSERT INTO approvals(id,run_id,incarnation_id,request_id,fingerprint,operation,expires_at,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            )
            .run(
              'preserved-approval',
              legacy.runId,
              legacy.incarnationId,
              'request',
              'a'.repeat(64),
              '{"tool":"write","path":"exact"}',
              '2026-10-24T13:00:00Z',
              count === 4 ? 'approved' : 'pending',
              clock.toISOString(),
            );
          previous
            .prepare('INSERT INTO activity(type,run_id,created_at,data) VALUES (?,?,?,?)')
            .run(
              'approval.created',
              legacy.runId,
              clock.toISOString(),
              '{"approvalId":"preserved-approval"}',
            );
        }
        if (count >= 3) {
          previous
            .prepare('INSERT INTO runner_credentials VALUES (?,?,?,?,?)')
            .run(
              createHash('sha256').update('migration-test-token').digest('hex'),
              legacy.runId,
              legacy.incarnationId,
              '2026-10-24T13:00:00Z',
              null,
            );
          previous.exec(
            "CREATE INDEX preserved_project_name ON projects(name); CREATE TRIGGER preserved_project_guard BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'project guarded'); END;",
          );
          for (const table of preservedTables)
            preserved.set(
              table,
              previous
                .prepare(`SELECT * FROM ${table}`)
                .all()
                .map((row) =>
                  table === 'approvals' ? { ...(row as object), consumed_at: null } : row,
                ),
            );
          schemaBefore = previous
            .prepare(
              "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('index','trigger') ORDER BY name",
            )
            .all();
        }
      } finally {
        previous.close();
      }
      const upgraded = new Store(filename, () => clock);
      try {
        expect(upgraded.state().projects[0]?.name).toBe('Preserved');
        expect(
          upgraded.sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get(),
        ).toEqual({ n: 36 });
        expect(upgraded.state().projects[0]).toMatchObject({
          path: count >= 4 ? null : directory,
          instructions: '',
        });
        expect(upgraded.sqlite.pragma('foreign_key_check')).toEqual([]);
        if (count >= 3) {
          for (const [table, rows] of preserved)
            expect(upgraded.sqlite.prepare(`SELECT * FROM ${table}`).all()).toEqual(
              // 0011 adds the coordinator link to every session; 0013 marks existing runs managed.
              table === 'sessions'
                ? rows.map((row) => ({ ...(row as object), parent_session_id: null }))
                : table === 'runs'
                  ? rows.map((row) => ({ ...(row as object), kind: 'managed' }))
                  : rows,
            );
          expect(
            upgraded.sqlite
              .prepare(
                "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('index','trigger') AND tbl_name NOT IN ('chat_conversations','chat_messages','managed_runs','agent_sessions','agent_items','agent_tasks','agent_task_attempts','agent_messages','agent_configs','project_agent_settings','project_agent_members','agent_teams','agent_team_members','agent_plans','project_memories','agent_summaries','live_runs','live_commands','live_tool_calls','app_settings','mail_accounts','mail_messages','mail_uploads','agent_token_usage','agent_task_outcomes','agent_session_outcomes','review_passes','review_proposals','eval_cases','eval_runs','eval_trials') AND name!='one_active_run_per_project' ORDER BY name",
              )
              .all(),
            // 0013 narrows the managed-run slot to managed runs; checked separately below.
          ).toEqual(
            (schemaBefore as { name: string }[]).filter(
              (item) => item.name !== 'one_active_run_per_project',
            ),
          );
          expect(
            upgraded.sqlite
              .prepare("SELECT sql FROM sqlite_master WHERE name='one_active_run_per_project'")
              .get(),
          ).toEqual({ sql: expect.stringContaining("AND kind='managed'") });
          expect(() => upgraded.sqlite.prepare('DELETE FROM projects').run()).toThrow(
            'project guarded',
          );
          expect(() =>
            upgraded.sqlite
              .prepare(
                "INSERT INTO runs(id,session_id,project_id,runtime,status,created_at) VALUES ('conflict','preserved-session','preserved-project','claude','created',?)",
              )
              .run(clock.toISOString()),
          ).toThrow('UNIQUE');
          expect(() =>
            upgraded.sqlite
              .prepare(
                "INSERT INTO sessions (id,project_id,title,created_at) VALUES ('orphan','missing','Orphan',?)",
              )
              .run(clock.toISOString()),
          ).toThrow('FOREIGN KEY');
          if (count === 4) {
            expect(upgraded.state().approvals[0]).toMatchObject({
              status: 'approved',
              consumedAt: null,
            });
            expect(
              upgraded.consumeApproval('migration-test-token', {
                requestId: 'request',
                fingerprint: 'a'.repeat(64),
              }).status,
            ).toBe('consumed');
          }
          await upgraded.createProject({ name: 'Unattached', instructions: 'DB only' });
          const after = upgraded.state();
          const reopened = new Store(filename);
          try {
            expect(reopened.state()).toEqual(after);
          } finally {
            reopened.close();
          }
          return;
        }
        if (count >= 2) {
          expect(upgraded.ingestEvent(legacy)).toEqual({ duplicate: true });
          expect(
            upgraded.ingestRunnerMessage({
              runId: legacy.runId,
              incarnationId: legacy.incarnationId,
              sequence: 1,
              type: 'event',
              event: { kind: legacy.kind, data: legacy.data },
            }).duplicate,
          ).toBe(true);
          expect(upgraded.state().runs[0]?.status).toBe('running');
        } else expect(upgraded.sqlite.prepare('SELECT * FROM runner_events').all()).toEqual([]);
        expect(upgraded.sqlite.prepare('SELECT * FROM runner_credentials').all()).toEqual([]);
      } finally {
        upgraded.close();
      }
    },
  );
  it('stores optional project settings in the DB, bounds instructions, and guards directory reattachment', async () => {
    const project = await store.createProject({
      name: 'Container',
      instructions: 'Exact\n<script>text</script>',
    });
    expect(project).toMatchObject({ path: null, instructions: 'Exact\n<script>text</script>' });
    const session = store.createSession({ projectId: project.id, title: 'New session' });
    await store.updateProject(project.id, { path: directory, instructions: 'Updated' });
    const run = store.createRun({ sessionId: session.id, runtime: 'claude' });
    await expect(store.updateProject(project.id, { path: null, instructions: '' })).rejects.toThrow(
      'active run',
    );
    await store.updateProject(project.id, { instructions: 'Instructions only' });
    expect(store.state().projects[0]?.path).toBe(directory);
    store.cancelRun(run.id);
    expect(await store.updateProject(project.id, { path: null, instructions: '' })).toMatchObject({
      path: null,
      instructions: '',
    });
    const before = store.state();
    for (const input of [
      { instructions: 'x'.repeat(8001) },
      { path: 'relative', instructions: '' },
      { path: join(directory, 'missing'), instructions: '' },
      { instructions: '', authority: true },
    ])
      await expect(store.updateProject(project.id, input)).rejects.toThrow();
    await expect(
      store.createProject({ name: 'Too long', instructions: 'x'.repeat(8001) }),
    ).rejects.toThrow();
    await expect(store.updateProject(randomUUID(), { instructions: '' })).rejects.toThrow(
      'Project not found',
    );
    expect(store.state()).toEqual(before);
    expect(
      before.activity
        .filter((event) => event.type.startsWith('project.'))
        .every((event) => JSON.stringify(event.data) === JSON.stringify({ projectId: project.id })),
    ).toBe(true);
  });
  it('retains a missing attachment for instructions-only edits, including an explicitly unchanged path', async () => {
    const path = join(directory, 'attachment');
    await mkdir(path);
    const project = await store.createProject({ name: 'Moved directory', path });
    await rm(path, { recursive: true });
    expect(await store.updateProject(project.id, { instructions: 'Omitted path' })).toMatchObject({
      path,
      instructions: 'Omitted path',
    });
    expect(
      await store.updateProject(project.id, { path, instructions: 'Unchanged path' }),
    ).toMatchObject({ path, instructions: 'Unchanged path' });
    await expect(
      store.updateProject(project.id, {
        path: join(directory, 'other-missing'),
        instructions: 'Invalid attachment',
      }),
    ).rejects.toThrow('existing absolute directory');
    expect(store.state().projects[0]).toMatchObject({ path, instructions: 'Unchanged path' });
  });
  it('validates projects, sessions and runs without requiring Git', async () => {
    await expect(store.createProject({ name: '', path: directory })).rejects.toThrow();
    await expect(store.createProject({ name: 'a', path: '.' })).rejects.toThrow(
      'absolute directory',
    );
    await expect(
      store.createProject({ name: 'a', path: join(directory, 'missing') }),
    ).rejects.toThrow();
    expect(() => store.createSession({ projectId: randomUUID(), title: 'a' })).toThrow(
      'Project not found',
    );
    expect(() => store.createRun({ sessionId: randomUUID(), runtime: 'claude' })).toThrow(
      'Session not found',
    );
    const { run } = await setup();
    expect(run).toMatchObject({ status: 'created', incarnationId: null });
    expect(() => store.createRun({ sessionId: run.sessionId, runtime: 'unknown' })).toThrow();
    expect(store.markRuntimeUnavailable(run.id).status).toBe('runtimeUnavailable');
    expect(store.createRun({ sessionId: run.sessionId, runtime: 'codex' }).status).toBe('created');
  });
  it('enforces one nonterminal run per project across sessions and connections', async () => {
    const { project, run } = await setup();
    const secondSession = store.createSession({ projectId: project.id, title: 'Second' });
    const other = new Store(join(directory, 'state.sqlite'));
    const before = store.state();
    try {
      expect(() => other.createRun({ sessionId: secondSession.id, runtime: 'codex' })).toThrow(
        'active run',
      );
    } finally {
      other.close();
    }
    expect(store.state()).toEqual(before);
    const incarnationId = randomUUID();
    store.registerIncarnation(run.id, incarnationId);
    store.cancelRun(run.id);
    expect(() => store.createRun({ sessionId: secondSession.id, runtime: 'codex' })).toThrow();
    store.confirmCancellation(run.id, incarnationId);
    expect(store.createRun({ sessionId: secondSession.id, runtime: 'codex' }).status).toBe(
      'created',
    );
    expect(() =>
      store.sqlite
        .prepare(
          'INSERT INTO runs(id,session_id,project_id,runtime,status,created_at) VALUES (?,?,?,?,?,?)',
        )
        .run(randomUUID(), secondSession.id, project.id, 'claude', 'created', clock.toISOString()),
    ).toThrow('UNIQUE');
  });
  it('binds exact approval requests, rejects mismatches and conflicting decisions, makes same decisions idempotent', async () => {
    const { run, incarnationId } = await active();
    const request = approval(run.id, incarnationId);
    expect(approval(run.id, incarnationId)).toEqual(request);
    expect(request.fingerprint).toBe(fingerprintOperation(request.operation));
    expect(fingerprintOperation({ b: 1, a: 2 })).toBe(fingerprintOperation({ a: 2, b: 1 }));
    expect(() => fingerprintOperation({ value: Number.NaN })).toThrow();
    expect(() => fingerprintOperation({ value: undefined })).toThrow();
    const decision = {
      runId: run.id,
      incarnationId,
      fingerprint: request.fingerprint,
      decision: 'approve',
    };
    const before = store.state().activity.length;
    for (const wrong of [
      { ...decision, runId: randomUUID() },
      { ...decision, incarnationId: randomUUID() },
      { ...decision, fingerprint: 'wrong' },
    ])
      expect(() => store.decideApproval(request.id, wrong)).toThrow('mismatch');
    expect(store.state().activity.length).toBe(before);
    expect(store.decideApproval(request.id, decision).status).toBe('approved');
    expect(store.decideApproval(request.id, decision).status).toBe('approved');
    expect(store.state().activity.length).toBe(before + 1);
    expect(() => store.decideApproval(request.id, { ...decision, decision: 'deny' })).toThrow();
    expect(() =>
      store.createApproval({
        runId: run.id,
        incarnationId,
        requestId: request.requestId,
        operation: request.operation,
        expiresAt: '2026-10-24T12:03:00.000Z',
      }),
    ).toThrow('conflicts');
  });
  it('deduplicates stable request IDs, never repeated operations, including after reopen', async () => {
    const { run, incarnationId } = await active();
    const first = approval(run.id, incarnationId);
    store.decideApproval(first.id, {
      runId: run.id,
      incarnationId,
      fingerprint: first.fingerprint,
      decision: 'approve',
    });
    const input = {
      runId: run.id,
      incarnationId,
      requestId: 'request-2',
      operation: first.operation,
      expiresAt: first.expiresAt,
    };
    const second = store.createApproval(input);
    expect(second.id).not.toBe(first.id);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.status).toBe('pending');
    const before = store.state();
    store.close();
    store = new Store(join(directory, 'state.sqlite'), () => clock);
    expect(store.createApproval(input)).toEqual(second);
    expect(approval(run.id, incarnationId)).toMatchObject({ id: first.id, status: 'approved' });
    expect(() =>
      store.createApproval({ ...input, operation: { ...first.operation, tool: 'delete' } }),
    ).toThrow('conflicts');
    expect(() => store.createApproval({ ...input, expiresAt: '2026-10-24T12:02:00.000Z' })).toThrow(
      'conflicts',
    );
    expect(() => store.createApproval({ ...input, requestId: '' })).toThrow();
    expect(() => store.createApproval({ ...input, requestId: 'x'.repeat(201) })).toThrow();
    expect(store.state()).toEqual(before);
    const third = store.createApproval({ ...input, requestId: 'request-3' });
    expect(third).toMatchObject({ status: 'pending', fingerprint: first.fingerprint });
    expect(third.id).not.toBe(second.id);
    store.decideApproval(first.id, {
      runId: run.id,
      incarnationId,
      fingerprint: first.fingerprint,
      decision: 'approve',
    });
    expect(store.state().approvals.filter((request) => request.status === 'pending')).toHaveLength(
      2,
    );
    clock = new Date(second.expiresAt);
    expect(store.createApproval(input)).toEqual(second);
    expect(() => store.createApproval({ ...input, requestId: 'expired-new-request' })).toThrow(
      'future expiry',
    );
    expect(() =>
      store.decideApproval(second.id, {
        runId: run.id,
        incarnationId,
        fingerprint: second.fingerprint,
        decision: 'approve',
      }),
    ).toThrow('expired');
  });
  it.each([
    ['approve', 'expiry'],
    ['deny', 'expiry'],
    ['approve', 'completion'],
    ['deny', 'completion'],
    ['approve', 'replacement'],
    ['deny', 'replacement'],
  ] as const)(
    'preserves a committed %s decision when retrying after %s and reopen',
    async (choice, change) => {
      const { run, incarnationId } = await active();
      const request = approval(run.id, incarnationId);
      const decision = {
        runId: run.id,
        incarnationId,
        fingerprint: request.fingerprint,
        decision: choice,
      };
      store.decideApproval(request.id, decision);
      if (change === 'expiry') clock = new Date(request.expiresAt);
      else if (change === 'replacement') store.registerIncarnation(run.id, randomUUID());
      else
        store.ingestEvent({
          runId: run.id,
          incarnationId,
          sequence: 1,
          kind: 'completed',
          data: {},
        });
      const before = store.state();
      store.close();
      store = new Store(join(directory, 'state.sqlite'), () => clock);
      expect(() => store.decideApproval(request.id, decision)).toThrow();
      expect(store.state()).toEqual(before);
      expect(store.state().approvals[0]?.status).toBe(choice === 'approve' ? 'approved' : 'denied');
    },
  );
  it('records unavailable public attempts atomically and frees the project slot', async () => {
    const { session, run } = await setup();
    store.markRuntimeUnavailable(run.id);
    const before = store.state();
    store.sqlite.exec(
      "CREATE TRIGGER reject_unavailable BEFORE INSERT ON activity WHEN NEW.type='run.runtimeUnavailable' BEGIN SELECT RAISE(ABORT, 'unavailable recording failed'); END",
    );
    expect(() => store.createUnavailableRun({ sessionId: session.id, runtime: 'codex' })).toThrow();
    expect(store.state()).toEqual(before);
    store.sqlite.exec('DROP TRIGGER reject_unavailable');
    const result = store.createUnavailableRun({ sessionId: session.id, runtime: 'codex' });
    expect(result).toMatchObject({ status: 'runtimeUnavailable', incarnationId: null });
    expect(
      store
        .state()
        .activity.slice(-2)
        .map((event) => event.type),
    ).toEqual(['run.created', 'run.runtimeUnavailable']);
    expect(store.createRun({ sessionId: session.id, runtime: 'claude' }).status).toBe('created');
  });
  it('completes cancellation locally only when no incarnation was ever launched', async () => {
    const { run, session } = await setup();
    expect(store.cancelRun(run.id).status).toBe('cancelled');
    expect(store.cancelRun(run.id).status).toBe('cancelled');
    expect(
      store
        .state()
        .activity.slice(-2)
        .map((event) => event.type),
    ).toEqual(['run.cancelRequested', 'run.cancelled']);
    expect(store.createRun({ sessionId: session.id, runtime: 'claude' }).status).toBe('created');
  });
  it('rejects forbidden JSON keys before normalization without any activity or sequence effects', async () => {
    const { run, incarnationId } = await active();
    const before = store.state();
    for (const source of [
      '{"__proto__":{"tool":"hidden"}}',
      '{"nested":{"__proto__":1}}',
      '{"items":[{"nested":[{"__proto__":null}]}]}',
    ]) {
      const operation = JSON.parse(source) as Record<string, unknown>;
      expect(() => fingerprintOperation(operation)).toThrow('Forbidden JSON key');
      expect(() =>
        store.createApproval({
          runId: run.id,
          incarnationId,
          requestId: 'unsafe',
          operation,
          expiresAt: '2026-10-24T12:01:00.000Z',
        }),
      ).toThrow('Forbidden JSON key');
      expect(() =>
        store.ingestEvent({
          runId: run.id,
          incarnationId,
          sequence: 1,
          kind: 'progress',
          data: operation,
        }),
      ).toThrow('Forbidden JSON key');
    }
    const root = JSON.parse(
      `{"runId":"${run.id}","incarnationId":"${incarnationId}","sequence":1,"kind":"progress","data":{},"__proto__":{}}`,
    ) as unknown;
    expect(() => store.ingestEvent(root)).toThrow('Forbidden JSON key');
    expect(store.state()).toEqual(before);
    expect(
      store.ingestEvent({ runId: run.id, incarnationId, sequence: 1, kind: 'progress', data: {} }),
    ).toEqual({ duplicate: false });
  });
  it('expires requests and invalidates pending approvals on incarnation replacement', async () => {
    const { run, incarnationId } = await active();
    const request = approval(run.id, incarnationId);
    clock = new Date(request.expiresAt);
    const decision = {
      runId: run.id,
      incarnationId,
      fingerprint: request.fingerprint,
      decision: 'deny',
    };
    expect(() => store.decideApproval(request.id, decision)).toThrow('expired');
    clock = new Date('2026-10-24T12:00:00.000Z');
    const next = randomUUID();
    store.registerIncarnation(run.id, next);
    expect(store.state().approvals[0]?.status).toBe('invalidated');
    expect(() => store.decideApproval(request.id, decision)).toThrow();
    expect(() => approval(run.id, incarnationId)).toThrow();
    const fresh = approval(run.id, next);
    expect(
      store.decideApproval(fresh.id, {
        ...decision,
        incarnationId: next,
        fingerprint: fresh.fingerprint,
      }).status,
    ).toBe('denied');
    expect(store.registerIncarnation(run.id, next).incarnationId).toBe(next);
    expect(() => store.registerIncarnation(run.id, incarnationId)).toThrow('already used');
  });
  it('deduplicates exact ordered deliveries, rejects gaps/conflicts, unknown kinds and oversized events atomically', async () => {
    const { run, incarnationId } = await active();
    const event = {
      runId: run.id,
      incarnationId,
      sequence: 1,
      kind: 'progress',
      data: { value: 1 },
    };
    const before = store.state().activity.length;
    expect(() => store.ingestEvent({ ...event, sequence: 2 })).toThrow('gap');
    expect(() => store.ingestEvent({ ...event, kind: 'approval.decided' })).toThrow();
    expect(() => store.ingestEvent({ ...event, data: { text: 'x'.repeat(17000) } })).toThrow(
      'large',
    );
    expect(store.state().activity.length).toBe(before);
    expect(store.ingestEvent(event)).toEqual({ duplicate: false });
    expect(
      store.ingestEvent({
        data: { value: 1 },
        kind: 'progress',
        sequence: 1,
        incarnationId,
        runId: run.id,
      }),
    ).toEqual({ duplicate: true });
    expect(() => store.ingestEvent({ ...event, data: { value: 2 } })).toThrow('conflict');
    store.registerIncarnation(run.id, randomUUID());
    expect(store.ingestEvent(event)).toEqual({ duplicate: true });
    expect(() => store.ingestEvent({ ...event, sequence: 2 })).toThrow('Stale');
  });
  it('keeps cancellation pending until exact confirmation and never treats completion as cancellation', async () => {
    const { run, incarnationId } = await active();
    const request = approval(run.id, incarnationId);
    expect(store.cancelRun(run.id).status).toBe('cancelPending');
    expect(store.cancelRun(run.id).status).toBe('cancelPending');
    expect(store.state().approvals[0]?.status).toBe('invalidated');
    expect(() =>
      store.decideApproval(request.id, {
        runId: run.id,
        incarnationId,
        fingerprint: request.fingerprint,
        decision: 'approve',
      }),
    ).toThrow();
    expect(() => store.confirmCancellation(run.id, randomUUID())).toThrow();
    const event = {
      runId: run.id,
      incarnationId,
      sequence: 1,
      kind: 'cancellationConfirmed',
      data: {},
    };
    store.ingestEvent(event);
    expect(store.state().runs[0]?.status).toBe('cancelled');
    expect(store.ingestEvent(event)).toEqual({ duplicate: true });
    expect(store.confirmCancellation(run.id, incarnationId).status).toBe('cancelled');
  });
  it.each(['completed', 'failed'])(
    'persists immutable %s delivery racing cancellation and accepts next-sequence confirmation across reopen',
    async (kind) => {
      const { run, incarnationId } = await active();
      store.cancelRun(run.id);
      const event = {
        runId: run.id,
        incarnationId,
        sequence: 1,
        kind,
        data: { outcome: 'reported' },
      };
      expect(store.ingestEvent(event)).toEqual({ duplicate: false });
      expect(store.state().runs[0]?.status).toBe('cancelPending');
      expect(store.state().activity).toContainEqual(
        expect.objectContaining({
          type: 'run.cancellationRace',
          data: {
            incarnationId,
            sequence: 1,
            reportedStatus: kind,
            retainedStatus: 'cancelPending',
          },
        }),
      );
      store.close();
      store = new Store(join(directory, 'state.sqlite'), () => clock);
      expect(store.ingestEvent(event)).toEqual({ duplicate: true });
      const confirmation = {
        runId: run.id,
        incarnationId,
        sequence: 2,
        kind: 'cancellationConfirmed',
        data: {},
      };
      expect(store.ingestEvent(confirmation)).toEqual({ duplicate: false });
      expect(store.state().runs[0]?.status).toBe('cancelled');
      expect(store.ingestEvent(event)).toEqual({ duplicate: true });
      expect(store.ingestEvent(confirmation)).toEqual({ duplicate: true });
      expect(() => store.ingestEvent({ ...event, kind: 'cancellationConfirmed' })).toThrow(
        'conflict',
      );
    },
  );
  it('rolls back state, approval invalidation and sequence ingestion if activity cannot be persisted', async () => {
    const { run, incarnationId } = await active();
    approval(run.id, incarnationId);
    const before = store.state();
    store.sqlite.exec(
      "CREATE TRIGGER reject_activity BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT, 'disk failure simulation'); END",
    );
    const event = { runId: run.id, incarnationId, sequence: 1, kind: 'completed', data: {} };
    expect(() => store.ingestEvent(event)).toThrow('disk failure simulation');
    expect(store.state()).toEqual(before);
    store.sqlite.exec('DROP TRIGGER reject_activity');
    expect(store.ingestEvent(event)).toEqual({ duplicate: false });
    expect(store.state().runs[0]?.status).toBe('completed');
  });
  it.each(['completed', 'failed'])(
    'records %s and invalidates unresolved approvals',
    async (kind) => {
      const { run, incarnationId } = await active();
      approval(run.id, incarnationId);
      store.ingestEvent({ runId: run.id, incarnationId, sequence: 1, kind, data: {} });
      expect(store.state().runs[0]?.status).toBe(kind);
      expect(store.state().approvals[0]?.status).toBe('invalidated');
      expect(() => store.registerIncarnation(run.id)).toThrow();
    },
  );
  it('defaults appearance and persists a validated choice across reopen', () => {
    expect(store.appearance()).toEqual({ theme: 'zen', mode: 'system' });
    expect(store.setAppearance({ theme: 'space', mode: 'dark' })).toEqual({
      theme: 'space',
      mode: 'dark',
    });
    expect(() => store.setAppearance({ theme: 'neon', mode: 'dark' })).toThrow();
    store.close();
    store = new Store(join(directory, 'state.sqlite'), () => clock);
    expect(store.appearance()).toEqual({ theme: 'space', mode: 'dark' });
  });
  it('reads a stored legacy warm theme as zen and keeps the saved mode', () => {
    store.sqlite
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('appearance', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      )
      .run(JSON.stringify({ theme: 'warm', mode: 'dark' }), '2026-10-01T00:00:00.000Z');
    expect(store.appearance()).toEqual({ theme: 'zen', mode: 'dark' });
    // An older open tab that still posts warm is saved as zen.
    expect(store.setAppearance({ theme: 'warm', mode: 'light' })).toEqual({
      theme: 'zen',
      mode: 'light',
    });
  });
});
