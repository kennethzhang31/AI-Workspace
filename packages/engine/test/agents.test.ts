import { mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import type { OrchestrationSnapshot } from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentLibrary, parseAgentFile, serializeAgentFile, slugify } from '../src/agents.js';

const file = (front: string, prompt = 'Do the work.') => `---\n${front}\n---\n${prompt}\n`;

describe('agent files', () => {
  it('parses a good file and round-trips what the app writes', () => {
    const parsed = parseAgentFile(
      file(
        'name: Codex implementer\ndescription: Implements one change.\nruntime: codex # codex | claude\nmodel: ""\neffort: high',
        'You implement exactly the task you are given.\n\nRun the tests.',
      ),
    );
    expect(parsed).toEqual({
      ok: true,
      fields: {
        name: 'Codex implementer',
        description: 'Implements one change.',
        runtime: 'codex',
        model: '',
        effort: 'high',
      },
      prompt: 'You implement exactly the task you are given.\n\nRun the tests.',
    });
    const values = {
      name: 'Odd: "name" # here',
      description: 'Line one\nline two',
      runtime: 'claude' as const,
      model: 'claude-opus-5-5',
      effort: '' as const,
      prompt: '---\nnot fields\n',
    };
    const again = parseAgentFile(serializeAgentFile(values));
    expect(again).toEqual({
      ok: true,
      fields: { ...values, prompt: undefined },
      prompt: '---\nnot fields',
    });
    expect(parseAgentFile('---\nname: x\nruntime: claude\n---\n')).toMatchObject({
      ok: true,
      prompt: '',
    });
  });

  it('rejects each invalid field, unknown keys and oversized prompts', () => {
    const cases: [string, string][] = [
      ['runtime: codex', 'name'],
      [`name: ${'x'.repeat(81)}\nruntime: codex`, 'name'],
      [`name: x\nruntime: codex\ndescription: ${'d'.repeat(501)}`, 'description'],
      ['name: x', 'runtime'],
      ['name: x\nruntime: gemini', 'runtime'],
      ['name: x\nruntime: codex\nmodel: bad model', 'model'],
      ['name: x\nruntime: codex\neffort: extreme', 'effort'],
      ['name: x\nruntime: codex\ntools: [Bash]', 'Unknown field: tools'],
      ['name: x\nruntime: codex\npermission: auto', 'Unknown field: permission'],
      ['name: x\nname: y\nruntime: codex', 'Invalid YAML'],
      ['name: 42\nruntime: codex', 'name'],
      ['- a\n- b', 'key: value'],
    ];
    for (const [front, error] of cases) {
      const parsed = parseAgentFile(file(front));
      expect(parsed.ok, front).toBe(false);
      expect(!parsed.ok && parsed.error, front).toContain(error);
    }
    expect(parseAgentFile('name: x\nruntime: codex\n')).toMatchObject({ ok: false });
    const big = parseAgentFile(file('name: x\nruntime: codex', 'p'.repeat(32 * 1024 + 1)));
    expect(big).toMatchObject({ ok: false, error: expect.stringContaining('32 KB') });
  });

  it('makes readable IDs', () => {
    expect(slugify('Codex implementer')).toBe('codex-implementer');
    expect(slugify('Claude Code · default model')).toBe('claude-code-default-model');
    expect(slugify('Évaluer   les PRs!')).toBe('evaluer-les-prs');
    expect(slugify('···')).toBe('agent');
  });
});

