import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Store } from '../src/index.js';

const migration = readFileSync(
  new URL('../migrations/0029_single_sessions_bare.sql', import.meta.url),
  'utf8',
);

it('moves single sessions off library agents, keeping model and effort, and leaves others', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aiws-bare-'));
  const store = new Store(join(directory, 'state.sqlite'));
  try {
    const project = await store.createProject({ name: 'Repo', path: null });
    const agent = {
      configId: 'curie',
      name: 'Curie',
      sha256: 'abc',
      runtime: 'codex' as const,
      model: 'gpt-x',
      effort: 'low',
      role: 'implementer' as const,
    };
    store.sqlite.exec(
      "INSERT INTO agent_configs (id, name, runtime, status, created_at, updated_at) VALUES ('curie', 'Curie', 'codex', 'ok', '2026-01-01', '2026-01-01')",
    );
    const single = store.createSession({ projectId: project.id, title: 'Solo' });
    store.agent.prepare(single.id, { configId: 'curie', runtime: 'codex' });
    store.agent.snapshotAgent(single.id, agent, 'Agent prompt.');
    const worker = store.createSession({ projectId: project.id, title: 'Worker' });
    store.agent.prepare(worker.id, { role: 'worker', configId: 'curie', runtime: 'codex' });
    store.agent.snapshotAgent(worker.id, agent, 'Agent prompt.');

    store.sqlite.exec(migration);

    expect(store.agent.session(single.id)).toMatchObject({
      configId: null,
      runtime: 'codex',
      agent: { configId: '', name: '', sha256: null, model: 'gpt-x', effort: 'low' },
    });
    expect(store.agent.instructions(single.id)).toBeNull();
    expect(store.agent.session(worker.id)).toMatchObject({ configId: 'curie', agent });
    expect(store.agent.instructions(worker.id)).toBe('Agent prompt.');
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
