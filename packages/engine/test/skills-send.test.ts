import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import type {
  LiveAgent,
  LiveRuntimeStatus,
  LiveTurnOptions,
  LiveTurnResult,
} from '@ai-workspace/runtimes';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AgentHooks, createAgentHost } from '../src/agent.js';
import { createApp } from '../src/index.js';
import { listSkills, type SkillEnvironment } from '../src/skills.js';

const available: LiveRuntimeStatus[] = [
  { runtime: 'codex', available: true, version: '1', detail: 'Signed in' },
  { runtime: 'claude', available: true, version: '2', detail: 'Signed in' },
];
const skillText = (name: string, extra = '') =>
  `---\nname: ${name}\ndescription: Does ${name}.\n${extra}---\nBody.\n`;

describe('picked skills on the send path', () => {
  let base: string;
  let home: string;
  let project: string;
  let store: Store;
  let host: ReturnType<typeof createAgentHost>;
  let app: ReturnType<typeof createApp>;
  let turns: LiveTurnOptions[];
  let script: (turn: LiveTurnOptions) => Promise<LiveTurnResult>;
  let environment: SkillEnvironment;
  /** Counts the skill folder reads: each scan reads the home directory once. */
  let scans = 0;

  const request = (path: string, body?: unknown) =>
    app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Host: 'localhost',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(check()).toBe(true);
  };
  const install = async (root: string, name: string, text = skillText(name)) => {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, 'SKILL.md'), text);
  };
  /** The pick a composer would send: the list the session's own folder shows. */
  const pick = async (
    name: string,
    runtime: 'codex' | 'claude' | 'opencode',
    scope: 'personal' | 'project' = 'personal',
    sessionId?: string,
  ) => {
    const found = (
      await listSkills({
        environment,
        projectDirectory: sessionId ? host.skillRoot(sessionId) : project,
      })
    ).find((entry) => entry.name === name && entry.runtime === runtime && entry.scope === scope);
    if (!found) throw new Error(`fixture ${name} missing`);
    return { installationId: found.id, contentHash: found.contentHash };
  };

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'aiws-skill-send-'));
    home = join(base, 'home');
    project = join(base, 'project');
    await mkdir(project, { recursive: true });
    environment = {
      get home() {
        scans += 1;
        return home;
      },
      env: {},
    };
    store = new Store(join(base, 'db.sqlite'));
    turns = [];
    script = async () => ({ status: 'completed', error: null });
    const fake = (): LiveAgent => ({
      turn: (options) => {
        turns.push(options);
        return script(options);
      },
      close: async () => {},
    });
    host = createAgentHost({
      store,
      scratchRoot: join(base, 'scratch'),
      createAgent: fake,
      probe: async () => available,
      listModels: async () => ({ defaultModel: null, models: [] }),
      skills: environment,
      flushMs: 10,
    });
    app = createApp({ store, agentHost: host, skills: environment });
  });
  afterEach(async () => {
    await host.close();
    store.close();
    await rm(base, { recursive: true, force: true });
  });

  async function session() {
    const created = await store.createProject({ name: 'Lab', path: project, instructions: '' });
    return store.createSession({ projectId: created.id, title: 'New session' });
  }
  /** A built-in coordinator on a Git repository, as coordinated sessions require. */
  async function coordinator(runtime: 'claude' | 'codex' = 'claude') {
    execFileSync('git', ['init', '-q'], { cwd: project });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], {
      cwd: project,
    });
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'],
      {
        cwd: project,
      },
    );
    const created = await store.createProject({ name: 'Lab', path: project, instructions: '' });
    const started = await request(`/api/v1/projects/${created.id}/coordinated-sessions`, {
      text: 'Plan it',
      runtime,
    });
    expect(started.status).toBe(201);
    const id = ((await started.json()) as { session: { id: string } }).session.id;
    await until(() => store.agent.session(id).status === 'idle');
    return id;
  }

  /** Every refusal: the send throws, no turn starts, and the session stays idle with no items. */
  async function refused(sessionId: string, input: unknown, status: number) {
    const before = store.agent.items(sessionId).length;
    const turnsBefore = turns.length;
    // Every skill refusal carries the stable code the composer branches on.
    await expect(host.send(sessionId, input)).rejects.toMatchObject({ status, code: 'skill' });
    expect(turns).toHaveLength(turnsBefore);
    expect(store.agent.session(sessionId).status).toBe('idle');
    expect(store.agent.items(sessionId)).toHaveLength(before);
  }

  it('starts an ordinary turn with no skill key at all, and does no skill scan', async () => {
    const owned = await session();
    const scanned = scans;
    await host.send(owned.id, { text: 'hi', runtime: 'codex' });
    await until(() => turns.length === 1);
    expect('skill' in (turns[0] ?? {})).toBe(false);
    expect(scans).toBe(scanned);
  });

  it('runs a picked skill, persists it on the user item, and keeps the text unprefixed', async () => {
    await install(join(home, '.agents', 'skills'), 'deploy');
    const owned = await session();
    const choice = await pick('deploy', 'codex');
    await host.send(owned.id, { text: 'Ship the staging build', runtime: 'codex', skill: choice });
    await until(() => turns.length === 1);
    expect(turns[0]?.skill).toEqual({
      name: 'deploy',
      path: join(home, '.agents', 'skills', 'deploy', 'SKILL.md'),
    });
    expect(turns[0]?.text).toBe('Ship the staging build');
    const user = store.agent.items(owned.id).find((item) => item.kind === 'user');
    expect(user?.text).toBe('Ship the staging build');
    expect(user?.data).toEqual({
      skill: { id: choice.installationId, name: 'deploy', contentHash: choice.contentHash },
    });
  });

  it('refuses unknown, changed, invalid, ambiguous and mismatched skills with no turn begun', async () => {
    await install(join(home, '.agents', 'skills'), 'deploy');
    await install(join(home, '.agents', 'skills'), 'broken', '---\nname: broken\n---\n');
    await install(join(home, '.claude', 'skills'), 'twin');
    await install(join(project, '.claude', 'skills'), 'twin');
    await install(join(home, '.claude', 'skills'), 'claude-only');
    const owned = await session();
    const good = await pick('deploy', 'codex');
    await refused(
      owned.id,
      {
        text: 'x',
        runtime: 'codex',
        skill: { installationId: 'a'.repeat(64), contentHash: good.contentHash },
      },
      404,
    );
    await refused(
      owned.id,
      { text: 'x', runtime: 'codex', skill: { ...good, contentHash: 'b'.repeat(64) } },
      409,
    );
    // A changed skill whose old hash was picked: the list the person saw is out of date.
    await refused(
      owned.id,
      { text: 'x', runtime: 'codex', skill: await pick('broken', 'codex').catch(() => good) },
      400,
    );
    await refused(
      owned.id,
      {
        text: 'x',
        runtime: 'claude',
        skill: await pick('twin', 'claude', 'project').catch(() => good),
      },
      400,
    );
    await refused(
      owned.id,
      { text: 'x', runtime: 'codex', skill: await pick('claude-only', 'claude') },
      400,
    );
    await refused(owned.id, { text: 'x', runtime: 'claude', skill: good }, 400);
  });

  it('refuses a project Claude skill in a restricted session, and offers a personal one', async () => {
    await install(join(project, '.claude', 'skills'), 'local');
    await install(join(home, '.claude', 'skills'), 'shared');
    const id = await coordinator('claude');
    const turnsBefore = turns.length;
    await refused(
      id,
      { text: 'go', runtime: 'claude', skill: await pick('local', 'claude', 'project') },
      400,
    );
    await host.send(id, { text: 'go', runtime: 'claude', skill: await pick('shared', 'claude') });
    await until(() => turns.length === turnsBefore + 1);
    expect(turns[turnsBefore]?.skill?.name).toBe('shared');
  });

  it('shows a worktree the session runs in, not the project folder, and refuses a stale pick', async () => {
    // Codex project skills are offered in a coordinator; Claude project skills are not (restricted).
    await install(join(project, '.agents', 'skills'), 'local', skillText('local', 'x: 1\n'));
    const id = await coordinator('codex');
    // The worktree has the committed version; the project folder gets an uncommitted edit and a
    // skill that exists only there.
    await install(join(project, '.agents', 'skills'), 'local', skillText('local', 'x: 2\n'));
    await install(join(project, '.agents', 'skills'), 'only-here');
    const sessionList = (
      (await (await request(`/api/v1/skills?sessionId=${id}`)).json()) as {
        skills: { id: string; name: string; contentHash: string }[];
      }
    ).skills;
    expect(sessionList.map((entry) => entry.name)).toContain('local');
    expect(sessionList.map((entry) => entry.name)).not.toContain('only-here');
    const projectId = store.agent.context(id).projectId;
    const projectList = (
      (await (await request(`/api/v1/skills?projectId=${projectId}`)).json()) as {
        skills: { id: string; name: string; contentHash: string }[];
      }
    ).skills;
    const edited = projectList.find((entry) => entry.name === 'local');
    expect(projectList.some((entry) => entry.name === 'only-here')).toBe(true);
    const committed = sessionList.find((entry) => entry.name === 'local');
    expect(edited?.contentHash).not.toBe(committed?.contentHash);
    // The project folder's hash is stale in the session's folder: refused, not silently run.
    const choice = await pick('local', 'codex', 'project', id);
    await refused(
      id,
      {
        text: 'go',
        runtime: 'codex',
        skill: { ...choice, contentHash: edited?.contentHash ?? '' },
      },
      409,
    );
    // An id that is not in the session's folder is a 404, not a hash problem.
    await refused(
      id,
      {
        text: 'go',
        runtime: 'codex',
        skill: { installationId: 'd'.repeat(64), contentHash: 'c'.repeat(64) },
      },
      404,
    );
    const turnsBefore = turns.length;
    await host.send(id, { text: 'go', runtime: 'codex', skill: choice });
    await until(() => turns.length === turnsBefore + 1);
    expect(turns[turnsBefore]?.skill?.name).toBe('local');
  });

  it('leaves a built-in coordinator unchanged when a picked skill is refused before a runtime switch', async () => {
    await install(join(home, '.claude', 'skills'), 'claude-only');
    const id = await coordinator('claude');
    const before = store.agent.session(id);
    const items = store.agent.items(id).length;
    await refused(
      id,
      { text: 'switch', runtime: 'codex', skill: await pick('claude-only', 'claude') },
      400,
    );
    const after = store.agent.session(id);
    expect(after.runtime).toBe('claude');
    expect(after.threadId).toBe(before.threadId);
    expect(after.agent?.runtime).toBe('claude');
    expect(store.agent.items(id)).toHaveLength(items);
  });

  it('a refused turn is a refusal notice, not a failure, and the handover is kept for the next turn', async () => {
    await install(join(home, '.agents', 'skills'), 'deploy');
    const id = await coordinator('claude');
    const hooks: AgentHooks = {
      tools: () => undefined,
      instructions: () => undefined,
      note: () => undefined,
      maxWaitSec: 1,
      statusChanged: () => {},
      handover: () => 'HANDOVER',
      turnEnded: () => {},
    };
    host.setHooks(hooks);
    // A runtime switch leaves the coordinator without a native thread, so the next turn is rebuilt.
    await host.send(id, { text: 'switch', runtime: 'codex' });
    await until(() => store.agent.session(id).status === 'idle' && turns.length === 2);
    const outcomes: string[] = [];
    hooks.turnEnded = (_, outcome) => outcomes.push(outcome);
    script = async () => ({
      status: 'refused',
      error: 'Codex does not load the skill deploy from this folder. Nothing was sent.',
    });
    await host.send(id, {
      text: 'deploy it',
      runtime: 'codex',
      skill: await pick('deploy', 'codex'),
    });
    await until(() => outcomes.length === 1);
    expect(outcomes).toEqual(['refused']);
    expect(
      store.agent.items(id).find((item) => item.kind === 'notice' && item.status === 'failed')
        ?.text,
    ).toMatch(/Nothing was sent/);
    expect(store.agent.session(id).status).toBe('idle');
    script = async () => ({ status: 'completed', error: null });
    await host.send(id, { text: 'try again', runtime: 'codex' });
    await until(() => turns.length === 4);
    expect(turns[3]?.text).toBe('HANDOVER\n\ntry again');
  });

  /** Many folders make the scan long enough for work that starts during it to land inside it. */
  async function slowScan() {
    for (let i = 0; i < 200; i++) await install(join(home, '.agents', 'skills'), `filler-${i}`);
  }

  it('re-reads a coordinator after its skill check, so a turn that began during the check is not rewritten', async () => {
    await install(join(home, '.claude', 'skills'), 'deploy');
    await slowScan();
    const id = await coordinator('claude');
    const choice = await pick('deploy', 'claude');
    const modelBefore = store.agent.session(id).agent?.model ?? null;
    // The coordinator's next turn never ends, so it is running when the check finishes. The send
    // changes the model, which the built-in coordinator may do only between turns.
    script = () => new Promise<LiveTurnResult>(() => {});
    const pending = host
      .send(id, { text: 'change', runtime: 'claude', model: 'changed-model', skill: choice })
      .then(
        () => 'sent',
        (failure: unknown) => failure,
      );
    await host.deliver(id, 'wake', 'engine');
    await expect(pending).resolves.toMatchObject({ status: 409 });
    // The running turn's snapshot is unchanged: the refused send wrote nothing.
    expect(store.agent.session(id).agent?.model ?? null).toBe(modelBefore);
    expect(store.agent.session(id).runtime).toBe('claude');
  });

  it('refuses a send whose session is claimed for delete while its skill is being checked', async () => {
    await install(join(home, '.agents', 'skills'), 'deploy');
    await slowScan();
    const owned = await session();
    const choice = await pick('deploy', 'codex');
    const pending = host.send(owned.id, { text: 'x', runtime: 'codex', skill: choice }).then(
      () => 'sent',
      (failure: unknown) => failure,
    );
    // Let the check start reading folders, then claim the session.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const release = host.reserve([owned.id]);
    try {
      await expect(pending).resolves.toMatchObject({ status: 409 });
      expect(turns).toHaveLength(0);
      expect(store.agent.items(owned.id)).toHaveLength(0);
    } finally {
      release();
    }
  });

  it('hands the selection to a runner-hosted unit with its command, and omits it otherwise', async () => {
    await install(join(home, '.agents', 'skills'), 'deploy');
    const runnerHost = createAgentHost({
      store,
      scratchRoot: join(base, 'scratch'),
      createAgent: () => ({
        turn: async () => ({ status: 'completed', error: null }),
        close: async () => {},
      }),
      probe: async () => available,
      listModels: async () => ({ defaultModel: null, models: [] }),
      skills: environment,
      liveHost: 'runner',
    });
    try {
      const picked = await session();
      await runnerHost.send(picked.id, {
        text: 'one',
        runtime: 'codex',
        skill: await pick('deploy', 'codex'),
      });
      const plain = await session();
      await runnerHost.send(plain.id, { text: 'two', runtime: 'codex' });
      const commands = store.sqlite
        .prepare('SELECT payload FROM live_commands ORDER BY id')
        .all()
        .map((row) => JSON.parse((row as { payload: string }).payload) as Record<string, unknown>);
      expect(commands).toHaveLength(2);
      expect(commands[0]).toMatchObject({
        type: 'turn',
        text: 'one',
        skill: { name: 'deploy', path: join(home, '.agents', 'skills', 'deploy', 'SKILL.md') },
      });
      expect(commands[1]?.text).toBe('two');
      expect('skill' in (commands[1] ?? {})).toBe(false);
    } finally {
      await runnerHost.close();
    }
  });

  it('dispatches an OpenCode turn and its skill to a runner-hosted unit', async () => {
    await install(join(home, '.agents', 'skills'), 'deploy');
    const runnerHost = createAgentHost({
      store,
      scratchRoot: join(base, 'scratch'),
      createAgent: () => ({
        turn: async () => ({ status: 'completed', error: null }),
        close: async () => {},
      }),
      probe: async () => available,
      listModels: async () => ({ defaultModel: null, models: [] }),
      skills: environment,
      liveHost: 'runner',
    });
    try {
      const picked = await session();
      await runnerHost.send(picked.id, {
        text: 'one',
        runtime: 'opencode',
        skill: await pick('deploy', 'opencode'),
      });
      expect(store.activeLiveRun(picked.id)?.runtime).toBe('opencode');
      const command = JSON.parse(
        (store.sqlite.prepare('SELECT payload FROM live_commands').get() as { payload: string })
          .payload,
      ) as Record<string, unknown>;
      expect(command).toMatchObject({
        type: 'turn',
        skill: { name: 'deploy', path: join(home, '.agents', 'skills', 'deploy', 'SKILL.md') },
      });
    } finally {
      await runnerHost.close();
    }
  });

  it('lists skills by project or session, and reports unknown ones as 404 over HTTP', async () => {
    await install(join(home, '.agents', 'skills'), 'deploy');
    await install(join(project, '.agents', 'skills'), 'local');
    const created = await store.createProject({ name: 'Lab', path: project, instructions: '' });
    const listed = (await (await request(`/api/v1/skills?projectId=${created.id}`)).json()) as {
      skills: { name: string; scope: string }[];
    };
    // The shared `.agents/skills` folders are read by both Codex and OpenCode.
    expect(listed.skills.map((entry) => `${entry.scope}:${entry.name}`).sort()).toEqual([
      'personal:deploy',
      'personal:deploy',
      'project:local',
      'project:local',
    ]);
    const detail = await request(
      `/api/v1/skills/${(await pick('deploy', 'codex')).installationId}`,
    );
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      skill: { name: 'deploy', body: expect.stringContaining('Body.') },
    });
    expect((await request('/api/v1/skills?projectId=missing')).status).toBe(404);
    expect((await request('/api/v1/skills?sessionId=missing')).status).toBe(404);
    expect((await request(`/api/v1/skills?projectId=${created.id}&sessionId=x`)).status).toBe(400);
    expect((await request('/api/v1/skills/not-a-hash')).status).toBe(400);
  });
});