describe('agent library', () => {
  let directory: string;
  let agents: string;
  let store: Store;
  let library: ReturnType<typeof createAgentLibrary>;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-agents-'));
    agents = join(directory, 'agents');
    store = new Store(join(directory, 'workspace.sqlite'));
    library = createAgentLibrary({ store, directory: agents, watch: false });
  });
  afterEach(async () => {
    library.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const ids = () => store.orchestration.configs().map((config) => [config.id, config.status]);

  it('writes the seeded configs to files on first start and re-keys every reference', async () => {
    const project = await store.createProject({ name: 'Repo', path: directory });
    const legacy = '00000000-0000-4000-8000-0000000000aa';
    store.sqlite
      .prepare(
        "INSERT INTO agent_configs (id, name, runtime, model, effort, created_at, updated_at) VALUES (?, 'Claude Opus · high', 'claude', 'claude-opus-5-5', 'high', 'x', 'x')",
      )
      .run(legacy);
    store.orchestration.saveProjectSettings(project.id, {
      coordinator: { configId: legacy, note: 'Lead' },
      workers: [{ configId: '00000000-0000-4000-8000-000000000001', note: '' }],
      defaultWorkerConfigId: '00000000-0000-4000-8000-000000000001',
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    });
    const session = store.createSession({ projectId: project.id, title: 'Coordinate' });
    const snapshot: OrchestrationSnapshot = {
      workerConfigIds: ['00000000-0000-4000-8000-000000000001', legacy],
      defaultWorkerConfigId: legacy,
      workerNotes: { [legacy]: 'note' },
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    };
    store.agent.prepare(session.id, {
      role: 'coordinator',
      configId: legacy,
      runtime: 'claude',
      orchestration: snapshot,
    });
    const task = store.orchestration.createTask({
      coordinatorSessionId: session.id,
      configId: legacy,
      runtime: 'claude',
      permission: 'ask',
      title: 'T',
      spec: 'S',
      caps: snapshot,
    });

    library.init();
    expect((await readdir(agents)).sort()).toEqual([
      'claude-code.md',
      'claude-opus-high.md',
      'codex.md',
    ]);
    expect((await stat(join(agents, 'codex.md'))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(agents, 'claude-opus-high.md'), 'utf8')).toBe(
      '---\nname: Claude Opus · high\ndescription: ""\nruntime: claude\nmodel: claude-opus-5-5\neffort: high\n---\n',
    );
    expect(ids()).toEqual([
      ['claude-code', 'ok'],
      ['claude-opus-high', 'ok'],
      ['codex', 'ok'],
    ]);
    expect(store.orchestration.projectSettings(project.id)).toMatchObject({
      coordinator: { configId: 'claude-opus-high', note: 'Lead' },
      workers: [{ configId: 'codex', note: '' }],
      defaultWorkerConfigId: 'codex',
    });
    expect(store.agent.session(session.id)).toMatchObject({
      configId: 'claude-opus-high',
      orchestration: {
        workerConfigIds: ['codex', 'claude-opus-high'],
        defaultWorkerConfigId: 'claude-opus-high',
        workerNotes: { 'claude-opus-high': 'note' },
      },
    });
    expect(store.orchestration.task(task.id).configId).toBe('claude-opus-high');
    expect(store.sqlite.pragma('foreign_key_check')).toEqual([]);
    // A second start changes nothing.
    library.init();
    expect((await readdir(agents)).length).toBe(3);
  });

  it('indexes added, edited, invalid and deleted files', async () => {
    library.init();
    await writeFile(join(agents, 'reviewer.md'), file('name: Reviewer\nruntime: claude'));
    await writeFile(join(agents, 'Bad Name.md'), file('name: Ignored\nruntime: claude'));
    await writeFile(join(agents, 'notes.txt'), 'not an agent');
    library.scan();
    expect(store.orchestration.config('reviewer')).toMatchObject({
      name: 'Reviewer',
      status: 'ok',
      prompt: 'Do the work.',
    });
    expect(ids().map(([id]) => id)).not.toContain('bad-name');
    await writeFile(
      join(agents, 'reviewer.md'),
      file('name: Reviewer\nruntime: claude\nmodel: m1', 'New prompt'),
    );
    library.scan();
    expect(store.orchestration.config('reviewer')).toMatchObject({
      model: 'm1',
      prompt: 'New prompt',
    });
    await writeFile(
      join(agents, 'reviewer.md'),
      file('name: Reviewer\nruntime: claude\ncolor: red'),
    );
    await writeFile(join(agents, 'twin.md'), file('name: reviewer\nruntime: codex'));
    await symlink(join(agents, 'codex.md'), join(agents, 'link.md'));
    library.scan();
    expect(store.orchestration.config('reviewer')).toMatchObject({
      status: 'invalid',
      error: 'Unknown field: color',
      name: 'Reviewer',
    });
    expect(() => store.orchestration.usableConfig('reviewer')).toThrow('invalid');
    expect(store.orchestration.config('link')).toMatchObject({
      status: 'invalid',
      error: expect.stringContaining('regular files'),
    });
    // With the original broken, its twin's name no longer clashes.
    expect(store.orchestration.config('twin').status).toBe('ok');
    await unlink(join(agents, 'twin.md'));
    library.scan();
    expect(ids().map(([id]) => id)).not.toContain('twin');
  });

  it('keeps a deleted file as missing while sessions refer to it', async () => {
    library.init();
    const project = await store.createProject({ name: 'Repo', path: directory });
    const session = store.createSession({ projectId: project.id, title: 'Solo' });
    store.agent.prepare(session.id, { configId: 'codex', runtime: 'codex' });
    await unlink(join(agents, 'codex.md'));
    library.scan();
    expect(store.orchestration.config('codex')).toMatchObject({
      status: 'missing',
      name: 'Codex · default model',
    });
    expect(() => store.orchestration.usableConfig('codex')).toThrow('removed');
    await writeFile(join(agents, 'codex.md'), file('name: Codex\nruntime: codex'));
    library.scan();
    expect(store.orchestration.config('codex').status).toBe('ok');
  });

  it('saves atomically and refuses a save from a stale hash', async () => {
    library.init();
    const created = library.create({ name: 'Codex implementer', runtime: 'codex', prompt: 'One' });
    expect(created).toMatchObject({ id: 'codex-implementer', status: 'ok', prompt: 'One' });
    const second = library.create({ name: 'Codex implementer 2', runtime: 'codex' });
    expect(second.id).toBe('codex-implementer-2');
    expect(() => library.create({ name: 'CODEX IMPLEMENTER', runtime: 'codex' })).toThrow(
      'already exists',
    );
    const renamed = library.update(created.id, {
      sha256: created.sha256 ?? '',
      name: 'Implementer',
      prompt: 'Two',
    });
    expect(renamed).toMatchObject({ id: 'codex-implementer', name: 'Implementer', prompt: 'Two' });
    expect(() =>
      library.update(created.id, { sha256: created.sha256 ?? '', prompt: 'Lost' }),
    ).toThrow('changed on disk');
    // An external edit is picked up by the refused save and never overwritten.
    await writeFile(
      join(agents, 'codex-implementer.md'),
      file('name: Implementer\nruntime: codex', 'Edited by hand'),
    );
    expect(() =>
      library.update(created.id, { sha256: renamed.sha256 ?? '', prompt: 'Mine' }),
    ).toThrow('changed on disk');
    expect(library.get(created.id).prompt).toBe('Edited by hand');
    expect((await readdir(agents)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    // Fixing an invalid file through the form.
    await writeFile(join(agents, 'broken.md'), file('name: Broken\nruntime: codex\nextra: 1'));
    library.scan();
    const broken = library.get('broken');
    expect(broken.status).toBe('invalid');
    expect(
      library.update('broken', {
        sha256: broken.sha256 ?? '',
        name: 'Broken',
        runtime: 'codex',
      }).status,
    ).toBe('ok');
  });

  it('refuses to remove an agent on a team and to change the runtime of one in use', async () => {
    library.init();
    const project = await store.createProject({ name: 'Repo', path: directory });
    store.orchestration.saveProjectSettings(project.id, {
      coordinator: { configId: 'claude-code', note: '' },
      workers: [],
      defaultWorkerConfigId: null,
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    });
    expect(() => library.remove('claude-code')).toThrow('team of Repo');
    const session = store.createSession({ projectId: project.id, title: 'Solo' });
    store.agent.prepare(session.id, { configId: 'codex', runtime: 'codex' });
    const codex = library.get('codex');
    expect(() =>
      library.update('codex', { sha256: codex.sha256 ?? '', runtime: 'claude' }),
    ).toThrow('Sessions use this agent');
    library.remove('codex');
    expect(store.orchestration.config('codex').status).toBe('missing');
    await expect(stat(join(agents, 'codex.md'))).rejects.toThrow();
    // Unreferenced agents leave the index entirely.
    const spare = library.create({ name: 'Spare', runtime: 'claude' });
    library.remove(spare.id);
    expect(() => store.orchestration.config(spare.id)).toThrow('not found');
    // A broken team member may stay, but a new one must be usable.
    await writeFile(join(agents, 'claude-code.md'), file('name: x\nruntime: nope'));
    library.scan();
    const keep = {
      coordinator: { configId: 'claude-code', note: 'still here' },
      workers: [],
      defaultWorkerConfigId: null,
      permission: 'ask' as const,
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    };
    expect(store.orchestration.saveProjectSettings(project.id, keep).coordinator?.note).toBe(
      'still here',
    );
    expect(() =>
      store.orchestration.saveProjectSettings(project.id, {
        ...keep,
        workers: [{ configId: 'codex', note: '' }],
      }),
    ).toThrow('removed');
  });
});
