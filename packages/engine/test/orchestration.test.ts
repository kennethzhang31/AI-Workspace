import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import type {
  LiveAgent,
  LiveRuntimeStatus,
  LiveTool,
  LiveTurnOptions,
  LiveTurnResult,
} from '@ai-workspace/runtimes';
import type { AgentRuntime, AgentTask } from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentHost } from '../src/agent.js';
import { createAgentLibrary } from '../src/agents.js';
import { createApp } from '../src/index.js';
import { createOrchestrator } from '../src/orchestrator.js';
import { createWorktrees } from '../src/worktrees.js';

type Script = (turn: LiveTurnOptions, runtime: AgentRuntime) => Promise<LiveTurnResult>;
const done: LiveTurnResult = { status: 'completed', error: null };
const available: LiveRuntimeStatus[] = [
  { runtime: 'codex', available: true, version: '1', detail: 'Signed in' },
  { runtime: 'claude', available: true, version: '2', detail: 'Signed in' },
];
// Migration 0012 writes the two seeded configs to these agent files.
const CODEX = 'codex';
const CLAUDE = 'claude-code';
const members = (...ids: string[]) => ids.map((configId) => ({ configId, note: '' }));

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}
async function call(turn: LiveTurnOptions, name: string, args: Record<string, unknown> = {}) {
  const tool = turn.tools?.find((entry: LiveTool) => entry.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool.call(tool.input.parse(args) as Record<string, unknown>, turn.signal);
}

describe('coordinated sessions', () => {
  let directory: string;
  let repo: string;
  let store: Store;
  let turns: { runtime: AgentRuntime; turn: LiveTurnOptions }[];
  let scripts: Map<string, Script[]>;
  let host: ReturnType<typeof createAgentHost>;
  let orchestrator: ReturnType<typeof createOrchestrator>;
  let app: ReturnType<typeof createApp>;
  let library: ReturnType<typeof createAgentLibrary>;
  let projectId: string;
  /** Queue scripted turns for the coordinator ("coordinator") or the nth worker ("worker"). */
  const script = (role: 'coordinator' | 'worker', ...steps: Script[]) =>
    scripts.set(role, [...(scripts.get(role) ?? []), ...steps]);
  const request = (path: string, body?: unknown) =>
    app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Host: 'localhost',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const until = async (check: () => boolean, label = 'condition') => {
    for (let i = 0; i < 400 && !check(); i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    if (!check())
      throw new Error(
        `timed out waiting for ${label}: ${JSON.stringify(
          store.state().sessions.map((session) => ({
            title: session.title,
            agent: store.agent.session(session.id).status,
            items: store.agent
              .items(session.id)
              .map((item) => `${item.kind}:${item.status}:${item.text.slice(0, 200)}`),
          })),
          null,
          1,
        )}\n${JSON.stringify(tasks(), null, 1)}`,
      );
  };
  const tasks = () => store.orchestration.tasks();
  const idle = (sessionId: string) => () =>
    store.agent.session(sessionId).status === 'idle' && !host.running(sessionId);

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-orch-'));
    repo = join(directory, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    await writeFile(join(repo, 'README.md'), 'hello\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
    store = new Store(join(directory, 'db.sqlite'));
    turns = [];
    scripts = new Map();
    const fake = (runtime: AgentRuntime): LiveAgent => ({
      turn: async (turn) => {
        const role = turn.restrictions?.readOnly ? 'coordinator' : 'worker';
        turns.push({ runtime, turn });
        const next = scripts.get(role)?.shift();
        return next ? next(turn, runtime) : done;
      },
      close: async () => {},
    });
    host = createAgentHost({
      store,
      scratchRoot: join(directory, 'scratch'),
      createAgent: fake,
      probe: async () => available,
      flushMs: 10,
    });
    const worktrees = createWorktrees(join(directory, 'worktrees'));
    orchestrator = createOrchestrator({ store, host, worktrees, maxWaitMs: 2000 });
    library = createAgentLibrary({ store, directory: join(directory, 'agents'), watch: false });
    library.init();
    app = createApp({ store, agentHost: host, worktrees, orchestrator, agentLibrary: library });
    projectId = (await store.createProject({ name: 'Repo', path: repo })).id;
    store.orchestration.saveProjectSettings(projectId, {
      coordinator: { configId: CLAUDE, note: '' },
      workers: members(CODEX, CLAUDE),
      defaultWorkerConfigId: CODEX,
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 3,
      maxTurnsPerTask: 3,
    });
  });
  afterEach(async () => {
    await host.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function start(text = 'Add a CHANGELOG') {
    const response = await request(`/api/v1/projects/${projectId}/coordinated-sessions`, { text });
    expect(response.status).toBe(201);
    const { session } = (await response.json()) as { session: { id: string } };
    return session.id;
  }

  it('delegates to a worker in its own worktree, which reports exactly once and wakes the coordinator', async () => {
    let delegated: Record<string, unknown> = {};
    script('coordinator', async (turn) => {
      expect(turn.tools?.map((tool) => tool.name)).toEqual([
        'task_agents',
        'task_delegate',
        'task_wait',
        'task_status',
        'task_result',
        'task_message',
        'task_cancel',
      ]);
      expect(turn.restrictions).toEqual({ readOnly: true });
      expect(turn.instructions).toContain('You are the coordinator');
      expect(JSON.parse((await call(turn, 'task_agents')).text)).toMatchObject({
        default: CODEX,
        // Listed by name.
        agents: [{ id: CLAUDE }, { id: CODEX }],
      });
      delegated = JSON.parse(
        (await call(turn, 'task_delegate', { title: 'Changelog', spec: 'Create CHANGELOG.md' }))
          .text,
      );
      return done;
    });
    let worktreeCwd = '';
    script('worker', async (turn, runtime) => {
      expect(runtime).toBe('codex');
      expect(turn.restrictions).toEqual({ readOnly: false });
      expect(turn.permission).toBe('ask');
      expect(turn.tools?.map((tool) => tool.name)).toEqual([
        'task_report',
        'task_ask',
        'task_done',
      ]);
      expect(turn.text).toContain('Create CHANGELOG.md');
      worktreeCwd = turn.cwd;
      await writeFile(join(turn.cwd, 'CHANGELOG.md'), '# Changes\n');
      expect(
        (await call(turn, 'task_report', { kind: 'finding', body: 'README is tiny' })).text,
      ).toContain('Reported');
      const first = await call(turn, 'task_done', {
        outcome: 'succeeded',
        summary: 'Added CHANGELOG.md',
        files: ['CHANGELOG.md'],
      });
      expect(first.isError).toBeUndefined();
      const second = await call(turn, 'task_done', { outcome: 'failed', summary: 'again' });
      expect(second).toMatchObject({ isError: true, text: expect.stringContaining('already') });
      return done;
    });
    let wakeText = '';
    script('coordinator', async (turn) => {
      wakeText = turn.text;
      const [task] = tasks();
      const result = JSON.parse((await call(turn, 'task_result', { taskId: task?.id })).text);
      expect(result).toMatchObject({
        outcome: 'succeeded',
        summary: 'Added CHANGELOG.md',
        files: ['CHANGELOG.md'],
        branch: expect.stringMatching(/^ai\/[0-9a-f]{8}$/),
        diffStat: '1 untracked file',
      });
      return done;
    });
    const coordinator = await start();
    await until(() => turns.length === 3 && idle(coordinator)(), 'wake turn');
    const [task] = tasks() as [AgentTask];
    expect(delegated).toMatchObject({ taskId: task.id, status: 'running' });
    expect(task).toMatchObject({
      status: 'completed',
      outcome: 'succeeded',
      files: ['CHANGELOG.md'],
      turns: 1,
    });
    // Worker reports reach the coordinator as quoted data.
    expect(wakeText).toContain('> README is tiny');
    expect(wakeText).toContain('> Added CHANGELOG.md');
    expect(store.agent.items(coordinator).at(-1)).toBeDefined();
    const wakeItem = store.agent.items(coordinator).find((item) => item.text === wakeText);
    expect(wakeItem?.data).toEqual({ origin: 'engine' });
    // The worker is nested under the coordinator, in its own worktree on its own branch.
    const worker = store.state().sessions.find((item) => item.id === task.workerSessionId);
    expect(worker?.parentSessionId).toBe(coordinator);
    const session = store.agent.session(task.workerSessionId);
    expect(session).toMatchObject({ role: 'worker', configId: CODEX });
    expect(worktreeCwd).toBe(session.worktree?.path);
    expect(worktreeCwd.startsWith(join(directory, 'worktrees'))).toBe(true);
    await expect(stat(join(repo, 'CHANGELOG.md'))).rejects.toThrow();
    // Read-only diff view with manual merge commands; no merge happens.
    const diff = await (await request(`/api/v1/sessions/${task.workerSessionId}/diff`)).json();
    expect(diff).toMatchObject({
      branch: session.worktree?.branch,
      untracked: ['CHANGELOG.md'],
      mergeCommands: [
        expect.stringContaining('commit'),
        expect.stringContaining(`merge --no-ff ${session.worktree?.branch}`),
      ],
    });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(session.worktree?.baseRevision);
  });

  it('answers a blocked question at once and queues instructions for the next turn', async () => {
    let answer = '';
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', {
        title: 'Ask',
        spec: 'Ask first',
        agent: 'Claude Code · default model',
      });
      // Wait inside the turn for the question.
      const waited = await call(turn, 'task_wait', { timeoutSec: 2 });
      expect(waited.text).toContain('[question from worker');
      const [task] = tasks();
      const question = task?.openQuestion;
      expect(question?.body).toContain('Which format?');
      expect(
        (
          await call(turn, 'task_message', {
            taskId: task?.id,
            inReplyTo: question?.id,
            body: 'Markdown',
          })
        ).text,
      ).toContain('answered');
      // A plain instruction to a running worker waits for its next turn.
      expect(
        (await call(turn, 'task_message', { taskId: 'all', body: 'Also add a date' })).text,
      ).toContain('queued');
      return done;
    });
    script(
      'worker',
      async (turn, runtime) => {
        expect(runtime).toBe('claude');
        answer = (
          await call(turn, 'task_ask', { question: 'Which format?', options: ['Markdown', 'Text'] })
        ).text;
        return done;
      },
      async (turn) => {
        expect(turn.text).toBe('Message from your coordinator:\nAlso add a date');
        await call(turn, 'task_done', { outcome: 'succeeded', summary: 'Done with date' });
        return done;
      },
    );
    const coordinator = await start();
    await until(() => tasks()[0]?.status === 'completed' && idle(coordinator)(), 'completion');
    expect(answer).toBe('Answer from your coordinator:\nMarkdown');
    expect(tasks()[0]).toMatchObject({ turns: 2, outcome: 'succeeded', openQuestion: null });
  });

  it('closes a task whose worker ends without task_done, using its last message', async () => {
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Quiet', spec: 'Do it' });
      return done;
    });
    script('worker', async (turn) => {
      turn.handlers.item({
        key: 'm',
        kind: 'assistant',
        status: 'complete',
        text: 'I changed nothing.',
      });
      return done;
    });
    const coordinator = await start();
    await until(() => tasks()[0]?.status === 'completed' && idle(coordinator)(), 'unreported');
    expect(tasks()[0]).toMatchObject({ outcome: 'unreported', summary: 'I changed nothing.' });
    expect(
      store.agent
        .items(coordinator)
        .some((item) => item.text.includes('without calling task_done')),
    ).toBe(true);
  });

  it('enforces caps, allowed configs and one active worker', async () => {
    const results: string[] = [];
    let release!: () => void;
    script('coordinator', async (turn) => {
      results.push((await call(turn, 'task_delegate', { title: 'One', spec: 'a' })).text);
      results.push((await call(turn, 'task_delegate', { title: 'Two', spec: 'b' })).text);
      results.push(
        (await call(turn, 'task_delegate', { title: 'Bad', spec: 'c', agent: 'nope' })).text,
      );
      release();
      return done;
    });
    script(
      'worker',
      () =>
        new Promise((resolve) => {
          release = () => resolve(done);
        }),
    );
    const coordinator = await start();
    await until(() => results.length === 3 && idle(coordinator)(), 'delegations');
    expect(JSON.parse(results[0] ?? '{}')).toMatchObject({ status: 'running' });
    expect(results[1]).toContain('busy');
    expect(results[2]).toContain('Unknown worker');
    expect(tasks()).toHaveLength(1);
    // The task cap counts every task the coordinator created.
    await until(() => tasks()[0]?.status === 'completed', 'first task');
    const snapshot = store.agent.session(coordinator).orchestration;
    expect(snapshot).toMatchObject({ maxTasks: 3, maxActiveWorkers: 1, maxTurnsPerTask: 3 });
  });

  it('refuses to raise permission, widen configs or delegate outside Git', async () => {
    const auto = await request(`/api/v1/projects/${projectId}/coordinated-sessions`, {
      text: 'x',
      permission: 'auto',
    });
    expect(auto.status).toBe(400);
    store.orchestration.saveProjectSettings(projectId, {
      coordinator: { configId: CLAUDE, note: '' },
      workers: members(CODEX),
      defaultWorkerConfigId: CODEX,
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    });
    const wider = await request(`/api/v1/projects/${projectId}/coordinated-sessions`, {
      text: 'x',
      workerConfigIds: [CLAUDE],
    });
    expect(wider.status).toBe(400);
    const plain = await store.createProject({ name: 'Notes', path: directory });
    const noGit = await request(`/api/v1/projects/${plain.id}/coordinated-sessions`, { text: 'x' });
    expect(noGit.status).toBe(400);
  });

  it('cancels a running worker and stops workers with their coordinator', async () => {
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Long', spec: 'wait' });
      return done;
    });
    script(
      'worker',
      (turn) =>
        new Promise((resolve) => {
          turn.signal.addEventListener('abort', () =>
            resolve({ status: 'interrupted', error: null }),
          );
        }),
    );
    const coordinator = await start();
    await until(() => tasks()[0]?.status === 'running' && idle(coordinator)(), 'running worker');
    const stopped = await request(`/api/v1/sessions/${coordinator}/agent/stop`, {});
    expect(stopped.status).toBe(200);
    await until(() => tasks()[0]?.status === 'cancelled', 'cancelled');
    expect(tasks()[0]?.cancelRequested).toBe(true);
  });

  it('turns running tasks into interrupted after an engine restart, resumable by a message', async () => {
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Long', spec: 'wait' });
      return done;
    });
    script(
      'worker',
      (turn) =>
        new Promise((resolve) => {
          turn.signal.addEventListener('abort', () =>
            resolve({ status: 'interrupted', error: null }),
          );
        }),
    );
    const coordinator = await start();
    await until(() => tasks()[0]?.status === 'running' && idle(coordinator)(), 'running worker');
    // Simulate a restart: recovery runs on the store without the live host.
    store.orchestration.recover();
    expect(tasks()[0]?.status).toBe('interrupted');
    expect(tasks()[0]?.lastMessage?.body).toContain('engine restarted');
  });

  it('keeps the coordinator from approving and auto-denies its own approval requests', async () => {
    let decision = '';
    script('coordinator', async (turn) => {
      decision = await turn.handlers.approval(
        { key: 'x', action: 'command', title: 'Run a command', detail: 'rm -rf /' },
        turn.signal,
      );
      return done;
    });
    const coordinator = await start();
    await until(() => decision !== '' && idle(coordinator)(), 'denied');
    expect(decision).toBe('deny');
    expect(store.agent.items(coordinator).some((item) => item.kind === 'approval')).toBe(false);
  });

  it('surfaces worker approvals in Needs-you and the task card, decided only by the person', async () => {
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Edit', spec: 'edit' });
      return done;
    });
    let decided = '';
    script('worker', async (turn) => {
      decided = await turn.handlers.approval(
        { key: 'w', action: 'command', title: 'Run a command', detail: 'touch x' },
        turn.signal,
      );
      await call(turn, 'task_done', { outcome: 'succeeded', summary: 'ok' });
      return done;
    });
    const coordinator = await start();
    await until(() => tasks()[0]?.status === 'awaiting', 'awaiting');
    const { items } = (await (await request(`/api/v1/sessions/${coordinator}/needs`)).json()) as {
      items: { kind: string; sessionId: string; item: { id: string; text: string } }[];
    };
    expect(items).toEqual([
      expect.objectContaining({ kind: 'approval', sessionId: tasks()[0]?.workerSessionId }),
    ]);
    const project = (await (await request(`/api/v1/projects/${projectId}/needs`)).json()) as {
      items: unknown[];
    };
    expect(project.items).toHaveLength(1);
    const approval = items[0];
    const response = await request(
      `/api/v1/sessions/${approval?.sessionId}/agent/approvals/${approval?.item.id}`,
      { decision: 'approve' },
    );
    expect(response.status).toBe(200);
    await until(() => tasks()[0]?.status === 'completed', 'completed');
    expect(decided).toBe('approve');
  });

  it('manages library agents and project teams over HTTP', async () => {
    const created = await request('/api/v1/agents', {
      name: 'Claude Opus high',
      description: 'Reviews changes',
      runtime: 'claude',
      model: 'claude-opus-5-5',
      effort: 'high',
      prompt: 'You review.',
    });
    expect(created.status).toBe(201);
    const agent = (await created.json()) as { id: string; sha256: string };
    expect(agent.id).toBe('claude-opus-high');
    expect(await readFile(join(directory, 'agents', 'claude-opus-high.md'), 'utf8')).toContain(
      'You review.',
    );
    expect(
      (await request('/api/v1/agents', { name: 'claude opus HIGH', runtime: 'codex' })).status,
    ).toBe(409);
    expect(
      (await request('/api/v1/agents', { name: 'x', runtime: 'codex', model: 'bad model' })).status,
    ).toBe(400);
    const saved = await request(`/api/v1/projects/${projectId}/agent-settings`, {
      coordinator: { configId: agent.id, note: '' },
      workers: members(CODEX),
      defaultWorkerConfigId: CLAUDE,
      permission: 'auto',
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    });
    expect(saved.status).toBe(400);
    const team = await request(`/api/v1/projects/${projectId}/agent-settings`, {
      coordinator: { configId: agent.id, note: 'Check migrations' },
      workers: members(CODEX),
      defaultWorkerConfigId: CODEX,
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    });
    expect(team.status).toBe(200);
    expect(await team.json()).toMatchObject({
      coordinator: { configId: agent.id, note: 'Check migrations' },
    });
    const refused = await request(`/api/v1/agents/${agent.id}/delete`, {});
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain('Repo');
    const state = (await (await request('/api/v1/state')).json()) as {
      agentConfigs: { id: string; usedBy: number; prompt?: string }[];
    };
    expect(state.agentConfigs.find((item) => item.id === agent.id)).toMatchObject({ usedBy: 1 });
    expect(state.agentConfigs.every((item) => item.prompt === undefined)).toBe(true);
    expect(
      ((await (await request(`/api/v1/agents/${agent.id}`)).json()) as { prompt: string }).prompt,
    ).toBe('You review.');
  });

  it('assembles instructions in order, snapshots them and passes the model to the runtime', async () => {
    await writeFile(
      join(directory, 'agents', 'codex-low.md'),
      '---\nname: Codex low\ndescription: Quick fixes\nruntime: codex\nmodel: gpt-x\neffort: low\n---\nAgent prompt.\n',
    );
    library.scan();
    await store.updateProject(projectId, { instructions: 'Project rules.' });
    store.orchestration.saveProjectSettings(projectId, {
      coordinator: { configId: CLAUDE, note: '' },
      workers: [{ configId: 'codex-low', note: 'Team note.' }],
      defaultWorkerConfigId: 'codex-low',
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    });
    const session = store.createSession({ projectId, title: 'New session' });
    await host.send(session.id, { text: 'hi' });
    await until(idle(session.id), 'single turn');
    expect(turns.at(-1)?.turn).toMatchObject({
      model: 'gpt-x',
      effort: 'low',
      restrictions: null,
      tools: undefined,
      instructions: 'Agent prompt.\n\nProject rules.',
    });
    const first = store.agent.session(session.id);
    expect(first).toMatchObject({
      configId: 'codex-low',
      runtime: 'codex',
      agent: { configId: 'codex-low', name: 'Codex low', model: 'gpt-x' },
    });
    // Editing the agent changes new sessions only.
    await writeFile(
      join(directory, 'agents', 'codex-low.md'),
      '---\nname: Codex low\nruntime: codex\nmodel: gpt-y\n---\nNew prompt.\n',
    );
    library.scan();
    await host.send(session.id, { text: 'again' });
    await until(() => turns.length === 2 && idle(session.id)(), 'second turn');
    expect(turns.at(-1)?.turn).toMatchObject({
      model: 'gpt-x',
      instructions: 'Agent prompt.\n\nProject rules.',
    });

    // A worker gets its team note after the project instructions and the role guide last.
    script('coordinator', async (turn) => {
      expect(turn.instructions?.startsWith('Project rules.')).toBe(true);
      expect(turn.instructions).toContain('You are the coordinator');
      const listed = JSON.parse((await call(turn, 'task_agents')).text);
      expect(listed.agents).toEqual([
        expect.objectContaining({
          id: 'codex-low',
          description: '',
          model: 'gpt-y',
          note: 'Team note.',
        }),
      ]);
      await call(turn, 'task_delegate', { title: 'Fix', spec: 'fix', agent: 'codex-low' });
      return done;
    });
    const coordinator = await start();
    await until(() => tasks()[0]?.status === 'completed' && idle(coordinator)(), 'worker');
    const worker = turns.find((entry) => entry.turn.text.startsWith('Task from your coordinator'));
    const parts = worker?.turn.instructions?.split('\n\n') ?? [];
    expect(parts.slice(0, 3)).toEqual(['New prompt.', 'Project rules.', 'Team note.']);
    expect(parts[3]).toContain('You are a worker');
  });

  it('gives an ordinary session its own worktree and discards it only when clean or confirmed', async () => {
    const session = store.createSession({ projectId, title: 'Solo' });
    const created = await request(`/api/v1/sessions/${session.id}/worktree`, {});
    expect(created.status).toBe(201);
    const { worktree } = store.agent.session(session.id);
    expect(worktree?.status).toBe('active');
    expect((await request(`/api/v1/sessions/${session.id}/worktree`, {})).status).toBe(409);
    await writeFile(join(worktree?.path ?? '', 'README.md'), 'changed\n');
    const diff = (await (await request(`/api/v1/sessions/${session.id}/diff`)).json()) as {
      diff: string;
      stat: string;
    };
    expect(diff.diff).toContain('+changed');
    expect(diff.stat).toContain('README.md');
    expect((await request(`/api/v1/sessions/${session.id}/worktree/discard`, {})).status).toBe(409);
    expect(
      (await request(`/api/v1/sessions/${session.id}/worktree/discard`, { force: true })).status,
    ).toBe(200);
    await expect(stat(worktree?.path ?? '')).rejects.toThrow();
    expect(await readFile(join(repo, 'README.md'), 'utf8')).toBe('hello\n');
    // The branch is kept for the person to inspect or delete.
    expect(git(repo, 'branch', '--list', worktree?.branch ?? '')).toContain(worktree?.branch);
    const sent = await request(`/api/v1/sessions/${session.id}/agent/messages`, {
      text: 'hi',
      runtime: 'codex',
    });
    expect(sent.status).toBe(409);
  });

  describe('parallel workers', () => {
    const parallel = (maxActiveWorkers: number) =>
      store.orchestration.saveProjectSettings(projectId, {
        coordinator: { configId: CLAUDE, note: '' },
        workers: members(CODEX, CLAUDE),
        defaultWorkerConfigId: CODEX,
        permission: 'ask',
        maxActiveWorkers,
        maxTasks: 8,
        maxTurnsPerTask: 5,
      });
    /** A worker turn that writes files, then waits for `release` before reporting. */
    const gated =
      (files: Record<string, string>, release: Promise<void>): Script =>
      async (turn) => {
        for (const [name, text] of Object.entries(files))
          await writeFile(join(turn.cwd, name), text);
        await release;
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'done',
          files: Object.keys(files),
        });
        return done;
      };

    it('runs up to the cap at once, batches wakes and reports overlapping files', async () => {
      parallel(3);
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const results: string[] = [];
      let coordinatorTurn: LiveTurnOptions | undefined;
      script('coordinator', async (turn) => {
        coordinatorTurn = turn;
        for (const title of ['A', 'B', 'C', 'D'])
          results.push((await call(turn, 'task_delegate', { title, spec: title })).text);
        // Every worker finishes while this turn is still running.
        release();
        await until(() => tasks().filter((task) => task.status === 'completed').length === 3);
        return done;
      });
      script(
        'worker',
        gated({ 'SHARED.md': 'a\n', 'A.md': 'a\n' }, released),
        gated({ 'SHARED.md': 'b\n', 'B.md': 'b\n' }, released),
        gated({ 'C.md': 'c\n' }, released),
      );
      let wakeText = '';
      let result: { overlaps: { file: string; taskIds: string[] }[] } | undefined;
      script('coordinator', async (turn) => {
        wakeText = turn.text;
        result = JSON.parse((await call(turn, 'task_result', { taskId: tasks()[0]?.id })).text);
        return done;
      });
      const coordinator = await start();
      await until(() => !!result && idle(coordinator)(), 'one wake');
      expect(coordinatorTurn).toBeDefined();
      expect(results.slice(0, 3).every((text) => text.includes('taskId'))).toBe(true);
      expect(results[3]).toContain('busy: 3 of 3');
      // One coordinator turn plus one wake carrying all three results.
      expect(turns.filter((entry) => entry.turn.restrictions?.readOnly)).toHaveLength(2);
      for (const title of ['"A"', '"B"', '"C"']) expect(wakeText).toContain(title);
      const [a, b] = tasks();
      expect(result?.overlaps).toEqual([{ file: 'SHARED.md', taskIds: [b?.id] }]);
      expect(new Set(tasks().map((task) => task.branch)).size).toBe(3);
      expect(a?.baseRevision).toBe(git(repo, 'rev-parse', 'HEAD'));
      const overlaps = (await (
        await request(`/api/v1/sessions/${coordinator}/overlaps`)
      ).json()) as { overlaps: { file: string; tasks: { taskId: string }[] }[] };
      expect(overlaps.overlaps).toEqual([
        {
          file: 'SHARED.md',
          tasks: [
            expect.objectContaining({ taskId: a?.id }),
            expect.objectContaining({ taskId: b?.id }),
          ],
        },
      ]);
      const forC = (await (
        await request(`/api/v1/sessions/${tasks()[2]?.workerSessionId}/overlaps`)
      ).json()) as { overlaps: unknown[] };
      expect(forC.overlaps).toEqual([]);
    });

    it('creates worktrees for concurrent delegations on one repository', async () => {
      parallel(6);
      const created: string[] = [];
      script('coordinator', async (turn) => {
        created.push(
          ...(await Promise.all(
            ['1', '2', '3', '4', '5', '6'].map(
              async (title) => (await call(turn, 'task_delegate', { title, spec: title })).text,
            ),
          )),
        );
        return done;
      });
      const coordinator = await start();
      await until(() => created.length === 6 && idle(coordinator)(), 'delegations');
      expect(created.every((text) => text.includes('taskId'))).toBe(true);
      expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(7);
    });

    it('broadcasts to every live worker and stops all of them with the coordinator', async () => {
      parallel(3);
      const hang: Script = (turn) =>
        new Promise((resolve) => {
          const stop = () => resolve({ status: 'interrupted', error: null });
          if (turn.signal.aborted) stop();
          turn.signal.addEventListener('abort', stop);
        });
      let asked: Promise<unknown> | undefined;
      script('coordinator', async (turn) => {
        for (const title of ['Ask', 'Run', 'Idle'])
          await call(turn, 'task_delegate', { title, spec: title });
        return done;
      });
      script(
        'worker',
        async (turn) => {
          asked = call(turn, 'task_ask', { question: 'Which name?' });
          await asked;
          return hang(turn, 'codex');
        },
        hang,
        async () => done,
      );
      const coordinator = await start();
      await until(
        () => tasks().length === 3 && tasks()[2]?.status === 'completed' && idle(coordinator)(),
        'three workers',
      );
      // The third worker ended its turn; closed tasks are refused, the others queue or deliver.
      let broadcast = '';
      script('coordinator', async (turn) => {
        broadcast = (await call(turn, 'task_message', { taskId: 'all', body: 'Use snake_case' }))
          .text;
        return done;
      });
      await host.send(coordinator, { text: 'Tell everyone' });
      await until(() => broadcast !== '' && idle(coordinator)(), 'broadcast');
      const [ask, run] = tasks();
      expect(broadcast).toContain(`${ask?.id.slice(0, 8)}: queued`);
      expect(broadcast).toContain(`${run?.id.slice(0, 8)}: queued`);
      // A broadcast never answers a blocked question.
      expect(ask?.openQuestion).not.toBeNull();
      const stopped = await request(`/api/v1/sessions/${coordinator}/agent/stop`, {});
      expect(stopped.status).toBe(200);
      await until(
        () => tasks().filter((task) => task.status === 'cancelled').length === 2,
        'both cancelled',
      );
      expect(tasks()[2]?.status).toBe('completed');
    });
  });
});
