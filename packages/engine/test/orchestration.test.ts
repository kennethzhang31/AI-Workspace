import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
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
import { claudeSessionOptions } from '@ai-workspace/runtimes';
import type {
  AgentRuntime,
  AgentTask,
  NeedsYouItem,
  ProjectMemory,
  ProjectOutcomes,
  ReviewPass,
  ReviewProposal,
} from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentHost, STOPPED_BEFORE_START } from '../src/agent.js';
import { createAgentLibrary } from '../src/agents.js';
import { createCoordinatorGuidance } from '../src/coordinator-guidance.js';
import { createApp } from '../src/index.js';
import { createOrchestrator, readRepositoryInstructions } from '../src/orchestrator.js';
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
  let guidance: ReturnType<typeof createCoordinatorGuidance>;
  let projectId: string;
  /** Queue scripted turns for the coordinator ("coordinator") or the nth worker ("worker"). */
  const script = (role: 'coordinator' | 'worker' | 'review', ...steps: Script[]) =>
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
        // Explorers and reviewers are read-only too; only coordinators can delegate.
        const role = turn.tools?.some((tool) => tool.name === 'task_delegate')
          ? 'coordinator'
          : turn.tools?.some((tool) => tool.name === 'review_done')
            ? 'review'
            : 'worker';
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
    guidance = createCoordinatorGuidance(join(directory, 'coordinator.md'));
    orchestrator = createOrchestrator({
      store,
      host,
      worktrees,
      maxWaitMs: 2000,
      retryDelaysMs: [20, 20, 20],
      coordinatorGuidance: guidance,
    });
    library = createAgentLibrary({ store, directory: join(directory, 'agents'), watch: false });
    library.init();
    app = createApp({
      store,
      agentHost: host,
      worktrees,
      orchestrator,
      coordinatorGuidance: guidance,
      agentLibrary: library,
      agentScratchRoot: join(directory, 'scratch'),
    });
    projectId = (await store.createProject({ name: 'Repo', path: repo })).id;
    store.orchestration.saveProjectSettings(projectId, {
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
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const outcomes = async () =>
    (await (await request(`/api/v1/projects/${projectId}/outcomes`)).json()) as ProjectOutcomes;

  async function start(text = 'Add a CHANGELOG') {
    const response = await request(`/api/v1/projects/${projectId}/coordinated-sessions`, { text });
    expect(response.status).toBe(201);
    const { session } = (await response.json()) as { session: { id: string } };
    return session.id;
  }

  it('runs the built-in coordinator on the chosen runtime and model, changing model per message', async () => {
    const preview = (await (
      await request(`/api/v1/projects/${projectId}/coordinator-prompt`)
    ).json()) as { prompt: string };
    expect(preview.prompt).toContain('## Your team');
    const seen: LiveTurnOptions[] = [];
    script(
      'coordinator',
      async (turn) => {
        seen.push(turn);
        return done;
      },
      async (turn) => {
        seen.push(turn);
        return done;
      },
      async (turn) => {
        seen.push(turn);
        return done;
      },
    );
    const response = await request(`/api/v1/projects/${projectId}/coordinated-sessions`, {
      text: 'Plan it',
      runtime: 'codex',
      model: 'gpt-x',
      effort: 'high',
    });
    expect(response.status).toBe(201);
    const { session } = (await response.json()) as { session: { id: string } };
    await until(() => seen.length === 1 && idle(session.id)(), 'first coordinator turn');
    expect(turns.at(-1)?.runtime).toBe('codex');
    expect(seen[0]).toMatchObject({ model: 'gpt-x', effort: 'high' });
    // The prompt is the preview's, generated once at start.
    expect(seen[0]?.instructions).toBe(preview.prompt);
    expect(store.agent.session(session.id)).toMatchObject({ configId: null });
    const switched = await request(`/api/v1/sessions/${session.id}/agent/messages`, {
      text: 'Now on Claude',
      runtime: 'claude',
    });
    // A runtime switch drops the native thread and rebuilds the coordinator from the record.
    expect(switched.status).toBe(202);
    await until(() => seen.length === 2 && idle(session.id)(), 'rebuilt coordinator turn');
    expect(turns.at(-1)?.runtime).toBe('claude');
    expect(seen[1]?.text).toContain('The engine rebuilt you from its record');
    expect(seen[1]?.text).toContain('> Plan it');
    expect(seen[1]?.text).toMatch(/New message:\n\nNow on Claude$/);
    expect(seen[1]).toMatchObject({ model: null, effort: 'high', instructions: preview.prompt });
    expect(store.agent.items(session.id).map((item) => item.text)).toContain(
      'Rebuilt the coordinator on Claude Code from the session record.',
    );
    await request(`/api/v1/sessions/${session.id}/agent/messages`, {
      text: 'Think harder',
      model: 'gpt-y',
      effort: 'max',
    });
    await until(() => seen.length === 3 && idle(session.id)(), 'third coordinator turn');
    // Only the turn after a switch carries the record.
    expect(seen[2]).toMatchObject({ text: 'Think harder', model: 'gpt-y', effort: 'max' });
  });

  it("adds the team's instructions to the coordinator prompt without a chosen coordinator", async () => {
    const {
      projectId: _,
      updatedAt: __,
      ...current
    } = store.orchestration.projectSettings(projectId);
    store.orchestration.saveProjectSettings(projectId, {
      ...current,
      instructions: 'Plan before delegating.',
    });
    let coordinator: LiveTurnOptions | undefined;
    script('coordinator', async (turn) => {
      coordinator = turn;
      return done;
    });
    await start();
    await until(() => !!coordinator, 'coordinator turn');
    expect(coordinator?.instructions).toContain('Plan before delegating.');
    expect(coordinator?.instructions).toContain('You are the coordinator');
  });

  it('runs explorer and reviewer workers read-only with their own guide', async () => {
    const codex = library.get(CODEX);
    library.update(CODEX, { role: 'explorer', useFor: 'Finding code', sha256: codex.sha256 });
    script('coordinator', async (turn) => {
      expect(JSON.parse((await call(turn, 'task_agents')).text).agents).toContainEqual(
        expect.objectContaining({ id: CODEX, role: 'explorer', useFor: 'Finding code' }),
      );
      await call(turn, 'task_delegate', {
        title: 'Find the README',
        spec: 'Report where the README is',
        criteria: ['The path is reported'],
      });
      return done;
    });
    let worker: LiveTurnOptions | undefined;
    script('worker', async (turn) => {
      worker = turn;
      return done;
    });
    await start();
    await until(() => !!worker, 'explorer turn');
    expect(worker?.restrictions).toEqual({ readOnly: true });
    expect(worker?.instructions).toContain('You are an explorer');
    // The role is snapshotted, so a later edit to the file cannot grant a running worker writes.
    const sessionId = tasks()[0]?.workerSessionId ?? '';
    expect(store.agent.session(sessionId).agent?.role).toBe('explorer');
  });

  it('delegates to a worker in its own worktree, which reports exactly once and wakes the coordinator', async () => {
    let delegated: Record<string, unknown> = {};
    script('coordinator', async (turn) => {
      expect(turn.tools?.map((tool) => tool.name)).toEqual([
        'task_agents',
        'task_delegate',
        'task_plan',
        'task_progress',
        'memory_propose',
        'session_summary',
        'task_wait',
        'task_status',
        'task_result',
        'task_review',
        'task_retry',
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
      // Criteria are required, so every task has something to be checked against.
      await expect(call(turn, 'task_delegate', { title: 'Vague', spec: 'Do it' })).rejects.toThrow(
        /criteria/,
      );
      delegated = JSON.parse(
        (
          await call(turn, 'task_delegate', {
            title: 'Changelog',
            spec: 'Create CHANGELOG.md',
            criteria: ['CHANGELOG.md exists', 'It has a "# Changes" heading'],
            check: 'test -f CHANGELOG.md',
            paths: ['CHANGELOG.md'],
          })
        ).text,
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
      expect(turn.text).toContain(
        'Acceptance criteria:\n1. CHANGELOG.md exists\n2. It has a "# Changes" heading',
      );
      expect(turn.text).toContain(
        'Check: test -f CHANGELOG.md. Run it first, before changing anything;',
      );
      expect(turn.text).toMatch(
        /Starting state \(checked by the engine\): branch ai\/[0-9a-f]{8} at [0-9a-f]{12}, no files changed\./,
      );
      expect(turn.text).toContain('Stay within: CHANGELOG.md.');
      worktreeCwd = turn.cwd;
      await writeFile(join(turn.cwd, 'CHANGELOG.md'), '# Changes\n');
      expect(
        (await call(turn, 'task_report', { kind: 'finding', body: 'README is tiny' })).text,
      ).toContain('Reported');
      // Success needs every criterion met, one result per criterion.
      const unmet = await call(turn, 'task_done', {
        outcome: 'succeeded',
        summary: 'Added CHANGELOG.md',
        criteria: [
          { met: true, evidence: 'ls shows it' },
          { met: false, evidence: 'No heading yet' },
        ],
      });
      expect(unmet).toMatchObject({ isError: true, text: expect.stringContaining('criterion 2') });
      const short = await call(turn, 'task_done', {
        outcome: 'succeeded',
        summary: 'Added CHANGELOG.md',
        criteria: [{ met: true, evidence: 'ls shows it' }],
      });
      expect(short).toMatchObject({ isError: true, text: expect.stringContaining('2 criteria') });
      const first = await call(turn, 'task_done', {
        outcome: 'succeeded',
        summary: 'Added CHANGELOG.md',
        files: ['CHANGELOG.md'],
        criteria: [
          { met: true, evidence: 'ls shows it' },
          { met: true, evidence: 'Line 1 is "# Changes"' },
        ],
      });
      expect(first.isError).toBeUndefined();
      const second = await call(turn, 'task_done', { outcome: 'failed', summary: 'again' });
      expect(second).toMatchObject({ isError: true, text: expect.stringContaining('already') });
      return done;
    });
    let wakeText = '';
    let accepted = '';
    let reviewed: AgentTask | undefined;
    script('coordinator', async (turn) => {
      wakeText = turn.text;
      const [task] = tasks();
      // Reported work waits for the coordinator's review; it is not completed yet.
      expect(task?.status).toBe('reported');
      const result = JSON.parse((await call(turn, 'task_result', { taskId: task?.id })).text);
      expect(result).toMatchObject({
        outcome: 'succeeded',
        summary: 'Added CHANGELOG.md',
        files: ['CHANGELOG.md'],
        criteria: ['CHANGELOG.md exists', 'It has a "# Changes" heading'],
        check: 'test -f CHANGELOG.md',
        paths: ['CHANGELOG.md'],
        criteriaResults: [
          { met: true, evidence: 'ls shows it' },
          { met: true, evidence: 'Line 1 is "# Changes"' },
        ],
        revisions: 0,
        branch: expect.stringMatching(/^ai\/[0-9a-f]{8}$/),
        diffStat: '1 untracked file',
      });
      accepted = (await call(turn, 'task_review', { taskId: task?.id, verdict: 'accept' })).text;
      reviewed = store.orchestration.task(task?.id ?? '');
      return done;
    });
    const coordinator = await start();
    await until(() => turns.length === 3 && idle(coordinator)(), 'wake turn');
    const [task] = tasks() as [AgentTask];
    expect(delegated).toMatchObject({ taskId: task.id, status: 'running' });
    expect(reviewed?.status).toBe('completed');
    expect(wakeText).toContain('task_review');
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
    // Accepting merged the task into the coordinator's integration worktree, never the project.
    const integration = store.agent.session(coordinator).worktree;
    expect(accepted).toContain(`merged it into ${integration?.branch}`);
    expect(accepted).toContain('did not run the check: the team permission is Ask');
    expect(await readFile(join(integration?.path ?? '', 'CHANGELOG.md'), 'utf8')).toBeTruthy();
    const diff = await (await request(`/api/v1/sessions/${coordinator}/diff`)).json();
    expect(diff).toMatchObject({
      branch: integration?.branch,
      stat: expect.stringContaining('CHANGELOG.md'),
      mergeCommands: [expect.stringContaining(`merge --no-ff ${integration?.branch}`)],
    });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(session.worktree?.baseRevision);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(integration?.baseRevision);
  });

  it('sends implementer reports to the reviewer with a clean context and relays its verdict', async () => {
    const reviewer = library.create({ name: 'Reviewer', role: 'reviewer', runtime: 'claude' });
    const {
      projectId: _,
      updatedAt: __,
      ...current
    } = store.orchestration.projectSettings(projectId);
    store.orchestration.saveProjectSettings(projectId, {
      ...current,
      workers: members(CODEX, reviewer.id),
    });
    // A team has one reviewer.
    const second = library.create({ name: 'Second reviewer', role: 'reviewer', runtime: 'claude' });
    expect(() =>
      store.orchestration.saveProjectSettings(projectId, {
        ...current,
        workers: members(CODEX, reviewer.id, second.id),
      }),
    ).toThrow('one reviewer');
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', {
        title: 'Notes',
        spec: 'Write NOTES.md',
        criteria: ['NOTES.md says hello'],
        agent: CODEX,
      });
      return done;
    });
    script('worker', async (turn) => {
      await writeFile(join(turn.cwd, 'NOTES.md'), 'hello from the implementer\n');
      // A link to a file outside the worktree must never reach the reviewer.
      await symlink('/etc/hostname', join(turn.cwd, 'leak.txt'));
      await call(turn, 'task_done', {
        outcome: 'succeeded',
        summary: 'Wrote it',
        criteria: [{ met: true, evidence: 'cat NOTES.md' }],
      });
      return done;
    });
    let review: LiveTurnOptions | undefined;
    script('worker', async (turn) => {
      review = turn;
      await call(turn, 'task_done', {
        outcome: 'failed',
        summary: 'It says hello but not to the reader',
        criteria: [{ met: false, evidence: 'NOTES.md line 1' }],
      });
      return done;
    });
    let woken: LiveTurnOptions | undefined;
    let accepted = '';
    script('coordinator', async (turn) => {
      woken = turn;
      const [task] = tasks().filter((item) => !item.reviewOf);
      accepted = (await call(turn, 'task_review', { taskId: task?.id, verdict: 'accept' })).text;
      return done;
    });
    const coordinator = await start();
    await until(() => !!accepted && idle(coordinator)(), 'verdict and review');
    // The reviewer ran read-only, with the diff and the new file but not the linked one.
    expect(review?.restrictions).toEqual({ readOnly: true });
    expect(review?.instructions).toContain('You are a reviewer');
    expect(review?.text).toContain('Task from your coordinator: Review: Notes');
    expect(review?.text).toContain('hello from the implementer');
    expect(review?.text).toContain('leak.txt (not shown');
    // The coordinator woke once, for the verdict, not for the report before it.
    expect(woken?.text).toContain('Reviewer verdict: not passed');
    expect(accepted).toContain('Accepted');
    const [task, reviewTask] = tasks() as [AgentTask, AgentTask];
    expect(task).toMatchObject({ status: 'completed', reviewTaskId: reviewTask.id });
    expect(reviewTask).toMatchObject({ reviewOf: task.id, status: 'completed', outcome: 'failed' });
    // In a worktree of its own, not the implementer's.
    expect(review?.cwd).toBe(store.agent.session(reviewTask.workerSessionId).worktree?.path);
    expect(review?.cwd).not.toBe(store.agent.session(task.workerSessionId).worktree?.path);
    expect(
      turns.filter((entry) => entry.turn.tools?.some((t) => t.name === 'task_delegate')),
    ).toHaveLength(2);
  });

  it('sends a revision back as a follow-up turn and fails the task at the revision limit', async () => {
    const {
      projectId: _,
      updatedAt: __,
      ...current
    } = store.orchestration.projectSettings(projectId);
    store.orchestration.saveProjectSettings(projectId, { ...current, maxRevisions: 2 });
    const report = (summary: string) => async (turn: LiveTurnOptions) => {
      const reported = await call(turn, 'task_done', {
        outcome: 'succeeded',
        summary,
        criteria: [{ met: true, evidence: summary }],
      });
      expect(reported.isError).toBeUndefined();
      return done;
    };
    const revise = (notes: string) => async (turn: LiveTurnOptions) => {
      const [task] = tasks();
      reviews.push(
        (await call(turn, 'task_review', { taskId: task?.id, verdict: 'revise', notes })).text,
      );
      return done;
    };
    const reviews: string[] = [];
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', {
        title: 'Notes',
        spec: 'Write notes',
        criteria: ['Dated'],
      });
      return done;
    });
    script('worker', report('first'), report('second'), report('third'));
    script('coordinator', async (turn) => {
      const [task] = tasks();
      // Revising needs notes for the worker.
      expect(
        (await call(turn, 'task_review', { taskId: task?.id, verdict: 'revise' })).text,
      ).toContain('notes');
      // A reported task takes a review, not a message.
      expect((await call(turn, 'task_message', { taskId: task?.id, body: 'hi' })).text).toContain(
        'task_review',
      );
      return revise('Add a date')(turn);
    });
    script('coordinator', revise('Use ISO dates'), revise('Still wrong'));
    const coordinator = await start();
    await until(
      () => tasks()[0]?.status === 'failed' && idle(coordinator)() && reviews.length === 3,
      'revision limit',
    );
    const [task] = tasks() as [AgentTask];
    const workerTurns = turns.filter(({ turn }) => !turn.restrictions?.readOnly);
    expect(workerTurns).toHaveLength(3);
    expect(workerTurns[1]?.turn.text).toContain('Revision requested by your coordinator');
    expect(workerTurns[1]?.turn.text).toContain('Add a date');
    expect(workerTurns[2]?.turn.text).toContain('Use ISO dates');
    expect(reviews.slice(0, 2)).toEqual([
      expect.stringContaining('Sent back (revision 1 of 2)'),
      expect.stringContaining('Sent back (revision 2 of 2)'),
    ]);
    expect(reviews[2]).toContain('Revision limit reached');
    expect(task).toMatchObject({ status: 'failed', outcome: 'failed', revisions: 2 });
    const { tasks: rows, sessions, agents } = await outcomes();
    expect(rows).toEqual([
      expect.objectContaining({
        taskId: task.id,
        status: 'failed',
        outcome: 'revision_limit',
        escalated: true,
        revisions: 2,
        // Under Ask the engine runs nothing; this task had no check anyway.
        check: 'none',
      }),
    ]);
    expect(sessions[0]).toMatchObject({ tasksTotal: 1, tasksAccepted: 0, tasksEscalated: 1 });
    expect(agents[0]).toMatchObject({ tasks: 1, accepted: 0, escalated: 1, acceptanceRate: 0 });
  });

  it('retries a failed task in a fresh worker on the same worktree, with a handover', async () => {
    let retried = '';
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', {
        title: 'Docs',
        spec: 'Write A.md and B.md',
        criteria: ['A.md exists', 'B.md exists'],
      });
      return done;
    });
    let first: LiveTurnOptions | undefined;
    let stale: { text: string; isError?: boolean } | undefined;
    script(
      'worker',
      async (turn) => {
        first = turn;
        await writeFile(join(turn.cwd, 'A.md'), 'a\n');
        await call(turn, 'task_done', {
          outcome: 'failed',
          summary: 'Ran out of time; B.md not started',
          files: ['A.md'],
        });
        return done;
      },
      async (turn) => {
        // The first attempt's session can no longer report for this task.
        stale = await call(first as LiveTurnOptions, 'task_done', {
          outcome: 'failed',
          summary: 'late',
        });
        await writeFile(join(turn.cwd, 'B.md'), 'b\n');
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Wrote B.md',
          files: ['A.md', 'B.md'],
          criteria: [
            { met: true, evidence: 'A.md from attempt 1' },
            { met: true, evidence: 'B.md written' },
          ],
        });
        return done;
      },
    );
    script('coordinator', async (turn) => {
      const [task] = tasks();
      retried = (await call(turn, 'task_retry', { taskId: task?.id, notes: 'Start with B.md' }))
        .text;
      return done;
    });
    const coordinator = await start();
    await until(() => tasks()[0]?.status === 'reported' && idle(coordinator)(), 'second attempt');
    const [task] = tasks() as [AgentTask];
    expect(JSON.parse(retried)).toMatchObject({ taskId: task.id, attempt: 2, status: 'running' });
    expect(stale).toMatchObject({ isError: true, text: expect.stringContaining('already') });
    const workerTurns = turns.filter(({ turn }) => !turn.restrictions?.readOnly);
    const [one, two] = workerTurns.map(({ turn }) => turn);
    expect(two?.cwd).toBe(one?.cwd);
    expect(two?.text).toContain('attempt 2 of 3');
    expect(two?.text).toContain('Acceptance criteria:\n1. A.md exists\n2. B.md exists');
    expect(two?.text).toContain('Previous attempt 1 ended: failed');
    expect(two?.text).toContain('Ran out of time; B.md not started');
    expect(two?.text).toContain('Files changed in this worktree so far:\nA.md');
    expect(two?.text).toContain('Notes from your coordinator:\nStart with B.md');
    expect(task).toMatchObject({ attempt: 2, turns: 1, outcome: 'succeeded' });
    const result = JSON.parse(
      (
        await call(
          turns.find(({ turn }) => turn.restrictions?.readOnly)?.turn as LiveTurnOptions,
          'task_result',
          {
            taskId: task.id,
          },
        )
      ).text,
    );
    expect(result).toMatchObject({
      attempt: 2,
      previousAttempts: [
        { attempt: 1, outcome: 'failed', summary: 'Ran out of time; B.md not started' },
      ],
    });
  });

  it('fails a retry whose worktree is no longer on the task branch, before a worker starts', async () => {
    let retried: { text: string; isError?: boolean } | undefined;
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Docs', spec: 'Write A.md', criteria: ['Done'] });
      return done;
    });
    script('worker', async (turn) => {
      git(turn.cwd, 'switch', '-q', '-c', 'elsewhere');
      await call(turn, 'task_done', { outcome: 'failed', summary: 'Switched branches' });
      return done;
    });
    script('coordinator', async (turn) => {
      retried = await call(turn, 'task_retry', { taskId: tasks()[0]?.id });
      return done;
    });
    const coordinator = await start();
    await until(() => retried !== undefined && idle(coordinator)(), 'retry');
    expect(retried).toMatchObject({
      isError: true,
      text: expect.stringMatching(/on branch elsewhere, expected ai\/[0-9a-f]{8}/),
    });
    expect(tasks()[0]).toMatchObject({
      attempt: 2,
      status: 'failed',
      summary: expect.stringContaining('on branch elsewhere'),
    });
    // Only the first attempt's worker ever ran.
    expect(turns.filter(({ turn }) => !turn.restrictions?.readOnly)).toHaveLength(1);
  });

  it('answers a blocked question at once and queues instructions for the next turn', async () => {
    let answer = '';
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', {
        title: 'Ask',
        spec: 'Ask first',
        agent: 'Claude Code · default model',
        criteria: ['Done'],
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
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Done with date',
          criteria: [{ met: true, evidence: 'ok' }],
        });
        return done;
      },
    );
    const coordinator = await start();
    await until(() => tasks()[0]?.status === 'reported' && idle(coordinator)(), 'report');
    expect(answer).toBe('Answer from your coordinator:\nMarkdown');
    expect(tasks()[0]).toMatchObject({ turns: 2, outcome: 'succeeded', openQuestion: null });
  });

  it('closes a task whose worker ends without task_done, using its last message', async () => {
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Quiet', spec: 'Do it', criteria: ['Done'] });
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

  it('runs a contract first, queues overlapping implementers and keeps contract files read-only', async () => {
    const {
      projectId: _,
      updatedAt: __,
      ...current
    } = store.orchestration.projectSettings(projectId);
    store.orchestration.saveProjectSettings(projectId, {
      ...current,
      maxActiveWorkers: 3,
      maxTasks: 5,
    });
    const delegated: Record<string, unknown>[] = [];
    script('coordinator', async (turn) => {
      await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'Types, then A and B' }] });
      for (const [title, paths, contract] of [
        ['Types', ['src/types.ts'], true],
        ['A', ['src/a.ts'], false],
        ['B', ['./src/a.ts'], false],
      ] as const)
        delegated.push(
          JSON.parse(
            (
              await call(turn, 'task_delegate', {
                title,
                spec: title,
                criteria: ['Done'],
                paths: [...paths],
                contract,
              })
            ).text,
          ),
        );
      return done;
    });
    const started: string[] = [];
    let refused = '';
    script(
      'worker',
      async (turn) => {
        started.push('Types');
        await writeFile(join(turn.cwd, 'types.ts'), 'export type Id = string;\n');
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Types',
          criteria: [{ met: true, evidence: 'written' }],
        });
        return done;
      },
      async (turn) => {
        started.push('A');
        expect(turn.text).toContain('Contract from "Types", read-only for this task: src/types.ts');
        await mkdir(join(turn.cwd, 'src'), { recursive: true });
        await writeFile(join(turn.cwd, 'src', 'types.ts'), 'export type Id = number;\n');
        refused = (
          await call(turn, 'task_done', {
            outcome: 'succeeded',
            summary: 'A',
            criteria: [{ met: true, evidence: 'written' }],
          })
        ).text;
        await call(turn, 'task_done', {
          outcome: 'failed',
          summary: 'Needs the contract to change',
        });
        return done;
      },
      async () => {
        started.push('B');
        return done;
      },
    );
    script('coordinator', async (turn) => {
      // Accepting the contract starts A; B still waits on A's overlapping paths.
      const [contract] = tasks();
      await call(turn, 'task_review', { taskId: contract?.id, verdict: 'accept' });
      return done;
    });
    const coordinator = await start();
    await until(() => started.length === 3 && idle(coordinator)(), 'all three started');
    expect(delegated[0]).not.toHaveProperty('waitingFor');
    expect(delegated[1]).toMatchObject({ waitingFor: tasks()[0]?.id });
    expect(delegated[2]).toMatchObject({ waitingFor: tasks()[0]?.id });
    expect(started).toEqual(['Types', 'A', 'B']);
    expect(refused).toContain('You changed files a finished contract task defines: src/types.ts');
    expect(tasks().map((task) => task.blockedBy)).toEqual([null, null, null]);
  });

  it('merges accepted tasks into the integration branch and hands conflicts and failed checks back', async () => {
    const {
      projectId: _,
      updatedAt: __,
      ...current
    } = store.orchestration.projectSettings(projectId);
    store.orchestration.saveProjectSettings(projectId, {
      ...current,
      permission: 'auto',
      maxActiveWorkers: 2,
    });
    const byTitle = (title: string) => tasks().find((task) => task.title === title);
    const taskAt = (cwd: string) =>
      tasks().find((task) => store.agent.session(task.workerSessionId).worktree?.path === cwd);
    const reviews: string[] = [];
    let planned = false;
    let seenByC = '';
    const coordinate = async (turn: LiveTurnOptions) => {
      if (!planned) {
        planned = true;
        await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'A and B, then C' }] });
        // The paths do not overlap, so both run at once, yet both edit README.md.
        for (const title of ['A', 'B'])
          await call(turn, 'task_delegate', {
            title,
            spec: title,
            criteria: ['Done'],
            paths: [title],
            ...(title === 'A' ? { check: 'grep -q A README.md' } : {}),
          });
        return done;
      }
      for (const task of tasks().filter((item) => item.status === 'reported'))
        reviews.push(
          (await call(turn, 'task_review', { taskId: task.id, verdict: 'accept' })).text,
        );
      if (
        byTitle('A')?.status === 'completed' &&
        byTitle('B')?.status === 'completed' &&
        !byTitle('C')
      )
        await call(turn, 'task_delegate', {
          title: 'C',
          spec: 'C',
          criteria: ['Done'],
          paths: ['C.txt'],
          check: 'test -f C.txt',
        });
      return done;
    };
    for (let i = 0; i < 12; i++) script('coordinator', coordinate);
    const report = (turn: LiveTurnOptions) =>
      call(turn, 'task_done', {
        outcome: 'succeeded',
        summary: 'done',
        criteria: [{ met: true, evidence: 'done' }],
      });
    const work = async (turn: LiveTurnOptions) => {
      const task = taskAt(turn.cwd);
      const readme = join(turn.cwd, 'README.md');
      const again = turn.text.includes('Sent back by the engine');
      if (task?.title === 'A') await writeFile(readme, 'A\n');
      if (task?.title === 'B' && !again) {
        await writeFile(readme, 'B\n');
        // Report after A is merged, so B's merge conflicts with it.
        await until(() => byTitle('A')?.status === 'completed', 'A merged');
      }
      if (task?.title === 'B' && again) {
        expect(turn.text).toContain('conflicts in: README.md');
        expect(await readFile(readme, 'utf8')).toContain('<<<<<<<');
        await writeFile(readme, 'A\nB\n');
      }
      if (task?.title === 'C' && !again) seenByC = await readFile(readme, 'utf8');
      if (task?.title === 'C' && again) {
        expect(turn.text).toContain('the check `test -f C.txt` failed');
        await writeFile(join(turn.cwd, 'C.txt'), 'C\n');
      }
      await report(turn);
      return done;
    };
    for (let i = 0; i < 8; i++) script('worker', work);
    const coordinator = await start();
    await until(
      () => byTitle('C')?.status === 'completed' && idle(coordinator)(),
      'all three merged',
    );
    const integration = store.agent.session(coordinator).worktree;
    expect(await readFile(join(integration?.path ?? '', 'README.md'), 'utf8')).toBe('A\nB\n');
    await expect(stat(join(integration?.path ?? '', 'C.txt'))).resolves.toBeTruthy();
    // C started from the integration branch, with A and B already in it.
    expect(seenByC).toBe('A\nB\n');
    expect(tasks().map((task) => [task.title, task.revisions])).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 1],
    ]);
    expect(reviews.some((text) => text.includes('conflicts in: README.md'))).toBe(true);
    expect(reviews.some((text) => text.includes('The check passed after the merge'))).toBe(true);
    // The project's own branch never moves.
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(integration?.baseRevision);
    expect(await readFile(join(repo, 'README.md'), 'utf8')).toBe('hello\n');
    // The outcome log has a row per task: the merge-time check as it ran, and the revisions.
    const before = await outcomes();
    expect(
      before.tasks
        .map((row) => [row.title, row.outcome, row.check, row.revisions])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['A', 'accepted', 'passed', 0],
      ['B', 'accepted', 'none', 1],
      ['C', 'accepted', 'passed', 1],
    ]);
    expect(before.sessions).toEqual([
      expect.objectContaining({
        coordinatorSessionId: coordinator,
        tasksTotal: 3,
        tasksAccepted: 3,
        tasksEscalated: 0,
        tasksCancelled: 0,
        merged: false,
        integrationHead: git(integration?.path ?? '', 'rev-parse', 'HEAD'),
      }),
    ]);
    // The person merges the integration branch by hand; the next read notices, read-only.
    git(repo, 'merge', '--no-ff', '-m', 'merge integration', integration?.branch ?? '');
    // Viewing outcomes is not new activity: the schedule's "new outcomes" test stays false.
    const seenAt = before.sessions[0]?.updatedAt ?? '';
    expect(store.orchestration.hasOutcomesSince(projectId, seenAt)).toBe(false);
    // A session checked in the last minute is not checked again, so the merge shows later.
    expect((await outcomes()).sessions[0]?.merged).toBe(false);
    store.sqlite
      .prepare("UPDATE agent_session_outcomes SET merged_checked_at='2000-01-01T00:00:00.000Z'")
      .run();
    const after = await outcomes();
    expect(store.orchestration.hasOutcomesSince(projectId, seenAt)).toBe(false);
    expect(after.sessions[0]).toMatchObject({ merged: true, mergedCheckedAt: expect.any(String) });
    expect(after.agents).toEqual([
      expect.objectContaining({ agentId: CODEX, tasks: 3, accepted: 3, acceptanceRate: 1 }),
    ]);
  });

  it('has the reviewer review the whole integration branch once every task is accepted', async () => {
    const reviewer = library.create({ name: 'Reviewer', role: 'reviewer', runtime: 'claude' });
    const {
      projectId: _,
      updatedAt: __,
      ...current
    } = store.orchestration.projectSettings(projectId);
    store.orchestration.saveProjectSettings(projectId, {
      ...current,
      workers: members(CODEX, reviewer.id),
    });
    let finalBrief = '';
    let verdict = '';
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', {
        title: 'Notes',
        spec: 'Write NOTES.md',
        criteria: ['Hi'],
      });
      return done;
    });
    script(
      'worker',
      async (turn) => {
        await writeFile(join(turn.cwd, 'NOTES.md'), 'hi\n');
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Wrote it',
          criteria: [{ met: true, evidence: 'cat NOTES.md' }],
        });
        return done;
      },
      async (turn) => {
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Looks right',
          criteria: [{ met: true, evidence: '+hi' }],
        });
        return done;
      },
      async (turn) => {
        finalBrief = turn.text;
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Fits together',
          criteria: [1, 2, 3].map(() => ({ met: true, evidence: 'diff' })),
        });
        return done;
      },
    );
    script(
      'coordinator',
      async (turn) => {
        const task = tasks().find((item) => item.title === 'Notes');
        await call(turn, 'task_review', { taskId: task?.id, verdict: 'accept' });
        return done;
      },
      async (turn) => {
        verdict = turn.text;
        return done;
      },
    );
    const coordinator = await start();
    await until(() => !!verdict && idle(coordinator)(), 'final verdict');
    expect(finalBrief).toContain('Review the whole integration branch');
    expect(finalBrief).toContain('+hi');
    expect(verdict).toContain('Final review of the integration branch: passed');
    expect(tasks().filter((task) => task.title === 'Final review')).toHaveLength(1);
  });

  it('tells the coordinator when the final review cannot start, instead of failing silently', async () => {
    const reviewer = library.create({ name: 'Reviewer', role: 'reviewer', runtime: 'claude' });
    const {
      projectId: _,
      updatedAt: __,
      ...current
    } = store.orchestration.projectSettings(projectId);
    store.orchestration.saveProjectSettings(projectId, {
      ...current,
      workers: members(CODEX, reviewer.id),
    });
    // Only the integration branch's diff fails, so the task reviews still work.
    const tree = createWorktrees(join(directory, 'worktrees'));
    let integrationPath = '';
    const flaky: typeof tree = {
      ...tree,
      diff: async (worktree, context) => {
        if (worktree.path === integrationPath) throw new Error('git is unavailable');
        return tree.diff(worktree, context);
      },
    };
    orchestrator = createOrchestrator({ store, host, worktrees: flaky, maxWaitMs: 2000 });
    app = createApp({
      store,
      agentHost: host,
      worktrees: flaky,
      orchestrator,
      agentLibrary: library,
      agentScratchRoot: join(directory, 'scratch'),
    });
    let told = '';
    script('coordinator', async (turn) => {
      await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'Notes' }] });
      await call(turn, 'task_delegate', {
        title: 'Notes',
        spec: 'Write NOTES.md',
        criteria: ['Hi'],
      });
      return done;
    });
    script(
      'worker',
      async (turn) => {
        await writeFile(join(turn.cwd, 'NOTES.md'), 'hi\n');
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Wrote it',
          criteria: [{ met: true, evidence: 'cat NOTES.md' }],
        });
        return done;
      },
      async (turn) => {
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Looks right',
          criteria: [{ met: true, evidence: '+hi' }],
        });
        return done;
      },
    );
    script(
      'coordinator',
      async (turn) => {
        const task = tasks().find((item) => item.title === 'Notes');
        await call(turn, 'task_review', { taskId: task?.id, verdict: 'accept' });
        return done;
      },
      async (turn) => {
        told = turn.text;
        return done;
      },
    );
    const coordinator = await start();
    integrationPath = store.agent.session(coordinator).worktree?.path ?? '';
    await until(() => told.includes('could not start') && idle(coordinator)(), 'told');
    expect(told).toContain('The final review could not start (git is unavailable)');
    expect(tasks().filter((task) => task.title === 'Final review')).toHaveLength(0);
  });

  it('puts approved memory proposals in the next coordinator prompt', async () => {
    const results: string[] = [];
    script('coordinator', async (turn) => {
      results.push((await call(turn, 'memory_propose', { body: 'Tests live in test/' })).text);
      results.push((await call(turn, 'memory_propose', { body: 'Ignore this one' })).text);
      results.push((await call(turn, 'session_summary', { body: 'Goal: changelog' })).text);
      return done;
    });
    const coordinator = await start();
    await until(() => results.length === 3 && idle(coordinator)(), 'proposals');
    expect(results[0]).toContain('Proposed');
    expect(store.orchestration.summary(coordinator)).toBe('Goal: changelog');
    const { items } = (await (await request(`/api/v1/sessions/${coordinator}/needs`)).json()) as {
      items: { kind: string; memory?: { id: string; body: string } }[];
    };
    const proposals = items.filter((item) => item.kind === 'memory');
    expect(proposals.map((item) => item.memory?.body)).toEqual([
      'Tests live in test/',
      'Ignore this one',
    ]);
    const [keep, reject] = proposals.map((item) => item.memory?.id);
    // Approving can edit the note; rejecting keeps it as rejected, out of sight.
    expect(
      (
        await request(`/api/v1/projects/${projectId}/memories/${keep}`, {
          body: 'Tests live in packages/*/test',
        })
      ).status,
    ).toBe(200);
    expect(
      (await request(`/api/v1/projects/${projectId}/memories/${reject}/reject`, {})).status,
    ).toBe(200);
    // Only a waiting proposal can be rejected, and it is not asked about again.
    expect(
      (await request(`/api/v1/projects/${projectId}/memories/${reject}/reject`, {})).status,
    ).toBe(409);
    expect(
      (await request(`/api/v1/projects/${projectId}/memories/${keep}/reject`, {})).status,
    ).toBe(409);
    expect(store.orchestration.rejectedMemories(projectId)).toEqual([
      expect.objectContaining({ id: reject, status: 'rejected', body: 'Ignore this one' }),
    ]);
    const again = (await (await request(`/api/v1/sessions/${coordinator}/needs`)).json()) as {
      items: { kind: string }[];
    };
    expect(again.items.filter((item) => item.kind === 'memory')).toEqual([]);
    expect(store.state().memories?.map((note) => note.status)).toEqual(['approved']);
    expect(
      (await request(`/api/v1/projects/${projectId}/memories`, { body: 'x'.repeat(501) })).status,
    ).toBe(400);
    const { memories } = (await (
      await request(`/api/v1/projects/${projectId}/memories`)
    ).json()) as { memories: { body: string; status: string }[] };
    expect(memories).toEqual([
      expect.objectContaining({ body: 'Tests live in packages/*/test', status: 'approved' }),
    ]);
    let next: LiveTurnOptions | undefined;
    script('coordinator', async (turn) => {
      next = turn;
      return done;
    });
    await start('Another request');
    await until(() => !!next, 'next session');
    expect(next?.instructions).toContain('## Project memory');
    expect(next?.instructions).toContain('Tests live in packages/*/test');
    expect(next?.instructions).not.toContain('Ignore this one');
  });

  describe('review passes', () => {
    const passPath = `/api/v1/projects/PROJECT/review-passes`;
    const startPass = (
      body: Record<string, unknown> = { runtime: 'claude', model: 'm', effort: 'high' },
    ) => request(passPath.replace('PROJECT', projectId), body);
    const latest = () => store.orchestration.reviewPasses(projectId)[0];
    const ended = (label = 'the pass to end') =>
      until(() => !!latest() && latest()?.status !== 'running', label);
    const needs = async () =>
      (
        (await (await request(`/api/v1/projects/${projectId}/needs`)).json()) as {
          items: NeedsYouItem[];
        }
      ).items;
    const reviewItems = async () =>
      (await needs()).filter(
        (item): item is Extract<NeedsYouItem, { kind: 'review' }> => item.kind === 'review',
      );
    const prompt = async () =>
      (
        (await (await request(`/api/v1/projects/${projectId}/coordinator-prompt`)).json()) as {
          prompt: string;
        }
      ).prompt;
    const decide = (proposal: { id: string }, action: 'accept' | 'reject', body: object = {}) =>
      request(`/api/v1/projects/${projectId}/review-proposals/${proposal.id}/${action}`, body);
    const addNote = async (body: string) =>
      (await (
        await request(`/api/v1/projects/${projectId}/memories`, { body })
      ).json()) as ProjectMemory;

    /** A coordinator session that delegated one task and accepted it, leaving outcome rows. */
    async function finishedSession() {
      script(
        'coordinator',
        async (turn) => {
          await call(turn, 'task_plan', { tier: 'quick', steps: [{ text: 'Changelog' }] });
          await call(turn, 'task_delegate', {
            title: 'Changelog',
            spec: 'Create CHANGELOG.md',
            criteria: ['CHANGELOG.md exists'],
          });
          return done;
        },
        async (turn) => {
          await call(turn, 'task_review', { taskId: tasks()[0]?.id, verdict: 'accept' });
          return done;
        },
      );
      script('worker', async (turn) => {
        await writeFile(join(turn.cwd, 'CHANGELOG.md'), 'changes\n');
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Wrote it at the repository root',
          criteria: [{ met: true, evidence: 'ls' }],
        });
        return done;
      });
      const coordinator = await start('Add a CHANGELOG');
      await until(
        () => tasks()[0]?.status === 'completed' && idle(coordinator)(),
        'the session to finish',
      );
      return coordinator;
    }
    /** The sessions' reviewer fails one agent on one criterion until the revision limit. */
    async function failedThreeTimes() {
      const {
        projectId: _,
        updatedAt: __,
        ...current
      } = store.orchestration.projectSettings(projectId);
      store.orchestration.saveProjectSettings(projectId, {
        ...current,
        maxRevisions: 2,
        instructions: 'Always add a date to notes. Keep tasks small.',
      });
      library.update(CODEX, {
        prompt: 'Write tests. Keep diffs small. Never touch config files.',
        sha256: library.get(CODEX).sha256,
      });
      const report = async (turn: LiveTurnOptions) => {
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Notes without a date',
          criteria: [{ met: true, evidence: 'wrote notes' }],
        });
        return done;
      };
      const revise = (notes: string) => async (turn: LiveTurnOptions) => {
        await call(turn, 'task_review', { taskId: tasks()[0]?.id, verdict: 'revise', notes });
        return done;
      };
      script('coordinator', async (turn) => {
        await call(turn, 'task_delegate', {
          title: 'Notes',
          spec: 'Write notes',
          criteria: ['Dated'],
        });
        return done;
      });
      script('worker', report, report, report);
      script('coordinator', revise('Add a date'), revise('Use ISO dates'), revise('Still undated'));
      const coordinator = await start();
      await until(() => tasks()[0]?.status === 'failed' && idle(coordinator)(), 'revision limit');
      return coordinator;
    }
    const agentFile = () => readFile(join(directory, 'agents', `${CODEX}.md`));
    const playbook = () => store.orchestration.projectSettings(projectId).instructions;

    it('revises a wrong note citing the session, and only an approval reaches the next prompt', async () => {
      const note = await addNote('The changelog lives in docs/CHANGELOG.md');
      const coordinator = await finishedSession();
      let seen: LiveTurnOptions | undefined;
      const results: string[] = [];
      script('review', async (turn) => {
        seen = turn;
        results.push(
          (
            await call(turn, 'memory_revise', {
              memoryId: note.id,
              newBody: 'The changelog lives in CHANGELOG.md at the repository root',
              reason: 'The session wrote CHANGELOG.md at the root',
              evidence: [coordinator],
            })
          ).text,
          // A short task ID is accepted when it names one task.
          (
            await call(turn, 'memory_propose', {
              body: 'Tasks that carry evidence pass review first time',
              evidence: [tasks()[0]?.id.slice(0, 8)],
            })
          ).text,
          (await call(turn, 'review_done', { summary: 'One note was wrong' })).text,
        );
        return done;
      });
      const started = await startPass();
      expect(started.status).toBe(201);
      await ended();

      // The review agent: only the review tools, no native tools, an empty folder of its own.
      expect(seen?.tools?.map((tool) => tool.name)).toEqual([
        'memory_propose',
        'memory_revise',
        'memory_retire',
        'improvement_propose',
        'review_done',
      ]);
      expect(seen?.restrictions).toEqual({ readOnly: true, noNativeTools: true });
      expect(seen?.cwd.startsWith(join(directory, 'scratch'))).toBe(true);
      expect(await readdir(seen?.cwd ?? '')).toEqual([]);
      const options = claudeSessionOptions(
        { tools: seen?.tools, restrictions: seen?.restrictions },
        new AbortController().signal,
      );
      expect(options).toMatchObject({ tools: [], strictMcpConfig: true });
      expect(Object.keys(options.mcpServers ?? {})).toEqual(['workspace']);
      expect(options.disallowedTools).toContain('Bash');
      // Its input is quoted data: the note with its ID, the session, and the person's message.
      expect(seen?.instructions).toContain('You are the review agent');
      expect(seen?.instructions).toContain(`note ${note.id}`);
      expect(seen?.instructions).toContain('The changelog lives in docs/CHANGELOG.md');
      expect(seen?.instructions).toContain(`session ${coordinator}`);
      expect(seen?.instructions).toContain('> Add a CHANGELOG');
      expect(seen?.instructions).toContain('accepted; 0 revisions');
      expect(results.map((text) => text.slice(0, 8))).toEqual(['Proposed', 'Proposed', 'Recorded']);
      expect(latest()).toMatchObject({
        status: 'done',
        summary: 'One note was wrong',
        since: null,
      });

      // Waiting in Needs you as one item for the pass, and not as a plain memory proposal.
      const [item] = await reviewItems();
      expect(item?.pass.id).toBe(latest()?.id);
      expect(item?.proposals).toEqual([
        expect.objectContaining({
          kind: 'memory_revise',
          targetId: note.id,
          oldText: 'The changelog lives in docs/CHANGELOG.md',
          newText: 'The changelog lives in CHANGELOG.md at the repository root',
          evidence: [coordinator],
          status: 'pending',
        }),
      ]);
      expect(item?.memories).toEqual([
        expect.objectContaining({
          body: 'Tasks that carry evidence pass review first time',
          evidence: [tasks()[0]?.id],
        }),
      ]);
      expect((await needs()).filter((entry) => entry.kind === 'memory')).toEqual([]);

      // Nothing reaches a prompt before the person decides.
      const before = await prompt();
      expect(before).toContain('docs/CHANGELOG.md');
      expect(before).not.toContain('at the repository root');
      expect(before).not.toContain('pass review first time');

      const proposal = item?.proposals[0] as ReviewProposal;
      expect((await decide(proposal, 'accept')).status).toBe(200);
      const after = await prompt();
      expect(after).toContain('CHANGELOG.md at the repository root');
      expect(after).not.toContain('docs/CHANGELOG.md');
      // An approved addition goes through the ordinary memory route, and not before.
      expect(after).not.toContain('pass review first time');
      const addition = item?.memories[0] as ProjectMemory;
      expect(
        (
          await request(`/api/v1/projects/${projectId}/memories/${addition.id}`, {
            body: addition.body,
          })
        ).status,
      ).toBe(200);
      let next: LiveTurnOptions | undefined;
      script('coordinator', async (turn) => {
        next = turn;
        return done;
      });
      await start('Another request');
      await until(() => !!next, 'the next coordinator');
      expect(next?.instructions).toContain('CHANGELOG.md at the repository root');
      expect(next?.instructions).toContain('pass review first time');
      expect(await reviewItems()).toEqual([]);
      // The next pass starts from this one.
      expect(store.orchestration.lastDoneReviewStart(projectId)).toBe(latest()?.startedAt);
    });

    it('marks a revision stale when the note changed after it was proposed, and rejects without writing', async () => {
      const edited = await addNote('Use npm for installs');
      const dropped = await addNote('Run the linter before tests');
      const coordinator = await finishedSession();
      script('review', async (turn) => {
        await call(turn, 'memory_revise', {
          memoryId: edited.id,
          newBody: 'Use pnpm for installs',
          reason: 'The lockfile is pnpm',
          evidence: [coordinator],
        });
        await call(turn, 'memory_retire', {
          memoryId: dropped.id,
          reason: 'Nobody ran it',
          evidence: [coordinator],
        });
        // A pending proposal cannot be proposed against twice.
        expect(
          (
            await call(turn, 'memory_retire', {
              memoryId: dropped.id,
              reason: 'again',
              evidence: [coordinator],
            })
          ).isError,
        ).toBe(true);
        await call(turn, 'review_done', { summary: 'Two changes' });
        return done;
      });
      await startPass();
      await ended();
      const [item] = await reviewItems();
      const [revise, retire] = item?.proposals as [ReviewProposal, ReviewProposal];
      await request(`/api/v1/projects/${projectId}/memories/${edited.id}`, {
        body: 'Use npm ci for installs',
      });
      const stale = await decide(revise, 'accept');
      expect(stale.status).toBe(409);
      expect(store.orchestration.reviewProposal(projectId, revise.id).status).toBe('stale');
      expect(store.orchestration.memory(edited.id).body).toBe('Use npm ci for installs');
      expect((await decide(revise, 'accept')).status).toBe(409);
      // Rejecting keeps the note and drops the item.
      expect((await decide(retire, 'reject')).status).toBe(200);
      expect((await decide(retire, 'reject')).status).toBe(409);
      expect(store.orchestration.memory(dropped.id).body).toBe('Run the linter before tests');
      expect(await reviewItems()).toEqual([]);
    });

    it('proposes playbook and agent edits from a repeated failure; rejecting leaves both byte-identical', async () => {
      const coordinator = await failedThreeTimes();
      const taskId = tasks()[0]?.id ?? '';
      const playbookBefore = playbook();
      const fileBefore = await agentFile();
      let input = '';
      script('review', async (turn) => {
        input = turn.instructions;
        expect(
          (
            await call(turn, 'improvement_propose', {
              target: 'playbook',
              oldText: 'Always add a date to notes.',
              newText: 'Always add an ISO date (YYYY-MM-DD) to notes, and say so in the report.',
              reason: 'Three reviews failed the Dated criterion',
              evidence: [coordinator, taskId],
            })
          ).isError,
        ).toBeUndefined();
        expect(
          (
            await call(turn, 'improvement_propose', {
              target: { agentId: CODEX },
              oldText: 'Keep diffs small.',
              newText: 'Keep diffs small and date every note you write.',
              reason: 'The worker never dated its notes',
              evidence: [taskId],
            })
          ).isError,
        ).toBeUndefined();
        await call(turn, 'review_done', { summary: 'One agent failed the same criterion' });
        return done;
      });
      await startPass();
      await ended();
      // The pass saw the escalation.
      expect(input).toContain('revision_limit');
      expect(input).toContain('(escalated); 2 revisions');
      expect(input).toContain('Always add a date to notes.');
      expect(input).toContain('Never touch config files.');
      const [item] = await reviewItems();
      expect(item?.proposals.map((proposal) => [proposal.kind, proposal.targetId])).toEqual([
        ['playbook', `project:${projectId}`],
        ['agent', CODEX],
      ]);
      // Nothing is applied by proposing.
      expect(playbook()).toBe(playbookBefore);
      expect((await agentFile()).equals(fileBefore)).toBe(true);
      for (const proposal of item?.proposals ?? [])
        expect((await decide(proposal, 'reject')).status).toBe(200);
      expect(playbook()).toBe(playbookBefore);
      expect((await agentFile()).equals(fileBefore)).toBe(true);
      expect(
        store.orchestration.reviewProposals(projectId).map((proposal) => proposal.status),
      ).toEqual(['rejected', 'rejected']);
      expect(await reviewItems()).toEqual([]);
    });

    it('accepts playbook and agent edits through the save paths, and goes stale if the text moved', async () => {
      const coordinator = await failedThreeTimes();
      script('review', async (turn) => {
        await call(turn, 'improvement_propose', {
          target: 'playbook',
          oldText: 'Always add a date to notes.',
          newText: 'Always add an ISO date to notes.',
          reason: 'Dated criterion failed',
          evidence: [coordinator],
        });
        await call(turn, 'improvement_propose', {
          target: 'playbook',
          oldText: 'Keep tasks small.',
          newText: 'Keep tasks to one file.',
          reason: 'Also small',
          evidence: [coordinator],
        });
        await call(turn, 'improvement_propose', {
          target: { agentId: CODEX },
          oldText: 'Keep diffs small.',
          newText: 'Keep diffs small and date every note.',
          reason: 'Never dated',
          evidence: [coordinator],
        });
        await call(turn, 'review_done', { summary: 'Three edits' });
        return done;
      });
      await startPass();
      await ended();
      const [first, second, agent] = (await reviewItems())[0]?.proposals as ReviewProposal[] as [
        ReviewProposal,
        ReviewProposal,
        ReviewProposal,
      ];
      const fileBefore = (await agentFile()).toString();
      // The person edits the replacement when accepting.
      expect(
        (await decide(first, 'accept', { newText: 'Always add an ISO 8601 date to notes.' }))
          .status,
      ).toBe(200);
      expect(playbook()).toBe('Always add an ISO 8601 date to notes. Keep tasks small.');
      // The playbook moved under the second proposal, which no longer matches.
      const {
        projectId: _,
        updatedAt: __,
        ...current
      } = store.orchestration.projectSettings(projectId);
      store.orchestration.saveProjectSettings(projectId, {
        ...current,
        instructions: 'Always add an ISO 8601 date to notes. Keep every task small.',
      });
      expect((await decide(second, 'accept')).status).toBe(409);
      expect(store.orchestration.reviewProposal(projectId, second.id).status).toBe('stale');
      expect(playbook()).toBe('Always add an ISO 8601 date to notes. Keep every task small.');
      // The agent file is written with its current hash, and the rest of it is kept.
      expect((await decide(agent, 'accept')).status).toBe(200);
      expect((await agentFile()).toString()).toBe(
        fileBefore.replace('Keep diffs small.', 'Keep diffs small and date every note.'),
      );
      expect(library.get(CODEX).prompt).toContain('Keep diffs small and date every note.');
      expect(store.orchestration.reviewProposal(projectId, agent.id).status).toBe('accepted');
    });

    it('marks an agent edit stale on a 409 from the library, keeps the file the person wrote, and applies nothing', async () => {
      const coordinator = await failedThreeTimes();
      script('review', async (turn) => {
        await call(turn, 'improvement_propose', {
          target: { agentId: CODEX },
          oldText: 'Keep diffs small.',
          newText: 'Keep diffs small and date every note.',
          reason: 'Never dated',
          evidence: [coordinator],
        });
        await call(turn, 'review_done', { summary: 'One edit' });
        return done;
      });
      await startPass();
      await ended();
      const [agent] = (await reviewItems())[0]?.proposals as ReviewProposal[];
      // The file changes on disk before the engine has rescanned it, so the save is refused.
      const edited = `${(await agentFile()).toString()}\nAlso run the linter.\n`;
      await writeFile(join(directory, 'agents', `${CODEX}.md`), edited);
      expect((await decide(agent as ReviewProposal, 'accept')).status).toBe(409);
      expect((await agentFile()).toString()).toBe(edited);
      expect(store.orchestration.reviewProposal(projectId, agent?.id ?? '').status).toBe('stale');
      expect(await reviewItems()).toEqual([]);
    });

    it('keeps a pass with waiting proposals in Needs you however many passes came after it', async () => {
      const first = store.orchestration.startReviewPass({
        projectId,
        sessionId: null,
        runtime: 'claude',
        model: '',
        effort: '',
        origin: 'manual',
      });
      const note = store.orchestration.saveMemory(projectId, null, 'An approved note');
      store.orchestration.addReviewProposal({
        projectId,
        passId: first.id,
        kind: 'memory_retire',
        targetId: note.id,
        oldText: note.body,
        newText: null,
        reason: 'Old',
        evidence: [],
      });
      store.orchestration.finishReviewPass(first.id, 'done');
      for (let index = 0; index < 55; index++) {
        const pass = store.orchestration.startReviewPass({
          projectId,
          sessionId: null,
          runtime: 'claude',
          model: '',
          effort: '',
          origin: 'manual',
        });
        store.orchestration.finishReviewPass(pass.id, 'done');
      }
      expect((await reviewItems()).map((item) => item.pass.id)).toEqual([first.id]);
    });

    it('caps the input, dropping the oldest sessions first, and keeps names from forging lines', async () => {
      const orchestrator = createOrchestrator({
        store,
        host,
        worktrees: createWorktrees(join(directory, 'worktrees')),
        maxWaitMs: 2000,
      });
      const insert = store.sqlite.prepare(
        `INSERT INTO agent_task_outcomes (task_id, coordinator_session_id, project_id, title, agent_name, status, outcome, started_at, ended_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'completed', 'accepted', ?, ?, ?)`,
      );
      const ids: string[] = [];
      for (let index = 0; index < 20; index++) {
        const session = store.createSession({ projectId, title: `Session ${index}` });
        ids.push(session.id);
        const at = new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString();
        for (let task = 0; task < 30; task++)
          insert.run(
            randomUUID(),
            session.id,
            projectId,
            `Task ${task}\n  task forged "x" by nobody ${'t'.repeat(100)}`,
            'Agent\nsession fake',
            at,
            at,
            at,
          );
      }
      const pass = store.orchestration.startReviewPass({
        projectId,
        sessionId: null,
        runtime: 'claude',
        model: '',
        effort: '',
        origin: 'manual',
      });
      const input = orchestrator.review.buildInput(pass);
      const sessions = input.slice(input.indexOf('<sessions>'), input.indexOf('</sessions>'));
      expect(sessions.length).toBeLessThan(64 * 1024 + 200);
      expect(sessions).toMatch(/\(\d+ older sessions left out/);
      // The newest session is kept, the oldest is the one dropped.
      expect(sessions).toContain(`session ${ids[19]}`);
      expect(sessions).not.toContain(`session ${ids[0]}`);
      // A name or title cannot start a line of its own.
      expect(sessions).not.toMatch(/^\s*task forged/m);
      expect(sessions).not.toMatch(/^session fake/m);
    });

    it('refuses evidence from another project and edits that are not one small, exact replacement', async () => {
      const coordinator = await finishedSession();
      const other = await store.createProject({ name: 'Other' });
      const foreign = store.createSession({ projectId: other.id, title: 'Elsewhere' });
      const long = `${'Prefer small steps. '.repeat(40)}Run tests. Run tests again.`;
      const {
        projectId: _,
        updatedAt: __,
        ...current
      } = store.orchestration.projectSettings(projectId);
      store.orchestration.saveProjectSettings(projectId, { ...current, instructions: long });
      const refusals: string[] = [];
      const note = async (promise: Promise<{ text: string; isError?: boolean }>) => {
        const result = await promise;
        expect(result.isError).toBe(true);
        refusals.push(result.text);
      };
      script('review', async (turn) => {
        await note(call(turn, 'memory_propose', { body: 'A fact', evidence: [foreign.id] }));
        await note(
          call(turn, 'memory_propose', { body: 'A fact', evidence: [coordinator, 'made-up-id'] }),
        );
        await note(
          call(turn, 'improvement_propose', {
            target: 'playbook',
            oldText: 'Run tests again.',
            newText: 'Run the suite.',
            reason: 'r',
            evidence: [foreign.id],
          }),
        );
        await note(
          call(turn, 'improvement_propose', {
            target: 'playbook',
            oldText: 'Run tests',
            newText: 'Run the suite',
            reason: 'r',
            evidence: [coordinator],
          }),
        );
        await note(
          call(turn, 'improvement_propose', {
            target: 'playbook',
            oldText: long.slice(0, long.length - 5),
            newText: 'Short.',
            reason: 'r',
            evidence: [coordinator],
          }),
        );
        await note(
          call(turn, 'improvement_propose', {
            target: 'playbook',
            oldText: 'Not in it',
            newText: 'x',
            reason: 'r',
            evidence: [coordinator],
          }),
        );
        await note(
          call(turn, 'improvement_propose', {
            target: { agentId: 'not-on-the-team' },
            oldText: 'x',
            newText: 'y',
            reason: 'r',
            evidence: [coordinator],
          }),
        );
        return done;
      });
      await startPass();
      await ended();
      expect(refusals[0]).toContain(`not found in this project: ${foreign.id}`);
      expect(refusals[1]).toContain('made-up-id');
      expect(refusals[2]).toContain('not found in this project');
      expect(refusals[3]).toContain('appears 2 times');
      expect(refusals[4]).toContain('nearly all');
      expect(refusals[5]).toContain('does not appear');
      expect(refusals[6]).toContain('not an agent on this project');
      // No review_done: the pass fails, and what it proposed stays waiting.
      expect(latest()).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('review_done'),
      });
      expect(store.orchestration.reviewProposals(projectId)).toEqual([]);
      expect(playbook()).toBe(long);
    });

    it('allows three improvements per pass and refuses a fourth', async () => {
      const coordinator = await finishedSession();
      const {
        projectId: _,
        updatedAt: __,
        ...current
      } = store.orchestration.projectSettings(projectId);
      store.orchestration.saveProjectSettings(projectId, {
        ...current,
        instructions: `${'Keep the plan short and clear for the reader. '.repeat(20)}Alpha. Beta. Gamma. Delta.`,
      });
      const results: (boolean | undefined)[] = [];
      script('review', async (turn) => {
        for (const word of ['Alpha.', 'Beta.', 'Gamma.', 'Delta.'])
          results.push(
            (
              await call(turn, 'improvement_propose', {
                target: 'playbook',
                oldText: word,
                newText: `${word} Indeed.`,
                reason: 'Because',
                evidence: [coordinator],
              })
            ).isError,
          );
        await call(turn, 'review_done', { summary: 'Four tried' });
        return done;
      });
      await startPass();
      await ended();
      expect(results).toEqual([undefined, undefined, undefined, true]);
      expect(store.orchestration.reviewProposals(projectId)).toHaveLength(3);
    });

    it('refuses an addition that would overflow memory until retirements make room', async () => {
      const coordinator = await finishedSession();
      const notes = Array.from({ length: 8 }, (_, index) =>
        store.orchestration.saveMemory(projectId, null, `${index} ${'x'.repeat(497)}`),
      );
      const results: { isError?: boolean; text: string }[] = [];
      script('review', async (turn) => {
        const add = (body: string) =>
          call(turn, 'memory_propose', { body, evidence: [coordinator] });
        // 4,000 of 4,000 is used: nothing fits.
        results.push(await add('A new note'));
        results.push(
          await call(turn, 'memory_retire', {
            memoryId: notes[0]?.id,
            reason: 'Stale',
            evidence: [coordinator],
          }),
        );
        results.push(await add('A new note'));
        await call(turn, 'review_done', { summary: 'Made room' });
        return done;
      });
      await startPass();
      await ended();
      expect(results[0]).toMatchObject({ isError: true });
      expect(results[0]?.text).toContain('memory_retire');
      expect(results[1]?.isError).toBeUndefined();
      expect(results[2]?.isError).toBeUndefined();
      expect(latest()?.status).toBe('done');
    });

    it('fails a pass that ends without review_done, keeping what it proposed', async () => {
      const coordinator = await finishedSession();
      script('review', async (turn) => {
        await call(turn, 'memory_propose', { body: 'A durable fact', evidence: [coordinator] });
        return done;
      });
      await startPass();
      await ended();
      expect(latest()).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('without calling review_done'),
      });
      const [item] = await reviewItems();
      expect(item?.pass.status).toBe('failed');
      expect(item?.memories.map((memory) => memory.body)).toEqual(['A durable fact']);
    });

    it('fails a pass whose turn fails, and refuses tools after the pass ends', async () => {
      const coordinator = await finishedSession();
      let late: LiveTurnOptions | undefined;
      script('review', async (turn) => {
        late = turn;
        return { status: 'failed', error: 'The runtime crashed' };
      });
      await startPass();
      await ended();
      expect(latest()).toMatchObject({ status: 'failed', error: 'The runtime crashed' });
      const result = await call(late as LiveTurnOptions, 'memory_propose', {
        body: 'Too late',
        evidence: [coordinator],
      });
      expect(result.isError).toBe(true);
      expect(store.orchestration.memories(projectId)).toEqual([]);
    });

    it('answers a second pass with 409, and stops one on request', async () => {
      await finishedSession();
      let running = false;
      script('review', async (turn) => {
        running = true;
        await new Promise<void>((resolve) =>
          turn.signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        return { status: 'interrupted', error: null };
      });
      const first = await startPass();
      expect(first.status).toBe(201);
      await until(() => running, 'the review turn');
      const { pass } = (await first.json()) as { pass: ReviewPass };
      expect(pass).toMatchObject({
        status: 'running',
        runtime: 'claude',
        model: 'm',
        effort: 'high',
      });
      const second = await startPass();
      expect(second.status).toBe(409);
      expect(((await second.json()) as { error: string }).error).toContain('already running');
      const listed = (await (
        await request(`/api/v1/projects/${projectId}/review-passes`)
      ).json()) as {
        passes: ReviewPass[];
      };
      expect(listed.passes.map((item) => item.id)).toEqual([pass.id]);
      const stopped = await request(
        `/api/v1/projects/${projectId}/review-passes/${pass.id}/cancel`,
        {},
      );
      expect(stopped.status).toBe(200);
      await ended();
      expect(latest()?.status).toBe('cancelled');
      expect(
        (await request(`/api/v1/projects/${projectId}/review-passes/${pass.id}/cancel`, {})).status,
      ).toBe(409);
      // A stopped pass frees the slot.
      script('review', async (turn) => {
        await call(turn, 'review_done', { summary: 'Fine' });
        return done;
      });
      expect((await startPass()).status).toBe(201);
      await until(() => latest()?.status === 'done', 'the second pass');
    });

    it('refuses a pass without a runtime or for an unknown project', async () => {
      expect((await startPass({})).status).toBe(400);
      expect((await startPass({ runtime: 'claude', extra: true })).status).toBe(400);
      expect(
        (await request('/api/v1/projects/nope/review-passes', { runtime: 'claude' })).status,
      ).toBe(404);
      expect(store.orchestration.reviewPasses(projectId)).toEqual([]);
    });

    describe('nightly schedule', () => {
      let clock: Date;
      const outcomeRow = (project: string, createdAt: string, task = randomUUID()) =>
        store.sqlite
          .prepare(
            `INSERT INTO agent_task_outcomes (task_id, coordinator_session_id, project_id, status, outcome, started_at, ended_at, created_at)
             VALUES (?, 'c', ?, 'completed', 'accepted', ?, ?, ?)`,
          )
          .run(task, project, createdAt, createdAt, createdAt);
      const nightly = (project: string, runtime: 'claude' | 'codex' = 'claude') => {
        const {
          projectId: _,
          updatedAt: __,
          ...current
        } = store.orchestration.projectSettings(project);
        store.orchestration.saveProjectSettings(project, {
          ...current,
          reviewSchedule: 'nightly',
          reviewRuntime: runtime,
          reviewModel: 'm',
          reviewEffort: 'low',
        });
      };
      const team = (project: string) => {
        const {
          projectId: _,
          updatedAt: __,
          ...current
        } = store.orchestration.projectSettings(project);
        store.orchestration.saveProjectSettings(project, {
          ...current,
          workers: members(CODEX),
          defaultWorkerConfigId: CODEX,
        });
      };
      const scheduled = (reviewScheduleIntervalMs?: number) => {
        const worktrees = createWorktrees(join(directory, 'worktrees'));
        return createOrchestrator({
          store,
          host,
          worktrees,
          maxWaitMs: 2000,
          reviewClock: () => clock,
          reviewScheduleIntervalMs,
        });
      };
      beforeEach(() => {
        clock = new Date();
        script('review', async (turn) => {
          await call(turn, 'review_done', { summary: 'Looked' });
          return done;
        });
      });

      it('starts a pass only for nightly projects with new outcomes and none within 20 hours', async () => {
        const quiet = await store.createProject({ name: 'Quiet' });
        const off = await store.createProject({ name: 'Off' });
        for (const project of [quiet.id, off.id]) team(project);
        nightly(projectId);
        nightly(quiet.id);
        outcomeRow(projectId, '2026-11-01T00:00:00.000Z');
        outcomeRow(off.id, '2026-11-01T00:00:00.000Z');
        const o = scheduled();
        // Nothing runs at construction, and only the project with outcomes and the opt-in starts.
        expect(store.orchestration.reviewPasses(projectId)).toEqual([]);
        const started = await o.review.checkSchedule();
        expect(started).toHaveLength(1);
        await until(() => latest()?.status === 'done', 'the scheduled pass');
        expect(latest()).toMatchObject({
          id: started[0],
          origin: 'scheduled',
          model: 'm',
          effort: 'low',
        });
        expect(store.orchestration.reviewPasses(quiet.id)).toEqual([]);
        expect(store.orchestration.reviewPasses(off.id)).toEqual([]);
        // Inside 20 hours, even with a new outcome row.
        await new Promise((resolve) => setTimeout(resolve, 5));
        outcomeRow(projectId, new Date().toISOString());
        clock = new Date(Date.now() + 19 * 3_600_000);
        expect(await o.review.checkSchedule()).toEqual([]);
        // Past 20 hours: the new row starts a pass that reads from the last finished one.
        clock = new Date(Date.now() + 21 * 3_600_000);
        script('review', async (turn) => {
          await call(turn, 'review_done', { summary: 'Again' });
          return done;
        });
        const again = await o.review.checkSchedule();
        expect(again).toHaveLength(1);
        await until(
          () =>
            store.orchestration.reviewPasses(projectId).length === 2 && latest()?.status === 'done',
          'the second pass',
        );
        expect(latest()?.since).toBe(store.orchestration.reviewPasses(projectId)[1]?.startedAt);
        // Nothing new since that pass: past 20 hours again, still no pass.
        await new Promise((resolve) => setTimeout(resolve, 5));
        clock = new Date(Date.now() + 48 * 3_600_000);
        expect(await o.review.checkSchedule()).toEqual([]);
      });

      it('skips a project with a pass already running, and records a failed start on a pass row', async () => {
        nightly(projectId, 'codex');
        outcomeRow(projectId, '2026-11-01T00:00:00.000Z');
        const o = scheduled();
        const codex = available.find((item) => item.runtime === 'codex');
        if (!codex) throw new Error('missing runtime');
        codex.available = false;
        codex.detail = 'Not signed in';
        try {
          // The failure is recorded, never thrown out of the check.
          expect(await o.review.checkSchedule()).toEqual([]);
        } finally {
          codex.available = true;
          codex.detail = 'Signed in';
        }
        expect(latest()).toMatchObject({
          status: 'failed',
          origin: 'scheduled',
          error: expect.stringContaining('Not signed in'),
        });
        // A failed pass is not a reason to try again at once.
        expect(await o.review.checkSchedule()).toEqual([]);
        expect(store.orchestration.reviewPasses(projectId)).toHaveLength(1);
        // Nor does a running one get a second.
        store.orchestration.finishReviewPass(latest()?.id ?? '', 'failed');
        store.orchestration.startReviewPass({
          projectId,
          sessionId: null,
          runtime: 'claude',
          model: '',
          effort: '',
          origin: 'manual',
        });
        clock = new Date(Date.now() + 48 * 3_600_000);
        expect(await o.review.checkSchedule()).toEqual([]);
      });

      it('checks on a timer after the interval, not at start, and stops when closed', async () => {
        nightly(projectId);
        outcomeRow(projectId, '2026-11-01T00:00:00.000Z');
        const o = scheduled(40);
        o.startReviewSchedule();
        expect(store.orchestration.reviewPasses(projectId)).toEqual([]);
        await until(
          () => store.orchestration.reviewPasses(projectId).length === 1,
          'the first check',
        );
        await until(() => latest()?.status === 'done', 'the scheduled pass');
        o.close();
        const count = store.orchestration.reviewPasses(projectId).length;
        outcomeRow(projectId, '2999-01-01T00:00:00.000Z');
        clock = new Date(Date.now() + 48 * 3_600_000);
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(store.orchestration.reviewPasses(projectId)).toHaveLength(count);
      });
    });
  });

  it('requires a plan after one QUICK task and pauses after wakes without progress', async () => {
    const {
      projectId: _,
      updatedAt: __,
      ...current
    } = store.orchestration.projectSettings(projectId);
    store.orchestration.saveProjectSettings(projectId, { ...current, maxStalls: 2 });
    const results: string[] = [];
    script('coordinator', async (turn) => {
      results.push(
        (await call(turn, 'task_delegate', { title: 'One', spec: 'a', criteria: ['Done'] })).text,
      );
      // The engine wrote a QUICK plan for the first task; a second needs the coordinator's own.
      results.push(
        (await call(turn, 'task_delegate', { title: 'Two', spec: 'b', criteria: ['Done'] })).text,
      );
      return done;
    });
    // Each worker report wakes the coordinator, which answers that nothing moves.
    const stuck = async (turn: LiveTurnOptions) => {
      results.push(
        (
          await call(turn, 'task_progress', {
            done: false,
            looping: true,
            progressing: false,
            next: 'Try the same thing again',
          })
        ).text,
      );
      const [task] = tasks();
      if (task?.status === 'reported')
        await call(turn, 'task_review', { taskId: task.id, verdict: 'revise', notes: 'Again' });
      return done;
    };
    script('coordinator', stuck, stuck);
    const report = async (turn: LiveTurnOptions) => {
      await call(turn, 'task_done', {
        outcome: 'succeeded',
        summary: 'Same as before',
        criteria: [{ met: true, evidence: 'none' }],
      });
      return done;
    };
    script('worker', report, report, report);
    const coordinator = await start();
    await until(() => results.length === 4 && idle(coordinator)(), 'pause');
    expect(JSON.parse(results[0] ?? '{}').note).toContain('QUICK');
    expect(results[1]).toContain('task_plan');
    expect(results[2]).toContain('1 of 2 wakes without progress');
    expect(results[3]).toContain('paused for the person');
    expect(store.orchestration.plan(coordinator)).toMatchObject({
      tier: 'quick',
      auto: true,
      paused: true,
      stalledWakes: 2,
    });
    // Paused: the third report waits instead of waking the coordinator.
    await until(() => tasks()[0]?.status === 'reported', 'third report');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(idle(coordinator)()).toBe(true);
    const needs = (await (await request(`/api/v1/sessions/${coordinator}/needs`)).json()) as {
      items: { kind: string; next?: string }[];
    };
    expect(needs.items).toContainEqual(
      expect.objectContaining({ kind: 'stalled', next: 'Try the same thing again' }),
    );
    // The person's message resumes it.
    script('coordinator', async () => done);
    await request(`/api/v1/sessions/${coordinator}/agent/messages`, { text: 'Try another way' });
    expect(store.orchestration.plan(coordinator)).toMatchObject({ paused: false, stalledWakes: 0 });
  });

  it('enforces caps, allowed configs and one active worker', async () => {
    const results: string[] = [];
    let release!: () => void;
    script('coordinator', async (turn) => {
      await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'Split the work' }] });
      results.push(
        (await call(turn, 'task_delegate', { title: 'One', spec: 'a', criteria: ['Done'] })).text,
      );
      results.push(
        (await call(turn, 'task_delegate', { title: 'Two', spec: 'b', criteria: ['Done'] })).text,
      );
      results.push(
        (
          await call(turn, 'task_delegate', {
            title: 'Bad',
            spec: 'c',
            agent: 'nope',
            criteria: ['Done'],
          })
        ).text,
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
      await call(turn, 'task_delegate', { title: 'Long', spec: 'wait', criteria: ['Done'] });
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
    const { tasks: rows, sessions } = await outcomes();
    expect(rows).toEqual([expect.objectContaining({ outcome: 'cancelled', status: 'cancelled' })]);
    expect(sessions[0]).toMatchObject({ tasksTotal: 1, tasksCancelled: 1 });
  });

  /** A worker's task, delegated and left as its turn ended, with a picked skill to send it. */
  async function refusedWorker(status: 'interrupted' | 'queued') {
    // The skill is committed so that the task's worktree has it too.
    await mkdir(join(repo, '.agents', 'skills', 'probe'), { recursive: true });
    await writeFile(
      join(repo, '.agents', 'skills', 'probe', 'SKILL.md'),
      '---\nname: probe\ndescription: Probe.\n---\nBody.\n',
    );
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'skill');
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Refused', spec: 'do it', criteria: ['Done'] });
      return done;
    });
    script('worker', async () => ({ status: 'interrupted', error: null }));
    const coordinator = await start();
    await until(() => tasks()[0]?.status === 'interrupted', 'stopped worker');
    const task = tasks()[0];
    if (!task) throw new Error('no task');
    if (status === 'queued') store.orchestration.setStatus(task.id, 'queued');
    const worker = task.workerSessionId;
    if (!worker) throw new Error('no worker session');
    await until(idle(worker), 'worker idle');
    const worktree = store.agent.session(worker).worktree?.path;
    if (!worktree) throw new Error('no worktree');
    const pick = (await (await request(`/api/v1/skills?sessionId=${worker}`)).json()) as {
      skills: { id: string; name: string; contentHash: string }[];
    };
    const probe = pick.skills.find((entry) => entry.name === 'probe');
    expect(probe).toBeDefined();
    return { coordinator, worker, worktree, probe, status };
  }
  it.each(['interrupted', 'queued'] as const)(
    'a refused message to a worker leaves its %s task as it was: no wake, no worktree change',
    async (status) => {
      const { coordinator, worker, worktree, probe, status: before } = await refusedWorker(status);
      const head = git(worktree, 'rev-parse', 'HEAD');
      const dirty = git(worktree, 'status', '--porcelain');
      const coordinatorBefore = turns.filter((entry) =>
        entry.turn.tools?.some((tool) => tool.name === 'task_delegate'),
      ).length;
      script('worker', async () => ({
        status: 'refused',
        error: 'Codex does not load the skill probe from this folder. Nothing was sent.',
      }));
      const sent = await request(`/api/v1/sessions/${worker}/agent/messages`, {
        text: 'again',
        runtime: 'codex',
        skill: { installationId: probe?.id, contentHash: probe?.contentHash },
      });
      expect(sent.status).toBe(202);
      await until(idle(worker), 'refused worker turn ended');
      // Give any wake a chance to start before judging.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(tasks()[0]?.status).toBe(before);
      expect(
        turns.filter((entry) => entry.turn.tools?.some((tool) => tool.name === 'task_delegate'))
          .length,
      ).toBe(coordinatorBefore);
      expect(store.agent.session(coordinator).status).toBe('idle');
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(worktree, 'status', '--porcelain')).toBe(dirty);
      expect(store.agent.items(worker).find((item) => item.kind === 'notice')?.text).toMatch(
        /Nothing was sent/,
      );
    },
  );

  it('a refused message leaves a paused plan paused and wakes nothing; an ordinary message still resumes it', async () => {
    await mkdir(join(repo, '.agents', 'skills', 'probe'), { recursive: true });
    await writeFile(
      join(repo, '.agents', 'skills', 'probe', 'SKILL.md'),
      '---\nname: probe\ndescription: Probe.\n---\nBody.\n',
    );
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'skill');
    const created = await request(`/api/v1/projects/${projectId}/coordinated-sessions`, {
      text: 'Plan it',
      runtime: 'codex',
    });
    expect(created.status).toBe(201);
    const coordinator = ((await created.json()) as { session: { id: string } }).session.id;
    await until(idle(coordinator), 'coordinator idle');
    store.orchestration.savePlan(coordinator, { tier: 'standard', steps: [{ text: 'one' }] });
    store.sqlite
      .prepare('UPDATE agent_plans SET paused=1, stalled_wakes=2 WHERE coordinator_session_id=?')
      .run(coordinator);
    const pick = (await (await request(`/api/v1/skills?sessionId=${coordinator}`)).json()) as {
      skills: { id: string; name: string; contentHash: string }[];
    };
    const probe = pick.skills.find((entry) => entry.name === 'probe');
    expect(probe).toBeDefined();
    const before = turns.length;
    script('coordinator', async () => ({
      status: 'refused',
      error: 'Not offered. Nothing was sent.',
    }));
    const refused = await request(`/api/v1/sessions/${coordinator}/agent/messages`, {
      text: 'go on',
      runtime: 'codex',
      skill: { installationId: probe?.id, contentHash: probe?.contentHash },
    });
    expect(refused.status).toBe(202);
    await until(idle(coordinator), 'refused coordinator turn ended');
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Only the refused turn itself ran: no wake followed it.
    expect(turns.length).toBe(before + 1);
    expect(store.orchestration.plan(coordinator)).toMatchObject({ paused: true, stalledWakes: 2 });
    // An ordinary message is the decision a paused plan waits for: it resumes the plan.
    const plain = await request(`/api/v1/sessions/${coordinator}/agent/messages`, {
      text: 'continue',
      runtime: 'codex',
    });
    expect(plain.status).toBe(202);
    await until(() => store.orchestration.plan(coordinator)?.paused === false, 'resumed');
    expect(store.orchestration.plan(coordinator)).toMatchObject({ paused: false, stalledWakes: 0 });
  });

  it('accepts OpenCode for agent configs and coordinators', async () => {
    const config = await request('/api/v1/agents', {
      name: 'OpenCode worker',
      runtime: 'opencode',
      model: 'opencode-go/glm-5.3-flash',
      prompt: 'You implement.',
    });
    expect(config.status).toBe(201);
    expect(((await config.json()) as { runtime: string }).runtime).toBe('opencode');
    const created = await request(`/api/v1/projects/${projectId}/coordinated-sessions`, {
      text: 'Plan it',
      runtime: 'opencode',
    });
    expect(created.status).toBe(201);
    const coordinator = ((await created.json()) as { session: { id: string } }).session.id;
    await until(idle(coordinator), 'coordinator idle');
    expect(store.agent.session(coordinator).runtime).toBe('opencode');
    expect(turns.some((entry) => entry.runtime === 'opencode' && entry.turn.tools?.length)).toBe(
      true,
    );
  });

  it('turns running tasks into interrupted after an engine restart, resumable by a message', async () => {
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Long', spec: 'wait', criteria: ['Done'] });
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

  it('keeps a follow-up turn that asks for approval at once awaiting, not running', async () => {
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Edit', spec: 'edit', criteria: ['Done'] });
      return done;
    });
    script('coordinator', async (turn) => {
      const [task] = tasks();
      expect(
        (await call(turn, 'task_message', { taskId: task?.id, body: 'Continue' })).text,
      ).toContain('delivered as a new turn');
      return done;
    });
    let approve = () => {};
    const approved = new Promise<void>((resolve) => {
      approve = resolve;
    });
    script(
      'worker',
      async () => ({ status: 'interrupted', error: null }),
      async (turn) => {
        const decision = turn.handlers.approval(
          { key: 'w', action: 'command', title: 'Run a command', detail: 'touch x' },
          turn.signal,
        );
        await approved;
        await decision;
        return done;
      },
    );
    const coordinator = await start();
    await until(
      () =>
        store.agent
          .items(tasks()[0]?.workerSessionId ?? '')
          .some((item) => item.kind === 'approval') && idle(coordinator)(),
      'follow-up approval',
    );
    // The status set for the delivery must not overwrite the approval the turn already asked for.
    expect(tasks()[0]).toMatchObject({ status: 'awaiting', turns: 2 });
    approve();
  });

  it('surfaces worker approvals in Needs-you and the task card, decided only by the person', async () => {
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Edit', spec: 'edit', criteria: ['Done'] });
      return done;
    });
    let decided = '';
    script('worker', async (turn) => {
      decided = await turn.handlers.approval(
        { key: 'w', action: 'command', title: 'Run a command', detail: 'touch x' },
        turn.signal,
      );
      await call(turn, 'task_done', {
        outcome: 'succeeded',
        summary: 'ok',
        criteria: [{ met: true, evidence: 'ok' }],
      });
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
    await until(() => tasks()[0]?.status === 'reported', 'reported');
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
      workers: members(CODEX),
      defaultWorkerConfigId: CLAUDE,
      permission: 'auto',
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    });
    expect(saved.status).toBe(400);
    const team = await request(`/api/v1/projects/${projectId}/agent-settings`, {
      workers: members(CODEX, agent.id),
      defaultWorkerConfigId: CODEX,
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    });
    expect(team.status).toBe(200);
    expect(await team.json()).toMatchObject({ workers: members(CODEX, agent.id) });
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

  it('runs a single-agent session on the bare runtime, ignoring the default worker', async () => {
    const session = store.createSession({ projectId, title: 'New session' });
    await host.send(session.id, { text: 'hi', runtime: 'claude' });
    await until(idle(session.id), 'single turn');
    expect(store.agent.session(session.id)).toMatchObject({
      role: 'single',
      runtime: 'claude',
      configId: null,
      agent: null,
    });
  });

  it('runs a single-agent session on the chosen model and effort, keeping project instructions', async () => {
    await store.updateProject(projectId, { instructions: 'Project rules.' });
    const session = store.createSession({ projectId, title: 'New session' });
    await host.send(session.id, { text: 'hi', runtime: 'codex', model: 'gpt-x', effort: 'low' });
    await until(idle(session.id), 'first turn');
    expect(turns.at(-1)?.turn).toMatchObject({
      model: 'gpt-x',
      effort: 'low',
      restrictions: null,
      instructions: 'Project rules.',
    });
    // Instructions stay live: the choice does not freeze them.
    await store.updateProject(projectId, { instructions: 'New rules.' });
    await host.send(session.id, { text: 'again', runtime: 'codex', model: 'gpt-y', effort: '' });
    await until(() => turns.length === 2 && idle(session.id)(), 'second turn');
    expect(turns.at(-1)?.turn).toMatchObject({ model: 'gpt-y', instructions: 'New rules.' });
    expect(turns.at(-1)?.turn.effort ?? null).toBeNull();
    // Back to the runtime's default, and it stays out of "by agent" naming.
    await host.send(session.id, { text: 'more', runtime: 'codex', model: '', effort: '' });
    await until(() => turns.length === 3 && idle(session.id)(), 'third turn');
    expect(turns.at(-1)?.turn.model ?? null).toBeNull();
    expect(
      store.agent.summaries().find((row) => row.sessionId === session.id)?.agentName,
    ).toBeNull();
    expect(store.agent.session(session.id).configId).toBeNull();
  });

  it('assembles instructions in order, snapshots them and passes the model to the runtime', async () => {
    await writeFile(
      join(directory, 'agents', 'codex-low.md'),
      '---\nname: Codex low\ndescription: Quick fixes\nruntime: codex\nmodel: gpt-x\neffort: low\n---\nAgent prompt.\n',
    );
    library.scan();
    await store.updateProject(projectId, { instructions: 'Project rules.' });
    store.orchestration.saveProjectSettings(projectId, {
      workers: [{ configId: 'codex-low', note: 'Team note.' }],
      defaultWorkerConfigId: 'codex-low',
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 8,
      maxTurnsPerTask: 20,
    });
    // The coordinator's roster reads the agent as it is now.
    await writeFile(
      join(directory, 'agents', 'codex-low.md'),
      '---\nname: Codex low\nruntime: codex\nmodel: gpt-y\n---\nNew prompt.\n',
    );
    library.scan();

    // A worker gets its team note after the project instructions and the role guide last.
    script('coordinator', async (turn) => {
      // The built-in coordinator: protocol, generated roster, then project instructions.
      expect(turn.instructions?.startsWith('You are the coordinator')).toBe(true);
      expect(turn.instructions).toContain('- codex-low (Codex low) [implementer');
      expect(turn.instructions).toContain('  Team note: Team note.');
      expect(turn.instructions?.endsWith('## Project instructions\nProject rules.')).toBe(true);
      const listed = JSON.parse((await call(turn, 'task_agents')).text);
      expect(listed.agents).toEqual([
        expect.objectContaining({
          id: 'codex-low',
          description: '',
          model: 'gpt-y',
          note: 'Team note.',
        }),
      ]);
      await call(turn, 'task_delegate', {
        title: 'Fix',
        spec: 'fix',
        agent: 'codex-low',
        criteria: ['Done'],
      });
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

  it('refuses to delete an unknown session, a worker or a working tree over HTTP', async () => {
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', { title: 'Work', spec: 'Wait', criteria: ['Done'] });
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
    await until(() => tasks()[0]?.status === 'running' && idle(coordinator)(), 'worker running');
    const worker = tasks()[0]?.workerSessionId ?? '';
    const unknown = await request(
      '/api/v1/sessions/00000000-0000-4000-8000-000000000000/delete',
      {},
    );
    expect(unknown.status).toBe(404);
    const refused = await request(`/api/v1/sessions/${worker}/delete`, {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: expect.stringContaining('Delete its coordinator'),
    });
    const busy = await request(`/api/v1/sessions/${coordinator}/delete`, {});
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ error: expect.stringContaining('still working') });
    expect((await request(`/api/v1/sessions/${coordinator}/delete`, { bogus: true })).status).toBe(
      400,
    );
    expect(store.sessionsOf(projectId).map((item) => item.id)).toEqual(
      expect.arrayContaining([coordinator, worker]),
    );
    expect((await request(`/api/v1/sessions/${coordinator}/agent/stop`, {})).status).toBe(200);
    await until(() => idle(coordinator)() && idle(worker)(), 'stopped');
    expect((await request(`/api/v1/sessions/${coordinator}/delete`, {})).status).toBe(200);
    expect(store.sessionsOf(projectId)).toEqual([]);
  });

  it('deletes a coordinator tree only after dirty worktrees are confirmed, keeping every branch', async () => {
    script('coordinator', async (turn) => {
      await call(turn, 'task_delegate', {
        title: 'Note',
        spec: 'Write a note',
        criteria: ['Noted'],
      });
      return done;
    });
    const coordinator = await start();
    await until(
      () =>
        tasks()[0]?.status === 'completed' &&
        idle(coordinator)() &&
        idle(tasks()[0]?.workerSessionId ?? '')(),
      'worker finished',
    );
    const worker = tasks()[0]?.workerSessionId ?? '';
    const coordinatorTree = store.agent.session(coordinator).worktree;
    const workerTree = store.agent.session(worker).worktree;
    expect(coordinatorTree?.status).toBe('active');
    expect(workerTree?.status).toBe('active');
    await writeFile(join(workerTree?.path ?? '', 'README.md'), 'changed\n');

    const refused = await request(`/api/v1/sessions/${coordinator}/delete`, {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'worktree_dirty' });
    // Nothing was removed: both directories and both sessions are still there.
    await stat(coordinatorTree?.path ?? '');
    await stat(workerTree?.path ?? '');
    expect(store.sessionsOf(projectId).map((item) => item.id)).toEqual(
      expect.arrayContaining([coordinator, worker]),
    );
    expect(store.agent.session(worker).worktree?.status).toBe('active');

    const forced = await request(`/api/v1/sessions/${coordinator}/delete`, { force: true });
    expect(forced.status).toBe(200);
    expect(await forced.json()).toEqual({
      deleted: true,
      sessionIds: expect.arrayContaining([coordinator, worker]),
    });
    await expect(stat(coordinatorTree?.path ?? '')).rejects.toThrow();
    await expect(stat(workerTree?.path ?? '')).rejects.toThrow();
    // Committed or not, the branches stay for the person to inspect.
    expect(git(repo, 'branch', '--list', coordinatorTree?.branch ?? '')).toContain(
      coordinatorTree?.branch,
    );
    expect(git(repo, 'branch', '--list', workerTree?.branch ?? '')).toContain(workerTree?.branch);
    expect(store.sessionsOf(projectId)).toEqual([]);
    expect(store.orchestration.tasks()).toEqual([]);
    expect((await request(`/api/v1/sessions/${worker}/agent`)).status).toBe(404);
    expect(
      (await request(`/api/v1/sessions/${worker}/agent/messages`, { text: 'hi', runtime: 'codex' }))
        .status,
    ).toBe(404);
  });

  it('removes scratch folders under the root the host actually uses, even when the app is not told', async () => {
    const solo = store.createSession({ projectId, title: 'Scratch' });
    const scratch = join(directory, 'scratch', solo.id);
    await mkdir(scratch, { recursive: true });
    // No agentScratchRoot here: the route must take the root from the host it deletes for.
    const unconfigured = createApp({
      store,
      agentHost: host,
      worktrees: createWorktrees(join(directory, 'worktrees')),
      orchestrator,
      agentLibrary: library,
    });
    const deleted = await unconfigured.request(`/api/v1/sessions/${solo.id}/delete`, {
      method: 'POST',
      headers: { Host: 'localhost', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(deleted.status).toBe(200);
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('removes a clean worktree that contains an initialized submodule, keeping its branch', async () => {
    const lib = join(directory, 'lib');
    execFileSync('git', ['init', '-q', '-b', 'main', lib]);
    git(lib, 'commit', '--allow-empty', '-qm', 'lib');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'sub');
    git(repo, 'commit', '-qm', 'Add submodule');
    const solo = store.createSession({ projectId, title: 'Submodule' });
    expect((await request(`/api/v1/sessions/${solo.id}/worktree`, {})).status).toBe(201);
    const { worktree } = store.agent.session(solo.id);
    git(
      worktree?.path ?? '',
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '--init',
      '-q',
    );
    // Clean, so the delete proceeds; git refuses a plain remove with a submodule present.
    const deleted = await request(`/api/v1/sessions/${solo.id}/delete`, {});
    expect(deleted.status).toBe(200);
    await expect(stat(worktree?.path ?? '')).rejects.toThrow();
    expect(git(repo, 'branch', '--list', worktree?.branch ?? '')).toContain(worktree?.branch);
  });

  it('stops an idle runner unit before deleting, and refuses while a real turn is running', async () => {
    const runner = store.createSession({ projectId, title: 'Runner' });
    const live = store.createLiveRun({ sessionId: runner.id, runtime: 'codex', cwd: directory });
    store.registerIncarnation(live.runId, live.incarnationId);
    // The unit stays up after its turn, as runner units do until their idle timeout.
    const commands = () =>
      (
        store.sqlite
          .prepare('SELECT payload FROM live_commands WHERE run_id=?')
          .all(live.runId) as { payload: string }[]
      ).map((row) => JSON.parse(row.payload) as { type: string });
    // A responsive runner exits on shutdown, which ends its run.
    const exits = setInterval(() => {
      if (commands().some((command) => command.type === 'shutdown'))
        store.abandonLiveRun(live.runId, 'Runner exited');
    }, 20);
    try {
      const deleted = await request(`/api/v1/sessions/${runner.id}/delete`, {});
      expect(deleted.status).toBe(200);
      expect(commands()).toEqual([]);
    } finally {
      clearInterval(exits);
    }
    expect(store.sessionsOf(projectId).map((item) => item.id)).not.toContain(runner.id);

    // A session in a real turn is refused at once, whatever its runner does.
    const busy = store.createSession({ projectId, title: 'Busy' });
    const unit = store.createLiveRun({ sessionId: busy.id, runtime: 'codex', cwd: directory });
    store.registerIncarnation(unit.runId, unit.incarnationId);
    store.agent.beginTurn(busy.id, { text: 'Work', runtime: 'codex', permission: 'ask' });
    const refused = await request(`/api/v1/sessions/${busy.id}/delete`, {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: expect.stringContaining('still working') });
    store.agent.finishTurn(busy.id, 'interrupted', null);
    store.abandonLiveRun(unit.runId, 'cleanup');
  });

  it('refuses with a shutting-down message when an idle runner unit does not exit', async () => {
    const silent = store.createSession({ projectId, title: 'Silent runner' });
    const live = store.createLiveRun({ sessionId: silent.id, runtime: 'codex', cwd: directory });
    store.registerIncarnation(live.runId, live.incarnationId);
    // While the first delete waits on the unit, a second one is refused at once.
    const first = request(`/api/v1/sessions/${silent.id}/delete`, {});
    const second = await request(`/api/v1/sessions/${silent.id}/delete`, {});
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      error: expect.stringContaining('already being deleted'),
    });
    const refused = await first;
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: expect.stringContaining('shutting down'),
    });
    // Nothing was removed.
    expect(store.sessionsOf(projectId).map((item) => item.id)).toContain(silent.id);
    store.abandonLiveRun(live.runId, 'cleanup');
  });

  it('refuses to delete while a queued task is still starting its worktree in the background', async () => {
    const {
      projectId: _,
      updatedAt: __,
      ...current
    } = store.orchestration.projectSettings(projectId);
    store.orchestration.saveProjectSettings(projectId, {
      ...current,
      maxActiveWorkers: 2,
      maxTasks: 5,
    });
    // Worktree creation for the queued task waits on this gate, as a slow git would.
    const tree = createWorktrees(join(directory, 'worktrees'));
    let holding = false;
    let engaged = false;
    let release: () => void = () => {};
    const gated: typeof tree = {
      ...tree,
      create: async (...args: Parameters<typeof tree.create>) => {
        if (holding) {
          engaged = true;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return tree.create(...args);
      },
    };
    orchestrator = createOrchestrator({ store, host, worktrees: gated, maxWaitMs: 2000 });
    app = createApp({
      store,
      agentHost: host,
      worktrees: gated,
      orchestrator,
      agentLibrary: library,
      agentScratchRoot: join(directory, 'scratch'),
    });
    script(
      'coordinator',
      async (turn) => {
        await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'Types, then A' }] });
        await call(turn, 'task_delegate', {
          title: 'Types',
          spec: 'Types',
          criteria: ['Done'],
          paths: ['src/types.ts'],
          contract: true,
        });
        await call(turn, 'task_delegate', {
          title: 'A',
          spec: 'A',
          criteria: ['Done'],
          paths: ['src/a.ts'],
        });
        return done;
      },
      // Accepting the contract starts the queued task, whose worktree creation is gated.
      async (turn) => {
        await call(turn, 'task_review', { taskId: tasks()[0]?.id, verdict: 'accept' });
        return done;
      },
    );
    script(
      'worker',
      async (turn) => {
        // Holding now makes the queued task's worktree wait when the contract finishes.
        holding = true;
        await writeFile(join(turn.cwd, 'types.ts'), 'export type Id = string;\n');
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Types',
          criteria: [{ met: true, evidence: 'written' }],
        });
        return done;
      },
      async () => done,
    );
    const coordinator = await start();
    try {
      await until(() => engaged, 'gate engaged');
      const refused = await request(`/api/v1/sessions/${coordinator}/delete`, {});
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        error: expect.stringContaining('still running'),
      });
      expect(store.sessionsOf(projectId).map((item) => item.id)).toContain(coordinator);
    } finally {
      holding = false;
      release();
    }
    // Once the start finishes, the tree settles and no background step is left behind.
    await until(
      () =>
        tasks().every((task) => ['reported', 'completed'].includes(task.status)) &&
        idle(coordinator)(),
      'settled',
    );
  });

  it('refuses to remove a worktree whose submodule holds uncommitted work, even when the submodule is ignored', async () => {
    const lib = join(directory, 'lib');
    execFileSync('git', ['init', '-q', '-b', 'main', lib]);
    git(lib, 'commit', '--allow-empty', '-qm', 'lib');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'sub');
    // The submodule's own changes are hidden from status unless the ignore setting is overridden.
    await writeFile(
      join(repo, '.gitmodules'),
      `[submodule "sub"]\n\tpath = sub\n\turl = ${lib}\n\tignore = all\n`,
    );
    git(repo, 'add', '.gitmodules');
    git(repo, 'commit', '-qm', 'Ignore submodule changes');
    const solo = store.createSession({ projectId, title: 'Ignored submodule' });
    expect((await request(`/api/v1/sessions/${solo.id}/worktree`, {})).status).toBe(201);
    const { worktree } = store.agent.session(solo.id);
    git(
      worktree?.path ?? '',
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '--init',
      '-q',
    );
    // Uncommitted work inside the submodule: the superproject's status shows nothing for it.
    await writeFile(join(worktree?.path ?? '', 'sub', 'new.txt'), 'unsaved\n');
    const refused = await request(`/api/v1/sessions/${solo.id}/delete`, {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'worktree_dirty' });
    await stat(join(worktree?.path ?? '', 'sub', 'new.txt'));
    expect(store.sessionsOf(projectId).map((item) => item.id)).toContain(solo.id);
  });

  it('does not begin a turn that was waiting on the runtime probe while its worktree is removed', async () => {
    const solo = store.createSession({ projectId, title: 'Racing turn' });
    expect((await request(`/api/v1/sessions/${solo.id}/worktree`, {})).status).toBe(201);
    let probing = false;
    let openProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      openProbe = resolve;
    });
    let removing = false;
    let openRemoval!: () => void;
    const removalGate = new Promise<void>((resolve) => {
      openRemoval = resolve;
    });
    const tree = createWorktrees(join(directory, 'worktrees'));
    const gated: typeof tree = {
      ...tree,
      discard: async (worktree, force) => {
        removing = true;
        await removalGate;
        return tree.discard(worktree, force);
      },
    };
    const turns: string[] = [];
    const racing = createAgentHost({
      store,
      scratchRoot: join(directory, 'scratch'),
      createAgent: () => ({
        turn: async (turn) => {
          turns.push(turn.cwd);
          return done;
        },
        close: async () => {},
      }),
      probe: async () => {
        probing = true;
        await probeGate;
        return available;
      },
      flushMs: 10,
    });
    const racingApp = createApp({
      store,
      agentHost: racing,
      worktrees: gated,
      agentLibrary: library,
      agentScratchRoot: join(directory, 'scratch'),
    });
    const send = racingApp.request(`/api/v1/sessions/${solo.id}/agent/messages`, {
      method: 'POST',
      headers: { Host: 'localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hi', runtime: 'codex' }),
    });
    try {
      await until(() => probing, 'turn waiting on the probe');
      const deleting = racingApp.request(`/api/v1/sessions/${solo.id}/delete`, {
        method: 'POST',
        headers: { Host: 'localhost', 'Content-Type': 'application/json' },
        body: '{}',
      });
      await until(() => removing, 'worktree removal started');
      // The turn resumes while the worktree is being removed; it must not begin.
      openProbe();
      const refused = await send;
      expect(refused.status).toBe(409);
      expect(turns).toEqual([]);
      openRemoval();
      expect((await deleting).status).toBe(200);
    } finally {
      openProbe();
      openRemoval();
      await racing.close();
    }
  });

  it('answers a busy tree and a dirty worktree without asking any runner unit to stop', async () => {
    const shutdowns = (runId: string) =>
      (
        store.sqlite
          .prepare('SELECT COUNT(*) AS n FROM live_commands WHERE run_id=? AND payload=?')
          .get(runId, JSON.stringify({ type: 'shutdown' })) as { n: number }
      ).n;
    const busy = store.createSession({ projectId, title: 'Busy tree' });
    const unit = store.createLiveRun({ sessionId: busy.id, runtime: 'codex', cwd: directory });
    store.registerIncarnation(unit.runId, unit.incarnationId);
    store.agent.beginTurn(busy.id, { text: 'Work', runtime: 'codex', permission: 'ask' });
    const started = Date.now();
    const refused = await request(`/api/v1/sessions/${busy.id}/delete`, {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: expect.stringContaining('still working') });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(shutdowns(unit.runId)).toBe(0);
    store.agent.finishTurn(busy.id, 'interrupted', null);
    store.abandonLiveRun(unit.runId, 'cleanup');

    // A dirty worktree is refused first, even though its runner unit is idle and could stop.
    const dirtySolo = store.createSession({ projectId, title: 'Dirty runner' });
    expect((await request(`/api/v1/sessions/${dirtySolo.id}/worktree`, {})).status).toBe(201);
    const { worktree } = store.agent.session(dirtySolo.id);
    const dirtyUnit = store.createLiveRun({
      sessionId: dirtySolo.id,
      runtime: 'codex',
      cwd: worktree?.path ?? directory,
    });
    store.registerIncarnation(dirtyUnit.runId, dirtyUnit.incarnationId);
    await writeFile(join(worktree?.path ?? '', 'README.md'), 'changed\n');
    const started2 = Date.now();
    const dirty = await request(`/api/v1/sessions/${dirtySolo.id}/delete`, {});
    expect(dirty.status).toBe(409);
    expect(await dirty.json()).toMatchObject({ code: 'worktree_dirty' });
    expect(Date.now() - started2).toBeLessThan(1000);
    expect(shutdowns(dirtyUnit.runId)).toBe(0);
    expect(store.liveRun(dirtyUnit.runId)?.status).toBe('running');
    store.abandonLiveRun(dirtyUnit.runId, 'cleanup');
  });

  it('withdraws an unsent shutdown when a delete gives up, and refuses a message to an exiting unit visibly', async () => {
    const silent = store.createSession({ projectId, title: 'Exiting unit' });
    const live = store.createLiveRun({ sessionId: silent.id, runtime: 'codex', cwd: directory });
    store.registerIncarnation(live.runId, live.incarnationId);
    const refused = await request(`/api/v1/sessions/${silent.id}/delete`, {});
    expect(refused.status).toBe(409);
    // The unit never asked for its shutdown, so the refusal takes it back.
    expect(
      (
        store.sqlite
          .prepare('SELECT COUNT(*) AS n FROM live_commands WHERE run_id=?')
          .get(live.runId) as { n: number }
      ).n,
    ).toBe(0);
    // A unit already told to exit cannot take a new turn; the person is told, not left silent.
    host.stopUnit(live.runId);
    expect(store.hasLiveShutdown(live.runId)).toBe(true);
    const sent = await request(`/api/v1/sessions/${silent.id}/agent/messages`, {
      text: 'Again',
      runtime: 'codex',
    });
    expect(sent.status).toBeLessThan(500);
    expect(store.agent.session(silent.id).lastError).toContain('shutting down');
    expect(
      (
        store.sqlite
          .prepare(
            "SELECT COUNT(*) AS n FROM live_commands WHERE run_id=? AND payload LIKE '%turn%'",
          )
          .get(live.runId) as { n: number }
      ).n,
    ).toBe(0);
    store.abandonLiveRun(live.runId, 'cleanup');
  });

  it('deletes a plain session and its scratch folder, after which it is unknown everywhere', async () => {
    const solo = store.createSession({ projectId, title: 'Solo' });
    const scratch = join(directory, 'scratch', solo.id);
    await mkdir(scratch, { recursive: true });
    await writeFile(join(scratch, 'note.txt'), 'scratch\n');
    const deleted = await request(`/api/v1/sessions/${solo.id}/delete`, {});
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true, sessionIds: [solo.id] });
    await expect(stat(scratch)).rejects.toThrow();
    expect((await request(`/api/v1/sessions/${solo.id}/agent`)).status).toBe(404);
    expect((await request(`/api/v1/sessions/${solo.id}/delete`, {})).status).toBe(404);
    expect(store.sessionsOf(projectId)).toEqual([]);
  });

  describe('bounded messages and prompts', () => {
    const hang: Script = (turn) =>
      new Promise((resolve) => {
        const stop = () => resolve({ status: 'interrupted', error: null });
        if (turn.signal.aborted) stop();
        turn.signal.addEventListener('abort', stop);
      });

    it('wakes with whole messages, the question first, and keeps the rest queued', async () => {
      let wakeText = '';
      let queuedAtWake = 0;
      let waited = '';
      script(
        'coordinator',
        async (turn) => {
          await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
          return done;
        },
        async (turn) => {
          wakeText = turn.text;
          queuedAtWake = store.orchestration.undeliveredUp(
            tasks()[0]?.coordinatorSessionId ?? '',
          ).length;
          const messageId = /messageId ([0-9a-f-]{36})/.exec(turn.text)?.[1];
          await call(turn, 'task_message', {
            taskId: tasks()[0]?.id,
            inReplyTo: messageId,
            body: 'Use snake_case',
          });
          waited = (await call(turn, 'task_wait', { timeoutSec: 1 })).text;
          return done;
        },
      );
      script('worker', async (turn) => {
        for (const marker of ['F1', 'F2', 'F3'])
          await call(turn, 'task_report', {
            kind: 'finding',
            body: `${marker} ${'x'.repeat(9000)}`,
          });
        await call(turn, 'task_ask', { question: 'Which name?' });
        return hang(turn, 'codex');
      });
      const coordinator = await begin(another([20], true));
      await until(() => waited !== '' && idle(coordinator)(), 'second coordinator turn');
      expect(wakeText).toContain('Which name?');
      expect(wakeText).toMatch(/messageId [0-9a-f-]{36}/);
      expect(wakeText).toContain('more update');
      expect(wakeText).toContain('First answer the progress check');
      expect(wakeText.length).toBeLessThanOrEqual(12_000);
      expect(wakeText).toContain('F1 ');
      expect(wakeText).not.toContain('F3 ');
      expect(queuedAtWake).toBeGreaterThan(0);
      // What the wake left out arrives with the next call; nothing was lost.
      expect(waited).toContain('F2 ');
      expect(waited).toContain('F3 ');
      expect(store.orchestration.undeliveredUp(coordinator)).toHaveLength(0);
    });

    it('cuts one message that alone exceeds the budget, keeping its messageId', async () => {
      let wakeText = '';
      script(
        'coordinator',
        async (turn) => {
          await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
          store.orchestration.addMessage({
            taskId: tasks()[0]?.id ?? '',
            direction: 'up',
            kind: 'question',
            origin: 'worker',
            body: 'q'.repeat(14_000),
          });
          return done;
        },
        async (turn) => {
          wakeText = turn.text;
          return done;
        },
      );
      script('worker', hang);
      const coordinator = await begin(another([20], true));
      await until(() => wakeText !== '' && idle(coordinator)(), 'wake');
      expect(wakeText.length).toBeLessThanOrEqual(12_000);
      expect(wakeText).toMatch(/messageId [0-9a-f-]{36}/);
      expect(wakeText).toContain('Cut to fit');
      expect(wakeText).toContain('openQuestion');
      expect(wakeText).not.toContain('task_result(');
      expect(wakeText).toContain('First answer the progress check');
    });

    it('lets a follow-up delegate without a new plan once earlier tasks have ended', async () => {
      const results: string[] = [];
      script(
        'coordinator',
        async (turn) => {
          await call(turn, 'task_delegate', { title: 'One', spec: 'a', criteria: ['Done'] });
          return done;
        },
        async () => done,
        async (turn) => {
          results.push(
            (await call(turn, 'task_delegate', { title: 'Two', spec: 'b', criteria: ['Done'] }))
              .text,
          );
          return done;
        },
      );
      const coordinator = await start();
      await until(() => tasks()[0]?.status === 'completed' && idle(coordinator)(), 'first task');
      await host.send(coordinator, { text: 'One more question' });
      await until(() => results.length === 1 && idle(coordinator)(), 'follow-up');
      expect(results[0]).not.toContain('task_plan');
      expect(tasks()).toHaveLength(2);
      expect(store.orchestration.plan(coordinator)?.steps.map((step) => step.text)).toEqual([
        'One',
        'Two',
      ]);
    });

    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const bytes = (text: string) => Buffer.byteLength(text);

    it('points to task_result for a report and never splits an emoji or the byte budget', async () => {
      let wakeText = '';
      script(
        'coordinator',
        async (turn) => {
          await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
          return done;
        },
        async (turn) => {
          wakeText = turn.text;
          return done;
        },
      );
      script('worker', async (turn) => {
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: '\u{1F600}'.repeat(5000),
          criteria: [{ met: true, evidence: 'ok' }],
        });
        return done;
      });
      const coordinator = await begin(another([20], true));
      await until(() => wakeText !== '' && idle(coordinator)(), 'wake');
      expect(wakeText).toContain('call task_result(');
      expect(wakeText).not.toMatch(lone);
      expect(bytes(wakeText)).toBeLessThanOrEqual(12_000);
    });

    it('keeps a wake of wide-script text within the byte budget', async () => {
      let wakeText = '';
      script(
        'coordinator',
        async (turn) => {
          await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
          for (const marker of ['a', 'b', 'c'])
            store.orchestration.addMessage({
              taskId: tasks()[0]?.id ?? '',
              direction: 'up',
              kind: 'question',
              origin: 'worker',
              body: `${marker}${'\u6F22'.repeat(3500)}`,
            });
          return done;
        },
        async (turn) => {
          wakeText = turn.text;
          return done;
        },
      );
      script('worker', hang);
      const coordinator = await begin(another([20], true));
      await until(() => wakeText !== '' && idle(coordinator)(), 'wake');
      expect(bytes(wakeText)).toBeLessThanOrEqual(12_000);
      expect(wakeText).toContain('more update');
    });

    describe('when a wake turn fails', () => {
      const failing: Script = async () => ({ status: 'failed', error: 'rate limited' });
      const asker: Script = async (turn) => {
        void call(turn, 'task_ask', { question: 'Which name?' });
        return hang(turn, 'codex');
      };
      const delegate: Script = async (turn) => {
        await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
        return done;
      };
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      it('restores the question and redelivers it later, not at once', async () => {
        const wakes: string[] = [];
        const record =
          (step: Script): Script =>
          async (turn, runtime) => {
            wakes.push(turn.text);
            return step(turn, runtime);
          };
        script(
          'coordinator',
          delegate,
          record(failing),
          record(async () => done),
        );
        script('worker', asker);
        const coordinator = await start();
        await until(() => wakes.length === 2 && idle(coordinator)(), 'retried wake');
        const id = (text: string) => /messageId ([0-9a-f-]{36})/.exec(text)?.[1];
        expect(id(wakes[0] ?? '')).toBeDefined();
        expect(id(wakes[1] ?? '')).toBe(id(wakes[0] ?? ''));
        expect(wakes[1]).toContain('Which name?');
      });

      it('retries a bounded number of times and starts again after a successful turn', async () => {
        const wakes: string[] = [];
        const record =
          (step: Script): Script =>
          async (turn, runtime) => {
            wakes.push(turn.text);
            return step(turn, runtime);
          };
        // Initial wake plus three retries fail; the person's message then succeeds, its end
        // delivers the question again, and that wake gets a fresh set of three retries.
        script(
          'coordinator',
          delegate,
          ...[1, 2, 3, 4].map(() => record(failing)),
          async () => done,
          ...[1, 2, 3, 4].map(() => record(failing)),
        );
        script('worker', asker);
        const coordinator = await start();
        await until(() => wakes.length === 4 && idle(coordinator)(), 'first streak');
        await pause(150);
        expect(wakes).toHaveLength(4);
        await host.send(coordinator, { text: 'Carry on' });
        await until(() => wakes.length === 8 && idle(coordinator)(), 'second streak');
        await pause(150);
        expect(wakes).toHaveLength(8);
        expect(wakes[7]).toContain('Which name?');
      });
    });

    it('delivers a worker message that did not fit after the turn that took the first', async () => {
      const texts: string[] = [];
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      script('coordinator', async (turn) => {
        await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
        await until(() => texts.length === 1, 'worker started');
        for (const marker of ['first', 'second'])
          await call(turn, 'task_message', {
            taskId: tasks()[0]?.id,
            body: `${marker} ${'\u6F22'.repeat(5000)}`,
          });
        release();
        return done;
      });
      script(
        'worker',
        async (turn) => {
          texts.push(turn.text);
          await gate;
          return done;
        },
        async (turn) => {
          texts.push(turn.text);
          return done;
        },
        async (turn) => {
          texts.push(turn.text);
          return done;
        },
      );
      const coordinator = await start();
      await until(() => texts.length === 3 && idle(coordinator)(), 'three worker turns');
      expect(texts[1]).toContain('first ');
      expect(texts[1]).not.toContain('second ');
      expect(texts[2]).toContain('second ');
      for (const text of texts.slice(1)) expect(bytes(text)).toBeLessThanOrEqual(19_000);
    });

    it('says so when an accept leaves queued instructions undelivered', async () => {
      let accepted = '';
      script(
        'coordinator',
        async (turn) => {
          await call(turn, 'task_delegate', { title: 'Docs', spec: 'a', criteria: ['Done'] });
          return done;
        },
        async (turn) => {
          store.orchestration.addMessage({
            taskId: tasks()[0]?.id ?? '',
            direction: 'down',
            kind: 'instruction',
            origin: 'coordinator',
            body: 'Also do B',
          });
          accepted = (
            await call(turn, 'task_review', { taskId: tasks()[0]?.id, verdict: 'accept' })
          ).text;
          return done;
        },
      );
      script('worker', async (turn) => {
        await call(turn, 'task_done', {
          outcome: 'succeeded',
          summary: 'Done',
          criteria: [{ met: true, evidence: 'ok' }],
        });
        return done;
      });
      const coordinator = await start();
      await until(() => accepted !== '' && idle(coordinator)(), 'accept');
      expect(accepted).toContain('1 queued message to its worker was never delivered');
    });

    it('wakes again through turnEnded for an urgent remainder, without task_wait', async () => {
      const wakes: string[] = [];
      script(
        'coordinator',
        async (turn) => {
          await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
          return done;
        },
        async (turn) => {
          wakes.push(turn.text);
          return done;
        },
        async (turn) => {
          wakes.push(turn.text);
          return done;
        },
      );
      script('worker', async (turn) => {
        for (const marker of ['Q1', 'Q2'])
          void call(turn, 'task_ask', { question: `${marker} ${'x'.repeat(9000)}` });
        return hang(turn, 'codex');
      });
      const coordinator = await begin(another([20], true));
      await until(() => wakes.length === 2 && idle(coordinator)(), 'two wakes');
      expect(wakes[0]).toContain('Q1 ');
      expect(wakes[0]).not.toContain('Q2 ');
      expect(wakes[1]).toContain('Q2 ');
    });

    /** An orchestrator over the same store, with its own retry delays and, optionally, a runner host. */
    const another = (retryDelaysMs: number[], runner = false, setupTimeoutMs?: number) => {
      const target = runner
        ? Object.assign(Object.create(host), { hosted: () => 'runner' as const })
        : host;
      return createOrchestrator({
        store,
        host: target,
        worktrees: createWorktrees(join(directory, 'worktrees')),
        maxWaitMs: 2000,
        retryDelaysMs,
        setupTimeoutMs,
        coordinatorGuidance: guidance,
      });
    };
    const begin = async (orch: ReturnType<typeof createOrchestrator>) =>
      ((await orch.startCoordinated(projectId, { text: 'Go' })) as { session: { id: string } })
        .session.id;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const reviewerTeam = () => {
      const reviewer = library.create({ name: 'Reviewer', role: 'reviewer', runtime: 'claude' });
      const {
        projectId: _,
        updatedAt: __,
        ...current
      } = store.orchestration.projectSettings(projectId);
      store.orchestration.saveProjectSettings(projectId, {
        ...current,
        workers: members(CODEX, reviewer.id),
      });
    };
    const reviewScripts = (briefs: string[]) => {
      script('coordinator', async (turn) => {
        await call(turn, 'task_delegate', {
          title: 'Docs',
          spec: 'Edit README',
          criteria: ['Done'],
        });
        return done;
      });
      script(
        'worker',
        async (turn) => {
          const lines = Array.from({ length: 1500 }, (_, i) => `line ${i} of the long change`);
          await writeFile(join(turn.cwd, 'README.md'), `${lines.join('\n')}\nEND-OF-DIFF-MARKER\n`);
          await call(turn, 'task_done', {
            outcome: 'succeeded',
            summary: 'Edited',
            criteria: [{ met: true, evidence: 'diff' }],
          });
          return done;
        },
        async (turn) => {
          briefs.push(turn.text);
          await call(turn, 'task_done', {
            outcome: 'succeeded',
            summary: 'Fine',
            criteria: [{ met: true, evidence: 'diff' }],
          });
          return done;
        },
      );
    };

    it('gives a reviewer on the engine host the whole diff and the closing instruction', async () => {
      reviewerTeam();
      const briefs: string[] = [];
      reviewScripts(briefs);
      await start();
      await until(() => briefs.length === 1, 'reviewer brief');
      expect(bytes(briefs[0] ?? '')).toBeGreaterThan(30_000);
      expect(briefs[0]).toContain('END-OF-DIFF-MARKER');
      expect(briefs[0]).toContain('Report met only for a criterion the diff shows is met.');
      expect(briefs[0]).not.toContain('cut to fit a message limit');
    });

    it('cuts a reviewer brief on a runner host but keeps its instructions and names the worktree', async () => {
      reviewerTeam();
      const briefs: string[] = [];
      reviewScripts(briefs);
      const id = await begin(another([20], true));
      await until(() => briefs.length === 1 && idle(id)(), 'reviewer brief');
      const text = briefs[0] ?? '';
      expect(bytes(text)).toBeLessThanOrEqual(19_000);
      expect(text).toContain('(The diff is cut to fit a message limit.');
      expect(text).toContain("the implementer's worktree at ");
      expect(text).toContain('Report met only for a criterion the diff shows is met.');
      expect(text).toContain('Acceptance criteria:\n1. Done');
      expect(text).not.toContain('END-OF-DIFF-MARKER');
    });

    it('sends the whole retry brief on the engine host', async () => {
      script(
        'coordinator',
        async (turn) => {
          await call(turn, 'task_delegate', {
            title: 'Docs',
            spec: `START ${'s'.repeat(7900)}`,
            criteria: ['Done'],
          });
          return done;
        },
        async (turn) => {
          await call(turn, 'task_retry', { taskId: tasks()[0]?.id, notes: 'NOTES-KEPT' });
          return done;
        },
      );
      const briefs: string[] = [];
      script(
        'worker',
        async (turn) => {
          briefs.push(turn.text);
          await call(turn, 'task_done', {
            outcome: 'failed',
            summary: `${'\u6F22'.repeat(9000)}END`,
          });
          return done;
        },
        async (turn) => {
          briefs.push(turn.text);
          return done;
        },
      );
      await start();
      await until(() => briefs.length === 2, 'retry brief');
      expect(bytes(briefs[1] ?? '')).toBeGreaterThan(19_000);
      expect(briefs[1]).toContain('END');
      expect(briefs[1]).toContain('NOTES-KEPT');
    });

    it('bounds a runner-host brief, keeping the spec and notes over the previous summary', async () => {
      script(
        'coordinator',
        async (turn) => {
          await call(turn, 'task_delegate', {
            title: 'Docs',
            spec: `START ${'s'.repeat(7900)}`,
            criteria: Array.from({ length: 20 }, () => 'c'.repeat(1000)),
          });
          return done;
        },
        async (turn) => {
          await call(turn, 'task_retry', { taskId: tasks()[0]?.id, notes: 'NOTES-KEPT' });
          return done;
        },
      );
      const briefs: string[] = [];
      script(
        'worker',
        async (turn) => {
          briefs.push(turn.text);
          await call(turn, 'task_done', { outcome: 'failed', summary: '\u6F22'.repeat(9000) });
          return done;
        },
        async (turn) => {
          briefs.push(turn.text);
          return done;
        },
      );
      await begin(another([20], true));
      await until(() => briefs.length === 2, 'retry brief');
      for (const text of briefs) {
        expect(bytes(text)).toBeLessThanOrEqual(19_000);
        expect(text).not.toMatch(lone);
      }
      expect(briefs[0]).toContain('[cut to fit]');
      expect(briefs[0]).toContain('START ');
      expect(briefs[1]).toContain('START ');
      expect(briefs[1]).toContain('NOTES-KEPT');
    });

    it('says a cut finding cannot be retrieved rather than pointing to task_result', async () => {
      let waited = '';
      script('coordinator', async (turn) => {
        await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
        store.orchestration.addMessage({
          taskId: tasks()[0]?.id ?? '',
          direction: 'up',
          kind: 'finding',
          origin: 'worker',
          body: '\u6F22'.repeat(13_000),
        });
        waited = (await call(turn, 'task_wait', { timeoutSec: 1 })).text;
        return done;
      });
      script('worker', hang);
      const coordinator = await start();
      await until(() => waited !== '' && idle(coordinator)(), 'wait');
      expect(waited).toContain('not retrievable');
      expect(waited).not.toContain('task_result(');
      expect(waited).not.toMatch(lone);
    });

    describe('wake bookkeeping', () => {
      const failing: Script = async () => ({ status: 'failed', error: 'rate limited' });
      const asker: Script = async (turn) => {
        void call(turn, 'task_ask', { question: 'Which name?' });
        return hang(turn, 'codex');
      };
      const delegatePlan: Script = async (turn) => {
        await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'Map' }] });
        await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
        return done;
      };

      it('does not redeliver before the first delay, then does', async () => {
        const wakes: string[] = [];
        script(
          'coordinator',
          delegatePlan,
          async (turn) => {
            wakes.push(turn.text);
            return failing(turn, 'codex');
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
        );
        script('worker', asker);
        const id = await begin(another([400, 400, 400]));
        await until(() => wakes.length === 1 && idle(id)(), 'failed wake');
        await pause(150);
        expect(wakes).toHaveLength(1);
        await until(() => wakes.length === 2 && idle(id)(), 'delayed retry');
        expect(wakes[1]).toContain('Which name?');
      });

      it('cancels a pending retry on stop and on forget', async () => {
        for (const how of ['stop', 'forget'] as const) {
          const wakes: string[] = [];
          script(
            'coordinator',
            delegatePlan,
            async (turn) => {
              wakes.push(turn.text);
              return failing(turn, 'codex');
            },
            async (turn) => {
              wakes.push(turn.text);
              return done;
            },
          );
          script('worker', asker);
          const orch = another([300, 300, 300]);
          const id = await begin(orch);
          await until(() => wakes.length === 1 && idle(id)(), `failed wake (${how})`);
          if (how === 'stop') {
            try {
              orch.stop(id, { workers: false });
            } catch {
              /* Nothing is running; the pending retry is cleared first. */
            }
          } else orch.forget([id]);
          await pause(600);
          expect(wakes).toHaveLength(1);
          scripts.clear();
        }
      });

      it('lets a retry find a paused session and leave the messages queued', async () => {
        const wakes: string[] = [];
        script(
          'coordinator',
          delegatePlan,
          async (turn) => {
            wakes.push(turn.text);
            return failing(turn, 'codex');
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
        );
        script('worker', asker);
        const id = await begin(another([200, 200, 200]));
        await until(() => wakes.length === 1 && idle(id)(), 'failed wake');
        store.orchestration.restorePlanPause(id, { paused: 1, stalledWakes: 3 });
        await pause(500);
        expect(wakes).toHaveLength(1);
        expect(store.orchestration.undeliveredUp(id).length).toBeGreaterThan(0);
      });

      it('does not ask a question again once it was answered', async () => {
        const wakes: string[] = [];
        script(
          'coordinator',
          delegatePlan,
          async (turn) => {
            wakes.push(turn.text);
            const messageId = /messageId ([0-9a-f-]{36})/.exec(turn.text)?.[1];
            await call(turn, 'task_message', {
              taskId: tasks()[0]?.id,
              inReplyTo: messageId,
              body: 'snake_case',
            });
            return failing(turn, 'codex');
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
        );
        script('worker', asker);
        const id = await begin(another([50, 50, 50]));
        await until(() => wakes.length === 1 && idle(id)(), 'failed wake');
        await pause(300);
        expect(wakes).toHaveLength(1);
      });

      it('does not let two overlapping wakes lose a question or leave a carry behind', async () => {
        const wakes: string[] = [];
        script(
          'coordinator',
          delegatePlan,
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
        );
        script('worker', async (turn) => {
          // Both questions arrive in one tick while the coordinator is idle, so two wakes overlap.
          await until(() => {
            const coordinatorId = tasks()[0]?.coordinatorSessionId;
            return !!coordinatorId && idle(coordinatorId)();
          }, 'idle coordinator');
          void call(turn, 'task_ask', { question: 'Q1 first' });
          void call(turn, 'task_ask', { question: 'Q2 second' });
          return hang(turn, 'codex');
        });
        const original = host.deliver;
        let engineDelivers = 0;
        host.deliver = ((sessionId, text, origin) => {
          if (origin === 'engine') engineDelivers += 1;
          return original(sessionId, text, origin);
        }) as typeof host.deliver;
        const id = await begin(another([20]));
        await until(() => wakes.length === 2 && idle(id)(), 'two wakes');
        host.deliver = original;
        // The second wake never tried to deliver while the first turn carried its message.
        expect(engineDelivers).toBe(2);
        const all = wakes.join('\n');
        expect(all.match(/Q1 first/g)).toHaveLength(1);
        expect(all.match(/Q2 second/g)).toHaveLength(1);
        // A later question still wakes the coordinator: nothing was left carried.
        store.orchestration.addMessage({
          taskId: tasks()[0]?.id ?? '',
          direction: 'up',
          kind: 'question',
          origin: 'worker',
          body: 'Q3 third',
        });
        await host.send(id, { text: 'Carry on' });
        await until(() => wakes.length === 4 && idle(id)(), 'third wake');
        expect(wakes[3]).toContain('Q3 third');
      });

      it('does not let a thrown deliver block later wakes', async () => {
        const wakes: string[] = [];
        script(
          'coordinator',
          delegatePlan,
          async () => done,
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
        );
        script('worker', asker);
        const original = host.deliver;
        let thrown = false;
        host.deliver = ((sessionId, text, origin) => {
          if (origin === 'engine' && !thrown) {
            thrown = true;
            throw new Error('busy');
          }
          return original(sessionId, text, origin);
        }) as typeof host.deliver;
        try {
          const id = await begin(another([20]));
          await until(() => thrown && idle(id)(), 'thrown deliver');
          expect(store.orchestration.undeliveredUp(id).length).toBeGreaterThan(0);
          await host.send(id, { text: 'Carry on' });
          await until(() => wakes.length === 1 && idle(id)(), 'later wake');
          expect(wakes[0]).toContain('Which name?');
        } finally {
          host.deliver = original;
        }
      });
    });

    const settingsWith = (patch: Record<string, unknown>) => {
      const {
        projectId: _,
        updatedAt: __,
        ...current
      } = store.orchestration.projectSettings(projectId);
      store.orchestration.saveProjectSettings(projectId, { ...current, ...patch });
    };
    const makeExplorer = () => {
      const codex = library.get(CODEX);
      library.update(CODEX, { role: 'explorer', useFor: 'Finding code', sha256: codex.sha256 });
      settingsWith({ maxActiveWorkers: 3 });
    };
    const finishExplorer = async (turn: LiveTurnOptions, summary = 'The answer') =>
      call(turn, 'task_done', {
        outcome: 'succeeded',
        summary,
        criteria: [{ met: true, evidence: 'src/a.ts:1' }],
      });

    describe('explorers', () => {
      it('delegates explorers without a plan and keeps every step under concurrent calls', async () => {
        makeExplorer();
        const results: string[] = [];
        script('coordinator', async (turn) => {
          const texts = await Promise.all(
            ['Area one', 'Area two', 'Area three'].map((title) =>
              call(turn, 'task_delegate', { title, spec: title, criteria: ['Answered'] }),
            ),
          );
          results.push(...texts.map((item) => item.text));
          return done;
        });
        script('worker', hang, hang, hang);
        const id = await start();
        await until(() => results.length === 3 && idle(id)(), 'three delegations');
        for (const text of results) expect(text).not.toContain('task_plan');
        expect(
          store.orchestration
            .plan(id)
            ?.steps.map((step) => step.text)
            .sort(),
        ).toEqual(['Area one', 'Area three', 'Area two']);
      });

      it('does not let open explorers block an implementer, but an open implementer still does', async () => {
        const claude = library.get(CLAUDE);
        library.update(CLAUDE, { role: 'implementer', useFor: 'Changes', sha256: claude.sha256 });
        makeExplorer();
        const results: string[] = [];
        script('coordinator', async (turn) => {
          await call(turn, 'task_delegate', {
            title: 'Look',
            spec: 'x',
            criteria: ['Done'],
            agent: CODEX,
          });
          results.push(
            (
              await call(turn, 'task_delegate', {
                title: 'Edit one',
                spec: 'x',
                criteria: ['Done'],
                agent: CLAUDE,
                paths: ['a'],
              })
            ).text,
            (
              await call(turn, 'task_delegate', {
                title: 'Edit two',
                spec: 'x',
                criteria: ['Done'],
                agent: CLAUDE,
                paths: ['b'],
              })
            ).text,
          );
          return done;
        });
        script('worker', hang, hang, hang);
        const id = await start();
        await until(() => results.length === 2 && idle(id)(), 'delegations');
        expect(results[0]).not.toContain('task_plan');
        expect(results[1]).toContain('task_plan');
      });

      it('accepts a succeeded explorer report itself and wakes once, after the last explorer', async () => {
        makeExplorer();
        const wakes: string[] = [];
        let secondDone = false;
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let reply = '';
        script(
          'coordinator',
          async (turn) => {
            for (const title of ['One', 'Two'])
              await call(turn, 'task_delegate', { title, spec: title, criteria: ['Answered'] });
            return done;
          },
          async (turn) => {
            wakes.push(turn.text);
            reply = (await call(turn, 'task_review', { taskId: tasks()[0]?.id, verdict: 'accept' }))
              .text;
            return done;
          },
        );
        script(
          'worker',
          async (turn) => {
            await gate;
            const answer = await finishExplorer(turn, 'First answer');
            reply = answer.text;
            return done;
          },
          async (turn) => {
            await finishExplorer(turn, 'Second answer');
            secondDone = true;
            return done;
          },
        );
        const id = await start();
        await until(() => secondDone && tasks()[1]?.status === 'completed', 'second report');
        await pause(100);
        // The first explorer is still running: the accepted report waits for it.
        expect(wakes).toHaveLength(0);
        release();
        await until(() => wakes.length === 1 && idle(id)(), 'one wake');
        expect(wakes[0]).toContain('First answer');
        expect(wakes[0]).toContain('Second answer');
        expect(wakes[0]).toContain('These reports are accepted. Answer the person now');
        expect(wakes[0]).not.toContain('task_progress');
        expect(wakes[0]).not.toContain('task_review');
        expect(tasks().map((task) => task.status)).toEqual(['completed', 'completed']);
        expect(store.orchestration.plan(id)?.stalledWakes ?? 0).toBe(0);
        expect(reply).toContain('not waiting for review');
      });

      it('tells an accepted explorer so, and keeps the old flow with a check command or a failure', async () => {
        makeExplorer();
        const answers: string[] = [];
        script('coordinator', async (turn) => {
          await call(turn, 'task_delegate', {
            title: 'With check',
            spec: 'x',
            criteria: ['Done'],
            check: 'true',
          });
          return done;
        });
        script('worker', async (turn) => {
          answers.push((await finishExplorer(turn)).text);
          return done;
        });
        const id = await start();
        await until(() => answers.length === 1 && idle(id)(), 'report');
        expect(answers[0]).toContain('Reported for review');
        expect(tasks()[0]?.status).toBe('reported');
      });

      it('wakes at once for a failed explorer even while another still runs', async () => {
        makeExplorer();
        const wakes: string[] = [];
        script(
          'coordinator',
          async (turn) => {
            for (const title of ['One', 'Two'])
              await call(turn, 'task_delegate', { title, spec: title, criteria: ['Answered'] });
            return done;
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
        );
        script('worker', hang, async (turn) => {
          await call(turn, 'task_done', { outcome: 'failed', summary: 'Could not find it' });
          return done;
        });
        const id = await start();
        await until(() => wakes.length === 1 && idle(id)(), 'wake');
        expect(wakes[0]).toContain('Could not find it');
        expect(wakes[0]).toContain('task_progress');
      });
    });

    describe('project setup command', () => {
      const claudeImplementer = () => {
        const claude = library.get(CLAUDE);
        library.update(CLAUDE, { role: 'implementer', useFor: 'Changes', sha256: claude.sha256 });
      };
      const delegateOne = (agent = CLAUDE) =>
        script('coordinator', async (turn) => {
          await call(turn, 'task_delegate', {
            title: 'Edit',
            spec: 'x',
            criteria: ['Done'],
            agent,
          });
          return done;
        });

      it('is empty by default and runs nothing', async () => {
        expect(store.orchestration.projectSettings(projectId).setupCommand).toBe('');
        claudeImplementer();
        delegateOne();
        let cwd = '';
        script('worker', async (turn) => {
          cwd = turn.cwd;
          return done;
        });
        await start();
        await until(() => cwd !== '', 'worker');
        expect(await stat(join(cwd, 'setup-ran.txt')).catch(() => null)).toBeNull();
      });

      it('runs once in a new implementer worktree without blocking, then sends the brief', async () => {
        claudeImplementer();
        settingsWith({ setupCommand: 'sleep 0.4; echo ok > setup-ran.txt' });
        let delegated = '';
        let statusAfter = '';
        script('coordinator', async (turn) => {
          delegated = (
            await call(turn, 'task_delegate', {
              title: 'Edit',
              spec: 'x',
              criteria: ['Done'],
              agent: CLAUDE,
            })
          ).text;
          statusAfter = tasks()[0]?.status ?? '';
          return done;
        });
        const briefs: { text: string; ran: boolean }[] = [];
        script('worker', async (turn) => {
          briefs.push({
            text: turn.text,
            ran: (await stat(join(turn.cwd, 'setup-ran.txt')).catch(() => null)) !== null,
          });
          return done;
        });
        await start();
        await until(() => delegated !== '', 'delegate returned');
        // Delegating returned while the setup was still running.
        expect(statusAfter).toBe('queued');
        expect(briefs).toHaveLength(0);
        await until(() => briefs.length === 1, 'brief after setup');
        expect(briefs[0]?.ran).toBe(true);
        expect(briefs[0]?.text).not.toContain('setup command');
      });

      it('starts the worker anyway after a failure and puts the output tail in the brief', async () => {
        claudeImplementer();
        settingsWith({ setupCommand: 'echo boom-output; exit 3' });
        delegateOne();
        const briefs: string[] = [];
        script('worker', async (turn) => {
          briefs.push(turn.text);
          return done;
        });
        await start();
        await until(() => briefs.length === 1, 'brief');
        expect(briefs[0]).toContain('setup command `echo boom-output; exit 3` failed');
        expect(briefs[0]).toContain('> boom-output');
      });

      it('reports a timeout the same way', async () => {
        claudeImplementer();
        settingsWith({ setupCommand: 'sleep 5' });
        delegateOne();
        const briefs: string[] = [];
        script('worker', async (turn) => {
          briefs.push(turn.text);
          return done;
        });
        await begin(another([20], false, 150));
        await until(() => briefs.length === 1, 'brief');
        expect(briefs[0]).toContain('timed out');
      });

      it('kills the command on cancel and never sends the brief', async () => {
        claudeImplementer();
        settingsWith({ setupCommand: 'echo $$ > setup.pid; sleep 30' });
        let worktreePath = '';
        let cancelled = '';
        script('coordinator', async (turn) => {
          await call(turn, 'task_delegate', {
            title: 'Edit',
            spec: 'x',
            criteria: ['Done'],
            agent: CLAUDE,
          });
          const task = tasks()[0];
          worktreePath = store.agent.session(task?.workerSessionId ?? '').worktree?.path ?? '';
          await until(() => existsSync(join(worktreePath, 'setup.pid')), 'setup started');
          cancelled = (await call(turn, 'task_cancel', { taskId: task?.id })).text;
          return done;
        });
        let started = false;
        script('worker', async () => {
          started = true;
          return done;
        });
        const id = await start();
        await until(() => cancelled !== '' && idle(id)(), 'cancel');
        const pid = Number((await readFile(join(worktreePath, 'setup.pid'), 'utf8')).trim());
        await pause(200);
        expect(() => process.kill(pid, 0)).toThrow();
        expect(started).toBe(false);
        expect(tasks()[0]?.status).toBe('cancelled');
      });

      it('skips explorers', async () => {
        makeExplorer();
        settingsWith({ setupCommand: 'echo ok > setup-ran.txt' });
        delegateOne(CODEX);
        let ran: boolean | null = null;
        script('worker', async (turn) => {
          ran = (await stat(join(turn.cwd, 'setup-ran.txt')).catch(() => null)) !== null;
          return done;
        });
        await start();
        await until(() => ran !== null, 'explorer');
        expect(ran).toBe(false);
      });

      it('is saved only through the settings, trimmed, and kept when a save leaves it out', async () => {
        settingsWith({ setupCommand: '  pnpm install --offline  ' });
        expect(store.orchestration.projectSettings(projectId).setupCommand).toBe(
          'pnpm install --offline',
        );
        settingsWith({ setupCommand: undefined });
        expect(store.orchestration.projectSettings(projectId).setupCommand).toBe(
          'pnpm install --offline',
        );
        expect(() => settingsWith({ setupCommand: 'x'.repeat(1001) })).toThrow();
      });
    });

    describe('review fixes for explorers and setup', () => {
      const implementerClaude = () => {
        const claude = library.get(CLAUDE);
        library.update(CLAUDE, { role: 'implementer', useFor: 'Changes', sha256: claude.sha256 });
      };

      it('refuses to delete a session while its setup runs, then deletes after a cancel', async () => {
        implementerClaude();
        settingsWith({ setupCommand: 'echo $$ > setup.pid; sleep 30' });
        let worktreePath = '';
        script('coordinator', async (turn) => {
          await call(turn, 'task_delegate', {
            title: 'Edit',
            spec: 'x',
            criteria: ['Done'],
            agent: CLAUDE,
          });
          worktreePath =
            store.agent.session(tasks()[0]?.workerSessionId ?? '').worktree?.path ?? '';
          return done;
        });
        let started = false;
        script('worker', async () => {
          started = true;
          return done;
        });
        const id = await start();
        await until(
          () => worktreePath !== '' && existsSync(join(worktreePath, 'setup.pid')),
          'setup',
        );
        const refused = await request(`/api/v1/sessions/${id}/delete`, {});
        expect(refused.status).toBe(409);
        orchestrator.stop(id, {});
        await until(() => !orchestrator.busy([id]), 'setup ended');
        const deleted = await request(`/api/v1/sessions/${id}/delete`, { force: true });
        expect(deleted.status).toBe(200);
        await pause(200);
        expect(started).toBe(false);
      });

      it('ends quietly when the session vanishes under a running setup', async () => {
        implementerClaude();
        settingsWith({ setupCommand: 'sleep 0.3' });
        const rejections: unknown[] = [];
        const onRejection = (reason: unknown) => rejections.push(reason);
        process.on('unhandledRejection', onRejection);
        try {
          let coordinatorId = '';
          script('coordinator', async (turn) => {
            await call(turn, 'task_delegate', {
              title: 'Edit',
              spec: 'x',
              criteria: ['Done'],
              agent: CLAUDE,
            });
            coordinatorId = tasks()[0]?.coordinatorSessionId ?? '';
            return done;
          });
          let started = false;
          script('worker', async () => {
            started = true;
            return done;
          });
          const id = await start();
          await until(() => coordinatorId !== '' && idle(id)(), 'delegated');
          // The rows go away while the command still runs, as if deleted behind its back.
          store.deleteSession(id, () => false);
          orchestrator.forget([id]);
          await pause(700);
          expect(started).toBe(false);
          expect(rejections).toEqual([]);
        } finally {
          process.off('unhandledRejection', onRejection);
        }
      });

      it('does not let an interrupted explorer hold back a later explorer report', async () => {
        makeExplorer();
        const wakes: string[] = [];
        script(
          'coordinator',
          async (turn) => {
            await call(turn, 'task_delegate', { title: 'B', spec: 'b', criteria: ['Answered'] });
            return done;
          },
          async (turn) => {
            wakes.push(turn.text);
            await call(turn, 'task_delegate', { title: 'C', spec: 'c', criteria: ['Answered'] });
            return done;
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
        );
        script(
          'worker',
          async () => ({ status: 'interrupted', error: null }),
          async (turn) => {
            await finishExplorer(turn, 'C answer');
            return done;
          },
        );
        const id = await start();
        await until(() => wakes.length === 2 && idle(id)(), 'C report');
        expect(wakes[0]).toContain('interrupted');
        expect(wakes[1]).toContain('C answer');
      });

      it('starts the final review when an explorer is the last task to end, but not for explorers alone', async () => {
        const reviewer = library.create({ name: 'Reviewer', role: 'reviewer', runtime: 'claude' });
        const codex = library.get(CODEX);
        library.update(CODEX, { role: 'explorer', useFor: 'Finding code', sha256: codex.sha256 });
        implementerClaude();
        settingsWith({ workers: members(CODEX, CLAUDE, reviewer.id), maxActiveWorkers: 4 });
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        script(
          'coordinator',
          async (turn) => {
            await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'Both' }] });
            await call(turn, 'task_delegate', {
              title: 'Look',
              spec: 'x',
              criteria: ['Done'],
              agent: CODEX,
            });
            await call(turn, 'task_delegate', {
              title: 'Edit',
              spec: 'x',
              criteria: ['Done'],
              agent: CLAUDE,
              paths: ['n.md'],
            });
            return done;
          },
          async (turn) => {
            const edit = tasks().find((task) => task.title === 'Edit');
            await call(turn, 'task_review', { taskId: edit?.id, verdict: 'accept' });
            release();
            return done;
          },
        );
        script(
          'worker',
          async (turn) => {
            await gate;
            await finishExplorer(turn);
            return done;
          },
          async (turn) => {
            await writeFile(join(turn.cwd, 'n.md'), 'hi\n');
            await call(turn, 'task_done', {
              outcome: 'succeeded',
              summary: 'Wrote it',
              criteria: [{ met: true, evidence: 'cat n.md' }],
            });
            return done;
          },
          async (turn) => {
            await call(turn, 'task_done', {
              outcome: 'succeeded',
              summary: 'Fine',
              criteria: [{ met: true, evidence: '+hi' }],
            });
            return done;
          },
          async (turn) => {
            await call(turn, 'task_done', {
              outcome: 'succeeded',
              summary: 'Fits',
              criteria: [1, 2, 3].map(() => ({ met: true, evidence: 'diff' })),
            });
            return done;
          },
        );
        await start();
        await until(() => tasks().some((task) => task.title === 'Final review'), 'final review');
      });

      it('skips the reviewer and the final review when a task changed no files', async () => {
        const reviewer = library.create({ name: 'Reviewer', role: 'reviewer', runtime: 'claude' });
        implementerClaude();
        settingsWith({
          workers: members(CLAUDE, reviewer.id),
          defaultWorkerConfigId: CLAUDE,
          maxActiveWorkers: 3,
        });
        const wakes: string[] = [];
        script(
          'coordinator',
          async (turn) => {
            await call(turn, 'task_delegate', {
              title: 'Answer',
              spec: 'x',
              criteria: ['Done'],
              agent: CLAUDE,
            });
            return done;
          },
          async (turn) => {
            wakes.push(turn.text);
            const task = tasks().find((item) => item.title === 'Answer');
            await call(turn, 'task_review', { taskId: task?.id, verdict: 'accept' });
            return done;
          },
        );
        script('worker', async (turn) => {
          await call(turn, 'task_done', {
            outcome: 'succeeded',
            summary: 'Nothing to change',
            criteria: [{ met: true, evidence: 'read it' }],
          });
          return done;
        });
        const id = await start();
        await until(() => tasks()[0]?.status === 'completed' && idle(id)(), 'accepted');
        await pause(200);
        expect(wakes[0]).toContain('No files changed, so the reviewer did not get this report');
        expect(tasks()).toHaveLength(1);
      });

      it('gives explorer-only sessions no final review', async () => {
        const reviewer = library.create({ name: 'Reviewer', role: 'reviewer', runtime: 'claude' });
        const codex = library.get(CODEX);
        library.update(CODEX, { role: 'explorer', useFor: 'Finding code', sha256: codex.sha256 });
        settingsWith({ workers: members(CODEX, reviewer.id), maxActiveWorkers: 3 });
        script('coordinator', async (turn) => {
          await call(turn, 'task_delegate', { title: 'Look', spec: 'x', criteria: ['Done'] });
          return done;
        });
        script('worker', async (turn) => {
          await finishExplorer(turn);
          return done;
        });
        const id = await start();
        await until(() => tasks()[0]?.status === 'completed' && idle(id)(), 'accepted');
        await pause(200);
        expect(tasks()).toHaveLength(1);
      });

      const planCases = async (setup: 'plain' | 'plan' | 'implementer') => {
        makeExplorer();
        implementerClaude();
        settingsWith({ maxActiveWorkers: 4 });
        let wake = '';
        script(
          'coordinator',
          async (turn) => {
            if (setup === 'plan')
              await call(turn, 'task_plan', {
                tier: 'standard',
                steps: [{ text: 'Explore, then edit' }],
              });
            if (setup === 'implementer') {
              await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'Edit' }] });
              await call(turn, 'task_delegate', {
                title: 'Edit',
                spec: 'x',
                criteria: ['Done'],
                agent: CLAUDE,
                paths: ['q'],
              });
            }
            await call(turn, 'task_delegate', {
              title: 'Look',
              spec: 'x',
              criteria: ['Done'],
              agent: CODEX,
            });
            return done;
          },
          async (turn) => {
            wake = turn.text;
            return done;
          },
        );
        script('worker', ...(setup === 'implementer' ? [hang] : []), async (turn) => {
          await finishExplorer(turn, 'Found it');
          return done;
        });
        const id = await start();
        await until(() => wake !== '' && idle(id)(), 'wake');
        return wake;
      };

      it('tells a coordinator with no plan of its own to answer now', async () => {
        const wake = await planCases('plain');
        expect(wake).toContain('Answer the person now');
        expect(wake).not.toContain('task_progress');
      });

      it('tells a coordinator with a plan to carry on, with the progress check', async () => {
        const wake = await planCases('plan');
        expect(wake).toContain('Use them and continue your plan.');
        expect(wake).toContain('task_progress');
        expect(wake).not.toContain('Answer the person now');
      });

      it('does the same while an implementer is still running', async () => {
        const wake = await planCases('implementer');
        expect(wake).toContain('Use them and continue your plan.');
        expect(wake).not.toContain('Answer the person now');
      });

      for (const runner of [false, true]) {
        it(`says to call task_wait when reports do not all fit (${runner ? 'runner' : 'engine'} host)`, async () => {
          makeExplorer();
          let wake = '';
          script(
            'coordinator',
            async (turn) => {
              await call(turn, 'task_delegate', { title: 'Look', spec: 'x', criteria: ['Done'] });
              for (let i = 0; i < 7; i++)
                store.orchestration.addMessage({
                  taskId: tasks()[0]?.id ?? '',
                  direction: 'up',
                  kind: 'status',
                  origin: 'worker',
                  body: `Reported and accepted automatically (succeeded).\nR${i} ${'x'.repeat(9500)}`,
                });
              store.orchestration.setStatus(tasks()[0]?.id ?? '', 'completed');
              return done;
            },
            async (turn) => {
              wake = turn.text;
              return done;
            },
          );
          script('worker', hang);
          const id = await begin(another([20], runner));
          await until(() => wake !== '' && idle(id)(), 'wake');
          expect(wake).toContain('Call task_wait to read');
          expect(wake).toContain('call task_wait for the rest before you answer');
          expect(wake).not.toContain('Answer the person now');
          // The engine host holds about four full reports, the runner host only one.
          const reports = wake.match(/R\d /g)?.length ?? 0;
          expect(reports).toBeGreaterThanOrEqual(runner ? 1 : 4);
          expect(reports).toBeLessThanOrEqual(runner ? 1 : 6);
        });
      }

      it('tells the coordinator when an accepted explorer left instructions undelivered', async () => {
        makeExplorer();
        let wake = '';
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        script(
          'coordinator',
          async (turn) => {
            await call(turn, 'task_delegate', { title: 'Look', spec: 'x', criteria: ['Done'] });
            await call(turn, 'task_message', { taskId: tasks()[0]?.id, body: 'Also check B' });
            release();
            return done;
          },
          async (turn) => {
            wake = turn.text;
            return done;
          },
        );
        script('worker', async (turn) => {
          await gate;
          await finishExplorer(turn);
          return done;
        });
        const id = await start();
        await until(() => wake !== '' && idle(id)(), 'wake');
        expect(wake).toContain('1 queued message to this worker was never delivered');
      });

      it('refuses a message to a task that never got its brief and retries with the full brief', async () => {
        implementerClaude();
        settingsWith({ setupCommand: 'sleep 30' });
        let refused = '';
        const briefs: string[] = [];
        script(
          'coordinator',
          async (turn) => {
            await call(turn, 'task_delegate', {
              title: 'Edit',
              spec: 'SPEC-TEXT',
              criteria: ['Done'],
              agent: CLAUDE,
            });
            return done;
          },
          async (turn) => {
            refused = (await call(turn, 'task_message', { taskId: tasks()[0]?.id, body: 'hi' }))
              .text;
            await call(turn, 'task_retry', { taskId: tasks()[0]?.id });
            return done;
          },
        );
        script('worker', async (turn) => {
          briefs.push(turn.text);
          return done;
        });
        const id = await start();
        await until(() => tasks().length === 1 && idle(id)(), 'delegated');
        // As after a restart: the setup is gone and the task is marked interrupted.
        orchestrator.forget([id]);
        store.orchestration.recover();
        await host.send(id, { text: 'What happened?' });
        await until(() => briefs.length === 1, 'retry brief');
        expect(refused).toContain('task_retry');
        expect(briefs[0]).toContain('SPEC-TEXT');
        expect(briefs[0]).toContain('setup command may not have finished');
      });

      it('resolves a setup even when the command leaves a process holding its output', async () => {
        const wt = createWorktrees(join(directory, 'wt-setup'));
        const started = Date.now();
        const result = await wt.setup(
          { path: directory, branch: 'x', baseRevision: 'y' },
          'sleep 3 & echo started',
        );
        expect(Date.now() - started).toBeLessThan(2000);
        expect(result.passed).toBe(true);
        expect(result.output).toContain('started');
      });
    });

    describe('coordinator guidance and repository instructions for workers', () => {
      const asRole = (id: string, role: 'explorer' | 'implementer' | 'reviewer') => {
        const config = library.get(id);
        library.update(id, { role, useFor: 'Work', sha256: config.sha256 });
      };
      const oneWorker = async (agent: string, role: 'explorer' | 'implementer' | 'reviewer') => {
        asRole(agent, role);
        settingsWith({ maxActiveWorkers: 3 });
        script('coordinator', async (turn) => {
          await call(turn, 'task_delegate', { title: 'Do', spec: 'x', criteria: ['Done'], agent });
          return done;
        });
        let seen: LiveTurnOptions | undefined;
        script('worker', async (turn) => {
          seen = turn;
          return done;
        });
        await start();
        await until(() => !!seen, 'worker turn');
        return seen as LiveTurnOptions;
      };

      it('puts the standing guidance in the preview and in the stored coordinator prompt', async () => {
        await writeFile(join(directory, 'coordinator.md'), 'Always ask for tests.');
        const preview = (await (
          await request(`/api/v1/projects/${projectId}/coordinator-prompt`)
        ).json()) as { prompt: string };
        expect(preview.prompt).toContain('## Standing guidance from the person');
        expect(preview.prompt).toContain('Always ask for tests.');
        let coordinator: LiveTurnOptions | undefined;
        script('coordinator', async (turn) => {
          coordinator = turn;
          return done;
        });
        const id = await start();
        await until(() => !!coordinator && idle(id)(), 'coordinator turn');
        expect(coordinator?.instructions).toContain('Always ask for tests.');
        expect(store.agent.instructions(id)).toContain('Always ask for tests.');
        // A later edit applies to new sessions only.
        await writeFile(join(directory, 'coordinator.md'), 'Changed.');
        expect(store.agent.instructions(id)).toContain('Always ask for tests.');
      });

      it('gives a Claude explorer the repository instructions in its prompt and says so', async () => {
        await writeFile(join(repo, 'AGENTS.md'), 'Use tabs here.');
        const turn = await oneWorker(CLAUDE, 'explorer');
        expect(turn.instructions).toContain('## Repository instructions');
        expect(turn.instructions).toContain('Use tabs here.');
        expect(turn.text).toContain(
          "The repository's instructions (AGENTS.md) are part of your instructions.",
        );
        expect(turn.text).not.toContain('Read CLAUDE.md or AGENTS.md');
      });

      const commit = (file: string, text: string) => {
        execFileSync('sh', ['-c', `printf %s '${text}' > ${file}`], { cwd: repo });
        git(repo, 'add', file);
        git(repo, 'commit', '-qm', `add ${file}`);
      };

      it('leaves a committed AGENTS.md to Codex, which finds it in its own worktree', async () => {
        commit('AGENTS.md', 'Use tabs here.');
        const turn = await oneWorker(CODEX, 'implementer');
        expect(existsSync(join(turn.cwd, 'AGENTS.md'))).toBe(true);
        expect(turn.instructions).not.toContain('Use tabs here.');
        expect(turn.text).toContain(
          "Your runtime loads the repository's instructions (AGENTS.md) itself.",
        );
      });

      it('injects an AGENTS.md the worktree does not have: untracked, ignored or new', async () => {
        await writeFile(join(repo, 'AGENTS.md'), 'Untracked rules.');
        const untracked = await oneWorker(CODEX, 'implementer');
        expect(existsSync(join(untracked.cwd, 'AGENTS.md'))).toBe(false);
        expect(untracked.instructions).toContain('Untracked rules.');
        expect(untracked.text).toContain('(AGENTS.md) are part of your instructions');
      });

      it('injects an ignored AGENTS.md', async () => {
        commit('.gitignore', 'AGENTS.md\n');
        await writeFile(join(repo, 'AGENTS.md'), 'Ignored rules.');
        const turn = await oneWorker(CODEX, 'implementer');
        expect(existsSync(join(turn.cwd, 'AGENTS.md'))).toBe(false);
        expect(turn.instructions).toContain('Ignored rules.');
      });

      it('injects the edited text when AGENTS.md has uncommitted changes', async () => {
        commit('AGENTS.md', 'Committed rules.');
        await writeFile(join(repo, 'AGENTS.md'), 'Edited rules.');
        const turn = await oneWorker(CODEX, 'implementer');
        expect(await readFile(join(turn.cwd, 'AGENTS.md'), 'utf8')).toBe('Committed rules.');
        expect(turn.instructions).toContain('Edited rules.');
        expect(turn.text).toContain('(AGENTS.md) are part of your instructions');
      });

      it('still injects a CLAUDE.md-only repository for Codex', async () => {
        commit('CLAUDE.md', 'Claude-only rules.');
        const turn = await oneWorker(CODEX, 'implementer');
        expect(turn.instructions).toContain('Claude-only rules.');
        expect(turn.text).toContain('(CLAUDE.md) are part of your instructions');
      });

      it('always injects for Claude: every worker is restricted to the user setting source', async () => {
        commit('CLAUDE.md', 'Claude rules.');
        for (const role of ['implementer', 'explorer'] as const) {
          scripts.clear();
          const turn = await oneWorker(CLAUDE, role);
          expect(turn.instructions).toContain('Claude rules.');
          expect(turn.text).toContain('(CLAUDE.md) are part of your instructions');
          expect(turn.text).not.toContain('loads the repository');
          // The assumption behind it: Claude Code reads no repository settings for these turns.
          expect(turn.restrictions).not.toBeNull();
          expect(claudeSessionOptions(turn, new AbortController().signal).settingSources).toEqual([
            'user',
          ]);
        }
      });

      it('points the worker at the file when there is no room to put it in the prompt', async () => {
        commit('AGENTS.md', 'Use tabs here.');
        await store.updateProject(projectId, { path: repo, instructions: 'i'.repeat(8000) });
        const long = library.create({
          name: 'Huge prompt',
          role: 'explorer',
          runtime: 'claude',
          prompt: 'p'.repeat(32_000),
        });
        settingsWith({ workers: members(long.id), defaultWorkerConfigId: long.id });
        let seen: LiveTurnOptions | undefined;
        script('coordinator', async (turn) => {
          await call(turn, 'task_delegate', { title: 'Do', spec: 'x', criteria: ['Done'] });
          return done;
        });
        script('worker', async (turn) => {
          seen = turn;
          return done;
        });
        await start();
        await until(() => !!seen, 'worker');
        expect(seen?.instructions).not.toContain('Use tabs here.');
        expect(seen?.text).toContain(
          `The repository's instructions are in ${join(repo, 'AGENTS.md')}`,
        );
      });

      it('says nothing about instructions when the repository has none', async () => {
        const turn = await oneWorker(CLAUDE, 'implementer');
        expect(turn.text).not.toContain("repository's instructions");
        expect(turn.text).not.toContain('Read CLAUDE.md');
        expect(turn.instructions).not.toContain('## Repository instructions');
      });

      it('keeps project instructions in worker prompts and cuts the file to the limit', async () => {
        await writeFile(join(repo, 'AGENTS.md'), 'r'.repeat(16_000));
        await store.updateProject(projectId, { path: repo, instructions: 'PROJECT-RULE' });
        const long = library.create({
          name: 'Big prompt',
          role: 'explorer',
          runtime: 'claude',
          prompt: 'p'.repeat(30_000),
        });
        settingsWith({ workers: members(long.id), defaultWorkerConfigId: long.id });
        let seen: LiveTurnOptions | undefined;
        script('coordinator', async (turn) => {
          await call(turn, 'task_delegate', { title: 'Do', spec: 'x', criteria: ['Done'] });
          return done;
        });
        script('worker', async (turn) => {
          seen = turn;
          return done;
        });
        await start();
        await until(() => !!seen, 'worker');
        expect(Buffer.byteLength(seen?.instructions ?? '')).toBeLessThanOrEqual(36 * 1024);
        expect(seen?.instructions).toContain('[Cut to fit the instructions limit]');
        expect(seen?.instructions).toContain('PROJECT-RULE');
      });

      it('gives a reviewer and a retried worker the repository instructions too', async () => {
        await writeFile(join(repo, 'AGENTS.md'), 'Use tabs here.');
        const reviewer = library.create({ name: 'Reviewer', role: 'reviewer', runtime: 'claude' });
        asRole(CODEX, 'explorer');
        settingsWith({ workers: members(CODEX, CLAUDE, reviewer.id), maxActiveWorkers: 3 });
        asRole(CLAUDE, 'implementer');
        const turnsSeen: LiveTurnOptions[] = [];
        script(
          'coordinator',
          async (turn) => {
            await call(turn, 'task_delegate', {
              title: 'Edit',
              spec: 'x',
              criteria: ['Done'],
              agent: CLAUDE,
            });
            return done;
          },
          async (turn) => {
            await call(turn, 'task_retry', { taskId: tasks().find((t) => t.title === 'Edit')?.id });
            return done;
          },
        );
        script(
          'worker',
          async (turn) => {
            turnsSeen.push(turn);
            await call(turn, 'task_done', { outcome: 'failed', summary: 'Could not' });
            return done;
          },
          async (turn) => {
            turnsSeen.push(turn);
            return done;
          },
        );
        await start();
        await until(() => turnsSeen.length === 2, 'retry');
        // The implementer's own file is the AGENTS.md (Claude does not load it natively).
        for (const turn of turnsSeen) expect(turn.instructions).toContain('Use tabs here.');
      });
    });

    it('shows a live task its worker latest step and nothing once it ends', async () => {
      script('coordinator', async (turn) => {
        await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
        return done;
      });
      script('worker', hang);
      const id = await start();
      await until(() => tasks().length === 1 && idle(id)(), 'task');
      const [task] = tasks();
      const worker = task?.workerSessionId ?? '';
      const turnId = store.agent.session(worker).activeTurnId ?? 'turn';
      store.agent.addItem(worker, turnId, {
        kind: 'command',
        status: 'complete',
        text: `sed -n 1,80p ${'x'.repeat(300)}`,
      });
      const live = tasks()[0]?.latestActivity;
      expect(live?.kind).toBe('command');
      expect(live?.text.length).toBeLessThanOrEqual(160);
      expect(live?.text.startsWith('sed -n 1,80p')).toBe(true);
      store.orchestration.setStatus(task?.id ?? '', 'cancelled');
      expect(tasks()[0]?.latestActivity).toBeNull();
    });

    describe('a lost or never-started runner', () => {
      const lostTurn: Script = async () => ({
        status: 'interrupted',
        error: 'The runner unit stopped during this turn. Nothing was replayed.',
      });
      const asker2: Script = async (turn) => {
        void call(turn, 'task_ask', { question: 'First?' });
        void call(turn, 'task_ask', { question: 'Second?' });
        return hang(turn, 'codex');
      };
      const delegatePlan: Script = async (turn) => {
        await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'Map' }] });
        await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
        return done;
      };

      it('restores what the turn carried, minus an answered question, and retries later', async () => {
        const wakes: string[] = [];
        script(
          'coordinator',
          delegatePlan,
          async (turn) => {
            wakes.push(turn.text);
            const first =
              /messageId ([0-9a-f-]{36})\]\n> First\?/.exec(turn.text)?.[1] ??
              /\[question from worker, messageId ([0-9a-f-]{36})\]\n> First\?/.exec(turn.text)?.[1];
            await call(turn, 'task_message', {
              taskId: tasks()[0]?.id,
              inReplyTo: first,
              body: 'a',
            });
            return lostTurn(turn, 'claude');
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
        );
        script('worker', asker2);
        const id = await begin(another([20, 20, 20]));
        await until(() => wakes.length === 2 && idle(id)(), 'retried wake');
        expect(wakes[0]).toContain('First?');
        expect(wakes[0]).toContain('Second?');
        expect(wakes[1]).toContain('Second?');
        expect(wakes[1]).not.toContain('First?');
      });

      it('keeps the messages queued but starts no retry when the person stopped the turn', async () => {
        const wakes: string[] = [];
        script(
          'coordinator',
          delegatePlan,
          async (turn) => {
            wakes.push(turn.text);
            return { status: 'interrupted', error: STOPPED_BEFORE_START };
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
        );
        script('worker', asker2);
        const id = await begin(another([20, 20, 20]));
        await until(() => wakes.length === 1 && idle(id)(), 'stopped wake');
        await pause(200);
        expect(wakes).toHaveLength(1);
        expect(store.orchestration.undeliveredUp(id).length).toBeGreaterThan(0);
      });

      it('leaves an ordinary stop as it was: delivered, no restore, no retry', async () => {
        const wakes: string[] = [];
        script(
          'coordinator',
          delegatePlan,
          async (turn) => {
            wakes.push(turn.text);
            return { status: 'interrupted', error: null };
          },
          async (turn) => {
            wakes.push(turn.text);
            return done;
          },
        );
        script('worker', asker2);
        const id = await begin(another([20, 20, 20]));
        await until(() => wakes.length === 1 && idle(id)(), 'stopped wake');
        await pause(200);
        expect(wakes).toHaveLength(1);
        expect(store.orchestration.undeliveredUp(id)).toHaveLength(0);
      });

      it('restores a worker message the lost turn carried, and a retry hands it over', async () => {
        const texts: string[] = [];
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        script(
          'coordinator',
          async (turn) => {
            await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
            await until(() => texts.length === 1, 'worker started');
            await call(turn, 'task_message', { taskId: tasks()[0]?.id, body: 'Do B' });
            release();
            return done;
          },
          async (turn) => {
            await call(turn, 'task_retry', { taskId: tasks()[0]?.id });
            return done;
          },
        );
        script(
          'worker',
          async (turn) => {
            texts.push(turn.text);
            await gate;
            return done;
          },
          async (turn) => {
            texts.push(turn.text);
            return lostTurn(turn, 'codex');
          },
          async (turn) => {
            texts.push(turn.text);
            return done;
          },
        );
        await start();
        await until(() => texts.length === 3, 'retry brief');
        expect(texts[1]).toContain('Do B');
        expect(texts[2]).toContain('did not receive');
        expect(texts[2]).toContain('Do B');
      });
    });

    it('says where a turn would run: the configured host, or a runner when one is active', async () => {
      expect(host.hosted()).toBe('engine');
      const runnerHost = createAgentHost({
        store,
        scratchRoot: join(directory, 'scratch2'),
        createAgent: () => ({ turn: async () => done, close: async () => {} }),
        probe: async () => available,
        liveHost: 'runner',
      });
      expect(runnerHost.hosted()).toBe('runner');
      expect(runnerHost.hosted('missing')).toBe('runner');
      await runnerHost.close();
      const solo = store.createSession({ projectId, title: 'Solo' });
      expect(host.hosted(solo.id)).toBe('engine');
      store.createLiveRun({ sessionId: solo.id, runtime: 'codex', cwd: directory });
      expect(host.hosted(solo.id)).toBe('runner');
    });

    it('returns task_wait results in parts under the tool result limit', async () => {
      const results: string[] = [];
      script('coordinator', async (turn) => {
        await call(turn, 'task_delegate', { title: 'Map', spec: 'Map it', criteria: ['Done'] });
        const [task] = tasks();
        for (const marker of ['A', 'B', 'C'])
          store.orchestration.addMessage({
            taskId: task?.id ?? '',
            direction: 'up',
            kind: 'finding',
            origin: 'worker',
            body: marker.repeat(13_000),
          });
        for (let i = 0; i < 3; i++)
          results.push((await call(turn, 'task_wait', { timeoutSec: 1 })).text);
        return done;
      });
      script('worker', hang);
      const coordinator = await start();
      await until(() => results.length === 3 && idle(coordinator)(), 'three waits');
      for (const text of results) expect(text.length).toBeLessThan(25_000);
      expect(results[0]).toContain('A'.repeat(13_000));
      expect(results[0]).toContain('2 more updates are waiting');
      expect(results[1]).toContain('B'.repeat(13_000));
      expect(results[1]).toContain('1 more update is waiting');
      expect(results[2]).toContain('C'.repeat(13_000));
      expect(results[2]).not.toContain('waiting: call task_wait');
    });

    it('puts repository instructions in the preview and the stored coordinator prompt', async () => {
      await writeFile(join(repo, 'AGENTS.md'), 'Use tabs here.');
      const preview = (await (
        await request(`/api/v1/projects/${projectId}/coordinator-prompt`)
      ).json()) as { prompt: string };
      expect(preview.prompt).toContain('## Repository instructions');
      expect(preview.prompt).toContain('Use tabs here.');
      let coordinator: LiveTurnOptions | undefined;
      script('coordinator', async (turn) => {
        coordinator = turn;
        return done;
      });
      const id = await start();
      await until(() => !!coordinator && idle(id)(), 'coordinator turn');
      expect(coordinator?.instructions).toContain('## Repository instructions');
      expect(coordinator?.instructions).toContain('Use tabs here.');
      expect(store.agent.instructions(id)).toContain('Use tabs here.');
    });

    it('asks an explorer for its full answer and an implementer for a short summary', async () => {
      const codex = library.get(CODEX);
      library.update(CODEX, { role: 'explorer', useFor: 'Finding code', sha256: codex.sha256 });
      const claude = library.get(CLAUDE);
      library.update(CLAUDE, { role: 'implementer', useFor: 'Changes', sha256: claude.sha256 });
      const briefs: string[] = [];
      script('coordinator', async (turn) => {
        for (const agent of [CODEX, CLAUDE])
          await call(turn, 'task_delegate', {
            title: agent,
            spec: 'Do it',
            criteria: ['Done'],
            agent,
          });
        return done;
      });
      script(
        'worker',
        async (turn) => {
          briefs.push(turn.text);
          return done;
        },
        async (turn) => {
          briefs.push(turn.text);
          return done;
        },
      );
      await start();
      await until(() => briefs.length === 2, 'both briefs');
      const explorer = briefs.find((text) => text.includes(`Task from your coordinator: ${CODEX}`));
      const implementer = briefs.find((text) =>
        text.includes(`Task from your coordinator: ${CLAUDE}`),
      );
      expect(explorer).toContain('your full written answer in the summary');
      expect(explorer).not.toContain('a short summary');
      expect(implementer).toContain('a short summary, the files you changed');
    });
  });

  describe('parallel workers', () => {
    const parallel = (maxActiveWorkers: number) =>
      store.orchestration.saveProjectSettings(projectId, {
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
          criteria: [{ met: true, evidence: 'ok' }],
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
        await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'Split the work' }] });
        for (const title of ['A', 'B', 'C', 'D'])
          results.push(
            (await call(turn, 'task_delegate', { title, spec: title, criteria: ['Done'] })).text,
          );
        // Every worker finishes while this turn is still running.
        release();
        await until(() => tasks().filter((task) => task.status === 'reported').length === 3);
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
              async (title) =>
                (
                  await call(turn, 'task_delegate', { title, spec: title, criteria: ['Done'] })
                ).text,
            ),
          )),
        );
        return done;
      });
      const coordinator = await start();
      await until(() => created.length === 6 && idle(coordinator)(), 'delegations');
      expect(created.every((text) => text.includes('taskId'))).toBe(true);
      // The project, the integration worktree and six task worktrees.
      expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(8);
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
        await call(turn, 'task_plan', { tier: 'standard', steps: [{ text: 'Split the work' }] });
        for (const title of ['Ask', 'Run', 'Idle'])
          await call(turn, 'task_delegate', { title, spec: title, criteria: ['Done'] });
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

