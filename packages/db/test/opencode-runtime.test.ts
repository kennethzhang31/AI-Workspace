import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Store } from '../src/index.js';

let directory: string;
let store: Store;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aiws-opencode-db-'));
  store = new Store(join(directory, 'state.sqlite'));
});
afterEach(async () => {
  store.close();
  await rm(directory, { recursive: true, force: true });
});

it('stores OpenCode agent sessions and runner units, and keeps migrated rows and references intact', async () => {
  const project = await store.createProject({ name: 'Repo', path: directory });
  const created = store.createSession({ projectId: project.id, title: 'S' });
  store.agent.beginTurn(created.id, { text: 'go', runtime: 'opencode', permission: 'ask' });
  expect(store.agent.session(created.id).runtime).toBe('opencode');
  expect(
    store.sqlite.prepare('SELECT runtime FROM agent_sessions WHERE session_id=?').get(created.id),
  ).toEqual({ runtime: 'opencode' });
  // A runner unit can host an OpenCode session; other runtimes are still rejected.
  const run = store.createLiveRun({ sessionId: created.id, runtime: 'opencode', cwd: directory });
  expect(run.runtime).toBe('opencode');
  expect(store.activeLiveRun(created.id)?.runtime).toBe('opencode');
  expect(() =>
    store.sqlite
      .prepare(
        "INSERT INTO runs(id,session_id,project_id,runtime,status,created_at) VALUES ('r',?,?,'other','created','2026-11-01T00:00:00.000Z')",
      )
      .run(created.id, project.id),
  ).toThrow();
  // A managed text task can never be OpenCode.
  expect(() =>
    store.sqlite
      .prepare(
        "INSERT INTO runs(id,session_id,project_id,runtime,status,created_at,kind) VALUES ('m',?,?,'opencode','created','2026-11-01T00:00:00.000Z','managed')",
      )
      .run(created.id, project.id),
  ).toThrow(/run_managed_runtime/);
  expect(store.sqlite.pragma('foreign_key_check')).toEqual([]);
});

it('accepts OpenCode agent configs and review settings, and still rejects unknown runtimes', () => {
  const now = '2026-11-01T00:00:00.000Z';
  store.sqlite
    .prepare(
      "INSERT INTO agent_configs (id, name, runtime, created_at, updated_at) VALUES ('oc', 'OpenCode', 'opencode', ?, ?)",
    )
    .run(now, now);
  expect(store.sqlite.prepare("SELECT runtime FROM agent_configs WHERE id='oc'").get()).toEqual({
    runtime: 'opencode',
  });
  expect(() =>
    store.sqlite
      .prepare(
        "INSERT INTO agent_configs (id, name, runtime, created_at, updated_at) VALUES ('x', 'X', 'other', ?, ?)",
      )
      .run(now, now),
  ).toThrow();
  // The seeded Codex and Claude Code configs survive the rebuild.
  expect(
    store.sqlite
      .prepare("SELECT id FROM agent_configs WHERE runtime IN ('codex','claude') ORDER BY id")
      .all(),
  ).toHaveLength(2);
  expect(store.sqlite.pragma('foreign_key_check')).toEqual([]);
});