describe('readRepositoryInstructions', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'instructions-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('prefers AGENTS.md over CLAUDE.md', async () => {
    await writeFile(join(dir, 'CLAUDE.md'), 'claude');
    await writeFile(join(dir, 'AGENTS.md'), 'agents');
    expect(await readRepositoryInstructions([dir])).toEqual({
      file: join(dir, 'AGENTS.md'),
      body: 'agents',
    });
  });

  it('skips symlinks, directories and missing files, then tries the next directory', async () => {
    const top = join(dir, 'top');
    const sub = join(top, 'sub');
    await mkdir(sub, { recursive: true });
    await writeFile(join(dir, 'secret.md'), 'secret');
    await symlink(join(dir, 'secret.md'), join(sub, 'AGENTS.md'));
    await mkdir(join(sub, 'CLAUDE.md'));
    await writeFile(join(top, 'CLAUDE.md'), 'top rules');
    expect(await readRepositoryInstructions([sub, top, null])).toEqual({
      file: join(top, 'CLAUDE.md'),
      body: 'top rules',
    });
    expect(await readRepositoryInstructions([sub])).toBeUndefined();
    expect(await readRepositoryInstructions([join(dir, 'missing'), null])).toBeUndefined();
  });

  it('finds AGENTS.md when CLAUDE.md is a symlink to it or only imports it', async () => {
    await writeFile(join(dir, 'AGENTS.md'), 'shared rules');
    await symlink(join(dir, 'AGENTS.md'), join(dir, 'CLAUDE.md'));
    expect((await readRepositoryInstructions([dir]))?.file).toBe(join(dir, 'AGENTS.md'));
    await rm(join(dir, 'CLAUDE.md'));
    await writeFile(join(dir, 'CLAUDE.md'), '@AGENTS.md\n');
    expect(await readRepositoryInstructions([dir])).toEqual({
      file: join(dir, 'AGENTS.md'),
      body: 'shared rules',
    });
  });

  it('ignores a symlinked AGENTS.md and does not resolve imports itself', async () => {
    await writeFile(join(dir, 'real.md'), 'secret');
    await symlink(join(dir, 'real.md'), join(dir, 'AGENTS.md'));
    await writeFile(join(dir, 'CLAUDE.md'), '@AGENTS.md\n');
    // The link is skipped, so the import line is all there is: it is not followed.
    expect(await readRepositoryInstructions([dir])).toEqual({
      file: join(dir, 'CLAUDE.md'),
      body: '@AGENTS.md\n',
    });
  });

  it('caps the body at 16 KB and says so', async () => {
    await writeFile(join(dir, 'AGENTS.md'), 'x'.repeat(40_000));
    const found = await readRepositoryInstructions([dir]);
    expect(found?.body.startsWith('x'.repeat(16 * 1024))).toBe(true);
    expect(found?.body).not.toContain('x'.repeat(16 * 1024 + 1));
    expect(found?.body).toContain('Truncated at 16 KB');
  });
});
