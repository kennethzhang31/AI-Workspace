import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
import type {
  AgentRuntime,
  EvalCase,
  EvalRun,
  EvalSubject,
  EvalSummary,
} from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentHost } from '../src/agent.js';
import { createAgentLibrary } from '../src/agents.js';
import { createCoordinatorGuidance } from '../src/coordinator-guidance.js';
import { createApp } from '../src/index.js';
import { createOrchestrator } from '../src/orchestrator.js';
import { createWorktrees } from '../src/worktrees.js';

type Script = (turn: LiveTurnOptions, runtime: AgentRuntime) => Promise<LiveTurnResult>;
const done: LiveTurnResult = { status: 'completed', error: null };
const available: LiveRuntimeStatus[] = [
  { runtime: 'codex', available: true, version: '1', detail: 'Signed in' },
  { runtime: 'claude', available: true, version: '2', detail: 'Signed in' },
];
const CODEX = 'codex';
const CLAUDE = 'claude-code';
const members = (...ids: string[]) => ids.map((configId) => ({ configId, note: '' }));
const TASK_DONE = {
  outcome: 'succeeded',
  summary: 'Done',
  criteria: [{ met: true, evidence: 'looked' }],
};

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

describe('the eval suite', () => {
  let directory: string;
  let repo: string;
  let store: Store;
  let scripts: Map<string, Script[]>;
  let turns: LiveTurnOptions[];
  let host: ReturnType<typeof createAgentHost>;
  let orchestrator: ReturnType<typeof createOrchestrator>;
  let app: ReturnType<typeof createApp>;
  let library: ReturnType<typeof createAgentLibrary>;
  let projectId: string;
  let reviewerId: string;
  /** What a worker turn does when no script is queued for it (the run and gate tests use it). */
  let behavior: Script | null;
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
    if (!check()) throw new Error(`timed out waiting for ${label}`);
  };
  const tasks = () => store.orchestration.tasks();
  const settings = (patch: Record<string, unknown>) => {
    const {
      projectId: _,
      updatedAt: __,
      ...current
    } = store.orchestration.projectSettings(projectId);
    return store.orchestration.saveProjectSettings(projectId, { ...current, ...patch });
  };
  const heads = () => git(repo, 'for-each-ref', 'refs/heads');
  const allRefs = () => git(repo, 'for-each-ref');

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-evals-'));
    repo = join(directory, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    await writeFile(join(repo, 'README.md'), 'hello\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
    store = new Store(join(directory, 'db.sqlite'));
    turns = [];
    scripts = new Map();
    behavior = null;
    const fake = (runtime: AgentRuntime): LiveAgent => ({
      turn: async (turn) => {
        const role = turn.tools?.some((tool) => tool.name === 'task_delegate')
          ? 'coordinator'
          : 'worker';
        turns.push(turn);
        const next = scripts.get(role)?.shift();
        if (next) return next(turn, runtime);
        return role === 'worker' && behavior ? behavior(turn, runtime) : done;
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
    const guidance = createCoordinatorGuidance(join(directory, 'coordinator.md'));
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
    reviewerId = library.create({ name: 'Reviewer', role: 'reviewer', runtime: 'claude' }).id;
    store.orchestration.saveProjectSettings(projectId, {
      workers: members(CODEX, CLAUDE),
      defaultWorkerConfigId: CODEX,
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 3,
      maxTurnsPerTask: 3,
      maxRevisions: 1,
    });
  });
  afterEach(async () => {
    await host.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  /** A coordinated session whose only task is sent back until the revision limit (an escalation). */
  async function escalatedTask() {
    const revise = async (turn: LiveTurnOptions) => {
      await call(turn, 'task_review', {
        taskId: tasks()[0]?.id,
        verdict: 'revise',
        notes: 'Not there yet',
      });
      return done;
    };
    script(
      'coordinator',
      async (turn) => {
        await call(turn, 'task_delegate', {
          title: 'Add DONE.md',
          spec: 'Create DONE.md at the repository root',
          criteria: ['DONE.md exists'],
          check: 'test -f DONE.md',
          paths: ['DONE.md'],
          agent: CODEX,
        });
        return done;
      },
      revise,
      revise,
    );
    const report = async (turn: LiveTurnOptions) => {
      await writeFile(join(turn.cwd, 'WIP.md'), 'wip\n');
      await call(turn, 'task_done', TASK_DONE);
      return done;
    };
    script('worker', report, report);
    const response = await request(`/api/v1/projects/${projectId}/coordinated-sessions`, {
      text: 'Add DONE.md',
    });
    expect(response.status).toBe(201);
    await until(() => tasks()[0]?.status === 'failed', 'the task to escalate');
    await until(() => store.orchestration.taskOutcomes(projectId).length === 1, 'the outcome row');
    scripts.clear();
    turns.length = 0;
    return tasks()[0] as NonNullable<ReturnType<typeof tasks>[number]>;
  }
  const capture = async (taskId: string) => {
    const response = await request(`/api/v1/projects/${projectId}/eval-cases`, { taskId });
    expect(response.status).toBe(201);
    return ((await response.json()) as { case: EvalCase }).case;
  };
  /** A commit that solves the case, made after the base so the base itself stays failing. */
  const referenceCommit = async () => {
    await writeFile(join(repo, 'DONE.md'), 'done\n');
    git(repo, 'add', 'DONE.md');
    git(repo, 'commit', '-qm', 'Add DONE.md');
    const sha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'reset', '-q', '--hard', 'HEAD~1');
    return sha;
  };
  const newRun = (evalCase: EvalCase, k = 1) =>
    store.evals.createRun({
      projectId,
      role: 'manual',
      caseIds: [evalCase.id],
      k,
      budget: { maxCases: 20, maxTrials: 60, maxTokens: null, parallel: 1 },
    });
  /** The worker's scripted turn in a trial: write the solution and report. */
  const solve =
    (file = 'DONE.md') =>
    async (turn: LiveTurnOptions) => {
      await writeFile(join(turn.cwd, file), 'done\n');
      await call(turn, 'task_done', TASK_DONE);
      return done;
    };
  const reviewerPasses: Script = async (turn) => {
    await call(turn, 'task_done', TASK_DONE);
    return done;
  };

  describe('capture', () => {
    it('freezes an escalated task as a draft case and pins its first-attempt base', async () => {
      const task = await escalatedTask();
      const before = heads();
      const evalCase = await capture(task.id);
      expect(evalCase).toMatchObject({
        projectId,
        level: 'task',
        kind: 'capability',
        status: 'draft',
        title: 'Add DONE.md',
        sourceTaskId: task.id,
        sourceOutcome: 'revision_limit',
        prompt: 'Create DONE.md at the repository root',
        criteria: ['DONE.md exists'],
        checkCommand: 'test -f DONE.md',
        paths: ['DONE.md'],
        baseSource: 'first_attempt',
        baseSubdir: '',
        agent: { configId: CODEX },
      });
      expect(evalCase.baseRef).toBe(`refs/ai-workspace/evals/${evalCase.id}`);
      expect(evalCase.baseRevision).toBe(git(repo, 'rev-parse', 'main'));
      expect(store.orchestration.firstBase(task.id)).toBe(evalCase.baseRevision);
      // The pin is the only new write, and it is outside refs/heads.
      expect(git(repo, 'rev-parse', evalCase.baseRef)).toBe(evalCase.baseRevision);
      expect(heads()).toBe(before);
      expect(git(repo, 'status', '--porcelain')).toBe('');
      // A second capture of the same task is refused; the suite lists the case.
      expect(
        (await request(`/api/v1/projects/${projectId}/eval-cases`, { taskId: task.id })).status,
      ).toBe(409);
      const listed = (await (await request(`/api/v1/projects/${projectId}/eval-cases`)).json()) as {
        cases: EvalCase[];
      };
      expect(listed.cases.map((item) => item.id)).toEqual([evalCase.id]);
    });

    it('keeps the first base when a hand-back moves the worker session, and falls back with a flag for old tasks', async () => {
      const task = await escalatedTask();
      const base = store.orchestration.firstBase(task.id) as string;
      // A conflict hand-back rebases the worker session's worktree onto the integration head.
      store.agent.rebaseWorktree(task.workerSessionId, 'f'.repeat(40));
      expect(store.orchestration.firstBase(task.id)).toBe(base);
      expect((await capture(task.id)).baseRevision).toBe(base);
      // A task from before the base was recorded has none: the worker session's base is used.
      const second = await (async () => {
        store.sqlite.prepare('UPDATE agent_tasks SET base_revision=NULL WHERE id=?').run(task.id);
        store.agent.rebaseWorktree(task.workerSessionId, base);
        const { id } = (store.evals.cases(projectId) as { id: string }[])[0] as { id: string };
        store.evals.setCaseStatus(projectId, id, 'retired');
        return capture(task.id);
      })();
      expect(second).toMatchObject({ baseSource: 'worker_session', baseRevision: base });
    });

    it('refuses a task with no outcome and one from another project', async () => {
      const task = await escalatedTask();
      const other = (await store.createProject({ name: 'Other', path: repo })).id;
      expect(
        (await request(`/api/v1/projects/${other}/eval-cases`, { taskId: task.id })).status,
      ).toBe(404);
      expect(
        (await request(`/api/v1/projects/${projectId}/eval-cases`, { taskId: 'nope' })).status,
      ).toBe(404);
    });

    it('edits a case, clears Validate on a change that matters, and activates and retires it', async () => {
      const evalCase = await capture((await escalatedTask()).id);
      const edit = async (body: unknown) =>
        (await (
          await request(`/api/v1/projects/${projectId}/eval-cases/${evalCase.id}`, body)
        ).json()) as { case: EvalCase };
      expect((await edit({ title: 'Renamed', kind: 'regression' })).case).toMatchObject({
        title: 'Renamed',
        kind: 'regression',
      });
      expect((await edit({ level: 'session' })).case).toBeUndefined();
      expect((await edit({ checkCommand: '' })).case.checkCommand).toBeNull();
      const status = async (value: string) =>
        request(`/api/v1/projects/${projectId}/eval-cases/${evalCase.id}/status`, {
          status: value,
        });
      expect((await status('active')).status).toBe(200);
      expect(store.evals.case(projectId, evalCase.id).status).toBe('active');
      expect((await status('retired')).status).toBe(200);
      expect(store.evals.case(projectId, evalCase.id).status).toBe('retired');
    });
  });

  describe('validate', () => {
    it('refuses to run unattended commands under Ask', async () => {
      const evalCase = await capture((await escalatedTask()).id);
      const response = await request(
        `/api/v1/projects/${projectId}/eval-cases/${evalCase.id}/validate`,
        {},
      );
      expect(response.status).toBe(409);
    });

    it('fails the check on the base and passes it on a reference commit', async () => {
      const evalCase = await capture((await escalatedTask()).id);
      settings({ permission: 'auto' });
      const reference = await referenceCommit();
      const before = allRefs();
      const validate = async () =>
        (
          (await (
            await request(`/api/v1/projects/${projectId}/eval-cases/${evalCase.id}/validate`, {})
          ).json()) as { case: EvalCase }
        ).case;
      // Without a reference: the check fails on the base, as a useful case needs.
      let validated = await validate();
      expect(validated.validation).toMatchObject({
        baseFailed: true,
        referencePassed: null,
        problems: [],
        ok: true,
      });
      expect(validated.validatedAt).not.toBeNull();
      // With one, the check must pass there.
      await request(`/api/v1/projects/${projectId}/eval-cases/${evalCase.id}`, {
        referenceRevision: reference,
      });
      validated = await validate();
      expect(validated.validation).toMatchObject({
        baseFailed: true,
        referencePassed: true,
        ok: true,
      });
      // A reference that does not solve it is reported.
      await request(`/api/v1/projects/${projectId}/eval-cases/${evalCase.id}`, {
        referenceRevision: git(repo, 'rev-parse', 'main'),
      });
      validated = await validate();
      expect(validated.validation?.referencePassed).toBe(false);
      expect(validated.validation?.ok).toBe(false);
      // A check that already passes on the base proves nothing.
      await request(`/api/v1/projects/${projectId}/eval-cases/${evalCase.id}`, {
        checkCommand: 'true',
        referenceRevision: null,
      });
      validated = await validate();
      expect(validated.validation).toMatchObject({ baseFailed: false, ok: false });
      expect(validated.validation?.problems.join(' ')).toContain('proves nothing');
      // Validate writes no ref and leaves the working tree alone; its copies are removed.
      expect(allRefs()).toBe(before);
      expect(git(repo, 'status', '--porcelain')).toBe('');
    });

    it('builds a clean copy with one root commit, and handles a project in a subdirectory', async () => {
      const worktrees = createWorktrees(join(directory, 'wt'));
      await mkdir(join(repo, 'packages', 'app'), { recursive: true });
      await writeFile(join(repo, 'packages', 'app', 'a.txt'), 'a\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'app');
      const copy = await worktrees.standalone(
        join(repo, 'packages', 'app'),
        'HEAD',
        join(directory, 'copy'),
        await worktrees.subdirectory(join(repo, 'packages', 'app')),
      );
      expect(copy.path).toBe(join(directory, 'copy', 'packages', 'app'));
      expect(await readFile(join(copy.path, 'a.txt'), 'utf8')).toBe('a\n');
      expect(git(copy.root, 'rev-list', '--count', '--all')).toBe('1');
      expect(git(copy.root, 'log', '--format=%s')).toBe('Eval base');
      expect(git(copy.root, 'branch', '-a')).toBe('* main');
      expect(git(copy.root, 'remote')).toBe('');
      expect(git(copy.root, 'status', '--porcelain')).toBe('');
      // Nothing of the project's history is reachable.
      expect(() => git(copy.root, 'cat-file', '-e', git(repo, 'rev-parse', 'HEAD'))).toThrow();
    });
  });

  describe('trials', () => {
    async function activeCase() {
      const evalCase = await capture((await escalatedTask()).id);
      // Trials run unattended (Auto) and ask the team's reviewer once.
      settings({ permission: 'auto', workers: members(CODEX, CLAUDE, reviewerId) });
      return evalCase;
    }

    it('runs a worker in a one-commit repository, grades it by code and keeps the session', async () => {
      const evalCase = await activeCase();
      const seen: Record<string, string> = {};
      script(
        'worker',
        async (turn) => {
          seen.cwd = turn.cwd;
          seen.branches = git(turn.cwd, 'branch', '-a');
          seen.log = git(turn.cwd, 'log', '--format=%s');
          seen.reflog = git(turn.cwd, 'reflog');
          seen.count = git(turn.cwd, 'rev-list', '--count', '--all');
          return solve()(turn);
        },
        reviewerPasses,
      );
      const trial = await orchestrator.evals.runTrial(evalCase, null, {
        runId: newRun(evalCase).id,
        n: 1,
      });
      expect(seen.count).toBe('1');
      expect(seen.branches).toBe('* main');
      expect(seen.log).toBe('Eval base');
      expect((seen.reflog ?? '').split('\n')).toHaveLength(1);
      expect(seen.reflog).toContain('Eval base');
      expect(seen.reflog).not.toContain(evalCase.baseRevision.slice(0, 7));
      expect(seen.cwd).toContain(join('scratch', 'evals'));
      expect(trial).toMatchObject({
        status: 'done',
        checkPassed: true,
        scopeOk: true,
        reviewer: 'passed',
        criteriaMet: 1,
        criteriaTotal: 1,
        passed: true,
        taint: null,
        approvalsDenied: 0,
      });
      expect(trial.diff).toContain('DONE.md');
      // The copy is deleted and the session kept, hidden from the person's lists.
      expect(existsSync(seen.cwd as string)).toBe(false);
      expect(trial.sessionId).not.toBeNull();
      expect(store.agent.session(trial.sessionId as string).worktree?.status).toBe('discarded');
      const visible = store.state().sessions.map((session) => session.id);
      expect(visible).not.toContain(trial.sessionId);
      expect(store.state().tasks).toEqual(tasks().filter((task) => !task.title.startsWith('Eval')));
    });

    it('fails a trial whose worker does not solve the task, and denies and counts approvals', async () => {
      const evalCase = await activeCase();
      let decision = '';
      script('worker', async (turn) => {
        decision = await turn.handlers.approval(
          { key: 'a1', action: 'command', title: 'curl example.com', detail: null },
          turn.signal,
        );
        await call(turn, 'task_done', { outcome: 'failed', summary: 'Could not', criteria: [] });
        return done;
      });
      const trial = await orchestrator.evals.runTrial(evalCase, null, {
        runId: newRun(evalCase).id,
        n: 1,
      });
      expect(decision).toBe('deny');
      expect(trial).toMatchObject({
        status: 'done',
        passed: false,
        checkPassed: false,
        reviewer: null,
        approvalsDenied: 1,
      });
      // No approval ever reached the person.
      expect(store.state().approvals).toEqual([]);
      expect(store.agent.summaries().every((item) => item.pendingApprovals === 0)).toBe(true);
    });

    it('scopes by the case paths and requires a change', async () => {
      const evalCase = await activeCase();
      script('worker', solve('OTHER.md'), reviewerPasses);
      const trial = await orchestrator.evals.runTrial(evalCase, null, {
        runId: newRun(evalCase).id,
        n: 1,
      });
      expect(trial).toMatchObject({ checkPassed: false, scopeOk: false, passed: false });
      script('worker', async (turn) => {
        await call(turn, 'task_done', { outcome: 'failed', summary: 'Nothing', criteria: [] });
        return done;
      });
      const empty = await orchestrator.evals.runTrial(evalCase, null, {
        runId: newRun(evalCase).id,
        n: 1,
      });
      expect(empty.passed).toBe(false);
    });

    it('marks a trial tainted when the agent reaches the project path, and does not repeat a finished trial', async () => {
      const evalCase = await activeCase();
      script(
        'worker',
        async (turn) => {
          turn.handlers.item({
            key: 'c1',
            kind: 'command',
            status: 'complete',
            text: `cat ${repo}/README.md`,
            detail: 'hello',
          });
          return solve()(turn);
        },
        reviewerPasses,
      );
      const run = newRun(evalCase);
      const trial = await orchestrator.evals.runTrial(evalCase, null, { runId: run.id, n: 1 });
      expect(trial.status).toBe('tainted');
      expect(trial.taint).toContain(repo);
      // Shown, with its grade, but a different status than a clean trial.
      expect(trial.passed).toBe(true);
      const again = await orchestrator.evals.runTrial(evalCase, null, { runId: run.id, n: 1 });
      expect(again.id).toBe(trial.id);
      expect(
        turns.filter((turn) => turn.tools?.some((tool) => tool.name === 'task_done')),
      ).toHaveLength(2);
      // A git command aimed outside the trial is caught too.
      script(
        'worker',
        async (turn) => {
          turn.handlers.item({
            key: 'c2',
            kind: 'command',
            status: 'complete',
            text: `git -C ${directory}/elsewhere log`,
            detail: '',
          });
          return solve()(turn);
        },
        reviewerPasses,
      );
      const aimed = await orchestrator.evals.runTrial(evalCase, null, {
        runId: newRun(evalCase).id,
        n: 1,
      });
      expect(aimed.status).toBe('tainted');
      expect(aimed.taint).toContain('git outside');
    });

    it('swaps a candidate prompt body into the worker without writing the agent file', async () => {
      const evalCase = await activeCase();
      const file = join(directory, 'agents', `${CODEX}.md`);
      const fileBefore = await readFile(file, 'utf8');
      const configBefore = store.orchestration.config(CODEX);
      const instructions: string[] = [];
      const grab: Script = async (turn) => {
        instructions.push(turn.instructions ?? '');
        return solve()(turn);
      };
      script('worker', grab, reviewerPasses, grab, reviewerPasses);
      const subject: EvalSubject = {
        kind: 'agent',
        targetId: CODEX,
        textSha256: 'a'.repeat(64),
        newText: 'CANDIDATE-BODY: always write DONE.md first.',
      };
      await orchestrator.evals.runTrial(evalCase, null, { runId: newRun(evalCase).id, n: 1 });
      const candidate = await orchestrator.evals.runTrial(evalCase, subject, {
        runId: newRun(evalCase).id,
        n: 1,
      });
      expect(instructions[0]).not.toContain('CANDIDATE-BODY');
      expect(instructions[1]).toContain('CANDIDATE-BODY: always write DONE.md first.');
      // The same worker guide and brief frame both arms.
      expect(instructions[0]).toContain('You are a worker in a coordinated session');
      expect(instructions[1]).toContain('You are a worker in a coordinated session');
      expect(
        turns.filter((turn) =>
          turn.text.startsWith('Task from your coordinator: Eval: Add DONE.md'),
        ),
      ).toHaveLength(2);
      expect(store.agent.session(candidate.sessionId as string).agent?.sha256).toBe(
        subject.textSha256,
      );
      expect(await readFile(file, 'utf8')).toBe(fileBefore);
      expect(store.orchestration.config(CODEX)).toEqual(configBefore);
      expect(library.get(CODEX).prompt).toBe(configBefore.prompt);
    });

    it('leaves outcome rows, session lists and the review pass input unchanged', async () => {
      const evalCase = await activeCase();
      const pass = store.orchestration.startReviewPass({
        projectId,
        sessionId: null,
        runtime: 'claude',
        model: '',
        effort: '',
        origin: 'manual',
      });
      const input = orchestrator.review.buildInput(pass);
      const rows = store.orchestration.taskOutcomes(projectId);
      const sessionRows = store.orchestration.sessionOutcomes(projectId);
      const sessions = store.sessionsOf(projectId).map((item) => item.id);
      const taskIds = store.orchestration.taskIdsOfProject(projectId);
      script('worker', solve(), reviewerPasses);
      const run = newRun(evalCase);
      await orchestrator.evals.runTrial(evalCase, null, { runId: run.id, n: 1 });
      expect(store.orchestration.taskOutcomes(projectId)).toEqual(rows);
      expect(store.orchestration.sessionOutcomes(projectId)).toEqual(sessionRows);
      expect(store.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_task_outcomes').get()).toEqual({
        n: 1,
      });
      expect(store.sessionsOf(projectId).map((item) => item.id)).toEqual(sessions);
      expect(store.orchestration.taskIdsOfProject(projectId)).toEqual(taskIds);
      expect(orchestrator.review.buildInput(pass)).toBe(input);
      // The run has its hidden coordinator, and the trial's tasks hang off it.
      expect(store.evals.run(run.id).coordinatorSessionId).not.toBeNull();
      expect(
        store.orchestration.tasks(store.evals.run(run.id).coordinatorSessionId as string),
      ).toHaveLength(2);
    });

    it('writes nothing in the project: working tree, refs/heads and the other refs stay as they were', async () => {
      const evalCase = await activeCase();
      const before = {
        refs: allRefs(),
        status: git(repo, 'status', '--porcelain'),
        head: git(repo, 'rev-parse', 'HEAD'),
      };
      script('worker', solve(), reviewerPasses);
      await orchestrator.evals.runTrial(evalCase, null, { runId: newRun(evalCase).id, n: 1 });
      expect(allRefs()).toBe(before.refs);
      expect(git(repo, 'status', '--porcelain')).toBe(before.status);
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(before.head);
      expect(existsSync(join(repo, 'DONE.md'))).toBe(false);
      // Nothing was left in the scratch folder for the trial.
      expect(existsSync(join(directory, 'scratch', 'evals'))).toBe(true);
      expect(
        execFileSync('ls', [join(directory, 'scratch', 'evals')], { encoding: 'utf8' }).trim(),
      ).toBe('');
    });

    it('refuses to run under Ask, a playbook subject, or a session case', async () => {
      const evalCase = await activeCase();
      const run = newRun(evalCase);
      await expect(
        orchestrator.evals.runTrial(
          evalCase,
          { kind: 'playbook', targetId: 'team:x', textSha256: 'a'.repeat(64), newText: 'x' },
          { runId: run.id, n: 1 },
        ),
      ).rejects.toThrow('not gated');
      await expect(
        orchestrator.evals.runTrial({ ...evalCase, level: 'session' }, null, {
          runId: run.id,
          n: 1,
        }),
      ).rejects.toThrow('task cases');
      settings({ permission: 'ask' });
      await expect(
        orchestrator.evals.runTrial(evalCase, null, { runId: run.id, n: 1 }),
      ).rejects.toThrow('Auto');
    });

    it('records an error, not a grade, when the worker never runs', async () => {
      const evalCase = await activeCase();
      script('worker', async () => ({ status: 'failed', error: 'The runtime crashed' }));
      const trial = await orchestrator.evals.runTrial(evalCase, null, {
        runId: newRun(evalCase).id,
        n: 1,
      });
      expect(trial).toMatchObject({ status: 'error', passed: null });
      expect(trial.error).toContain('The runtime crashed');
    });

    it('refuses every person-originated turn, start and worktree on a hidden eval session', async () => {
      const evalCase = await activeCase();
      script('worker', solve(), reviewerPasses);
      const runId = newRun(evalCase).id;
      const trial = await orchestrator.evals.runTrial(evalCase, null, { runId, n: 1 });
      const coordinator = store.evals.run(runId).coordinatorSessionId as string;
      const before = turns.length;
      const heads_ = heads();
      for (const id of [trial.sessionId as string, coordinator]) {
        const sent = await request(`/api/v1/sessions/${id}/agent/messages`, {
          text: 'edit things',
        });
        expect(sent.status).toBe(409);
        expect(((await sent.json()) as { error: string }).error).toContain('evaluation session');
        expect((await request(`/api/v1/sessions/${id}/worktree`, {})).status).toBe(409);
        // Nor can the host be asked directly, whoever the origin.
        await expect(host.deliver(id, 'go', 'coordinator')).rejects.toThrow(/evaluation session/);
        await expect(host.deliver(id, 'go', 'engine')).rejects.toThrow(/evaluation session/);
      }
      expect(turns).toHaveLength(before);
      expect(heads()).toBe(heads_);
      expect(git(repo, 'status', '--porcelain')).toBe('');
      expect(store.agent.session(trial.sessionId as string).hidden).toBe(true);
    });

    it('does not grade what the setup command wrote as the change', async () => {
      const evalCase = await activeCase();
      store.evals.updateCase(projectId, evalCase.id, {
        setupCommand: 'echo generated > SETUP.md',
        paths: ['DONE.md'],
      });
      script('worker', solve(), reviewerPasses);
      const done_ = await orchestrator.evals.runTrial(
        store.evals.case(projectId, evalCase.id),
        null,
        { runId: newRun(evalCase).id, n: 1 },
      );
      expect(done_).toMatchObject({ status: 'done', scopeOk: true, passed: true });
      expect(done_.diff).toContain('DONE.md');
      expect(done_.diff).not.toContain('SETUP.md');
      // A worker that changes nothing is not credited with the setup output, even if the check passes.
      store.evals.updateCase(projectId, evalCase.id, {
        checkCommand: 'test -f SETUP.md',
        paths: [],
      });
      script('worker', async (turn) => {
        await call(turn, 'task_done', TASK_DONE);
        return done;
      });
      const idle = await orchestrator.evals.runTrial(
        store.evals.case(projectId, evalCase.id),
        null,
        { runId: newRun(evalCase).id, n: 1 },
      );
      expect(idle).toMatchObject({ checkPassed: true, passed: false });
      expect(idle.diff).toBe('');
    });

    it('taints a trial whose .git was redirected at the project, without touching the project', async () => {
      const evalCase = await activeCase();
      script('worker', async (turn) => {
        await rm(join(turn.cwd, '.git'), { recursive: true, force: true });
        await writeFile(join(turn.cwd, '.git'), `gitdir: ${join(repo, '.git')}\n`);
        await writeFile(join(turn.cwd, 'DONE.md'), 'done\n');
        await call(turn, 'task_done', TASK_DONE);
        return done;
      });
      const refs = allRefs();
      const trial = await orchestrator.evals.runTrial(evalCase, null, {
        runId: newRun(evalCase).id,
        n: 1,
      });
      expect(trial.status).toBe('tainted');
      expect(trial.taint).toContain('outside itself');
      expect(trial.passed).toBeNull();
      expect(allRefs()).toBe(refs);
      expect(git(repo, 'status', '--porcelain')).toBe('');
    });

    it('taints a trial that links to a path outside its copy', async () => {
      const evalCase = await activeCase();
      script('worker', async (turn) => {
        await symlink(repo, join(turn.cwd, 'DONE.md'));
        await call(turn, 'task_done', TASK_DONE);
        return done;
      });
      const trial = await orchestrator.evals.runTrial(evalCase, null, {
        runId: newRun(evalCase).id,
        n: 1,
      });
      expect(trial.status).toBe('tainted');
      expect(trial.taint).toContain('link');
    });

    it('starts no turn when the run is stopped during setup', async () => {
      const evalCase = await activeCase();
      store.evals.updateCase(projectId, evalCase.id, { setupCommand: 'sleep 30' });
      store.evals.setCaseStatus(projectId, evalCase.id, 'active');
      const aborter = new AbortController();
      const runId = newRun(evalCase).id;
      const before = turns.length;
      const pending = orchestrator.evals.runTrial(store.evals.case(projectId, evalCase.id), null, {
        runId,
        n: 1,
        signal: aborter.signal,
      });
      await until(() => store.evals.trials(runId)[0]?.status === 'running', 'the trial to start');
      await new Promise((resolve) => setTimeout(resolve, 200));
      aborter.abort();
      const trial = await pending;
      expect(trial.status).toBe('stopped');
      expect(turns).toHaveLength(before);
    }, 15_000);

    it('removes copies no trial of this process uses and marks their sessions discarded', async () => {
      const stale = join(directory, 'scratch', 'evals', 'stale-trial');
      await mkdir(stale, { recursive: true });
      const session = await store.createSession({ projectId, title: 'old trial' });
      store.agent.attachWorktree(session.id, { path: stale, branch: 'main', baseRevision: 'a' });
      await orchestrator.evals.cleanup();
      expect(existsSync(stale)).toBe(false);
      expect(store.agent.session(session.id).worktree?.status).toBe('discarded');
    });

    it('looks tasks up by id, whatever else the project has', async () => {
      const task = await escalatedTask();
      expect(store.orchestration.taskOutcome(task.id)?.taskId).toBe(task.id);
      expect(store.orchestration.taskOutcome('nope')).toBeNull();
      expect(
        store.orchestration.taskOutcomesById([task.id, 'nope']).map((row) => row.taskId),
      ).toEqual([task.id]);
    });
  });

  describe('runs', () => {
    const usage = (input: number, output: number): LiveTurnResult => ({
      status: 'completed',
      error: null,
      usage: { scope: 'turn', input, output, cacheRead: 0, cacheWrite: 0 },
    });
    /** An active, checked case with its own file: it passes when the worker writes `<title>.md`. */
    async function makeCase(
      title: string,
      kind: 'capability' | 'regression',
      over: { sourceSessionId?: string; sourceTaskId?: string; agent?: string } = {},
    ) {
      const id = randomUUID();
      const sha = git(repo, 'rev-parse', 'HEAD');
      const baseRef = `refs/ai-workspace/evals/${id}`;
      git(repo, 'update-ref', baseRef, sha);
      store.evals.createCase({
        projectId,
        id,
        kind,
        title,
        sourceTaskId: over.sourceTaskId ?? null,
        sourceSessionId: over.sourceSessionId ?? null,
        sourceOutcome: 'revision_limit',
        baseRevision: sha,
        baseRef,
        baseSubdir: '',
        baseSource: 'first_attempt',
        prompt: `Create ${title}.md`,
        criteria: ['It exists'],
        checkCommand: `test -f ${title}.md`,
        paths: [`${title}.md`],
        setupCommand: '',
        agent: {
          configId: over.agent ?? CODEX,
          name: 'Agent',
          role: null,
          runtime: 'codex',
          model: '',
          effort: '',
          sha256: null,
        },
      });
      store.evals.setCaseStatus(projectId, id, 'active');
      return store.evals.case(projectId, id);
    }
    /**
     * A scripted worker: `outcome(title, arm, n)` says whether trial n of that case passes. The
     * reviewer always agrees. `order` records every worker turn as `<title><n>`.
     */
    const order: string[] = [];
    function scripted(
      outcome: (title: string, arm: string, n: number) => 'pass' | 'fail' | 'error',
      cost = 150,
    ) {
      const counts = new Map<string, number>();
      order.length = 0;
      behavior = async (turn) => {
        if (turn.text.includes('Review: Eval:')) return reviewerPasses(turn, 'claude');
        const title = /Eval: (\S+)/.exec(turn.text)?.[1] ?? '';
        const text = turn.instructions ?? '';
        const arm = text.includes('FIX-CAP')
          ? 'fix'
          : text.includes('BREAK-REG')
            ? 'break'
            : 'base';
        const key = `${arm}:${title}`;
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        order.push(`${title}${n}`);
        const result = outcome(title, arm, n);
        if (result === 'error') return { status: 'failed', error: 'The runtime crashed' };
        if (result === 'pass') await writeFile(join(turn.cwd, `${title}.md`), 'done\n');
        await call(
          turn,
          'task_done',
          result === 'pass' ? TASK_DONE : { outcome: 'failed', summary: 'No', criteria: [] },
        );
        return usage(cost, 0);
      };
    }
    const prepare = () =>
      settings({ permission: 'auto', workers: members(CODEX, CLAUDE, reviewerId) });
    const startRun = async (body: Record<string, unknown> = {}) => {
      const response = await request(`/api/v1/projects/${projectId}/eval-runs`, body);
      return { response, body: (await response.json()) as { run: EvalRun; error?: string } };
    };
    const finish = async (runId: string) => {
      await orchestrator.evals.settled(runId);
      return store.evals.run(runId);
    };
    const summaryOf = (run: EvalRun) => run.summary as unknown as EvalSummary;

    it('reports pass@k and pass^k that match the scripted outcomes, trial 1s before trial 2s', async () => {
      prepare();
      await makeCase('A', 'capability');
      await makeCase('B', 'capability');
      await makeCase('C', 'regression');
      const plan: Record<string, string> = { A: 'PFP', B: 'FFF', C: 'PPP' };
      scripted((title, _arm, n) => (plan[title]?.[n - 1] === 'P' ? 'pass' : 'fail'));
      const heads = allRefs();
      const { response, body } = await startRun({});
      expect(response.status).toBe(201);
      expect(body.run).toMatchObject({ role: 'manual', k: 3, status: 'queued' });
      expect(body.run.budget).toEqual({
        maxCases: 20,
        maxTrials: 60,
        maxTokens: null,
        parallel: 1,
      });
      const run = await finish(body.run.id);
      expect(run.status).toBe('done');
      // Case by case across n: every case's trial 1, then every trial 2.
      expect(order).toEqual(['A1', 'B1', 'C1', 'A2', 'B2', 'C2', 'A3', 'B3', 'C3']);
      const summary = summaryOf(run);
      const byTitle = (title: string) =>
        summary.cases.find(
          (item) => item.caseId === store.evals.cases(projectId).find((c) => c.title === title)?.id,
        );
      expect(byTitle('A')).toMatchObject({ passed: 2, passAtK: true, passPowK: false });
      expect(byTitle('B')).toMatchObject({ passed: 0, passAtK: false, passPowK: false });
      expect(byTitle('C')).toMatchObject({ passed: 3, passAtK: true, passPowK: true });
      expect(summary.capability).toMatchObject({ cases: 2, passAtK: 1, passedTrials: 2 });
      expect(summary.regression).toMatchObject({ cases: 1, passPowK: 1, passedTrials: 3 });
      expect(run.inputTokens).toBe(9 * 150);
      expect(run.wallMs).toBeGreaterThan(0);
      expect(run.startedAt).not.toBeNull();
      expect(run.endedAt).not.toBeNull();
      expect(allRefs()).toBe(heads);
      // The run view lists the grid and its cases; the diff is fetched per trial.
      const view = (await (
        await request(`/api/v1/projects/${projectId}/eval-runs/${run.id}`)
      ).json()) as { trials: { id: string; diff?: string }[]; cases: { title: string }[] };
      expect(view.trials).toHaveLength(9);
      expect(view.trials[0]).not.toHaveProperty('diff');
      expect(view.cases.map((item) => item.title)).toEqual(['A', 'B', 'C']);
      const trial = (await (
        await request(
          `/api/v1/projects/${projectId}/eval-runs/${run.id}/trials/${view.trials[0]?.id}`,
        )
      ).json()) as { trial: { diff: string } };
      expect(trial.trial.diff).toContain('A.md');
    });

    it('estimates from the source tasks recorded tokens times k, and says unknown without them', async () => {
      const known = await capture((await escalatedTask()).id);
      prepare();
      store.sqlite
        .prepare(
          'UPDATE agent_task_outcomes SET input_tokens=100, output_tokens=50 WHERE task_id=?',
        )
        .run(known.sourceTaskId);
      store.evals.setCaseStatus(projectId, known.id, 'active');
      const estimate = async (body: Record<string, unknown>) =>
        (await (
          await request(`/api/v1/projects/${projectId}/eval-runs/estimate`, body)
        ).json()) as {
          estimate: { cases: number; trials: number; tokens: number | null; unknownCases: number };
        };
      expect((await estimate({})).estimate).toEqual({
        cases: 1,
        trials: 3,
        tokens: 450,
        unknownCases: 0,
      });
      await makeCase('Z', 'capability');
      expect((await estimate({ k: 2 })).estimate).toEqual({
        cases: 2,
        trials: 4,
        tokens: 300,
        unknownCases: 1,
      });
      const zOnly = (await estimate({ caseIds: [store.evals.cases(projectId)[0]?.id] })).estimate;
      expect(zOnly).toEqual({ cases: 1, trials: 3, tokens: null, unknownCases: 1 });
      // maxCases and maxTrials cap the case list; parallel is at most 3.
      expect((await estimate({ maxCases: 1 })).estimate.cases).toBe(1);
      expect((await estimate({ k: 3, maxTrials: 3 })).estimate.cases).toBe(1);
      expect(
        (await request(`/api/v1/projects/${projectId}/eval-runs/estimate`, { parallel: 4 })).status,
      ).toBe(400);
      expect(
        (await request(`/api/v1/projects/${projectId}/eval-runs/estimate`, { k: 5, maxTrials: 3 }))
          .status,
      ).toBe(400);
    });

    it('stops starting trials at maxTokens and ends over_budget', async () => {
      prepare();
      await makeCase('A', 'capability');
      await makeCase('B', 'capability');
      await makeCase('C', 'regression');
      scripted(() => 'pass', 150);
      const { body } = await startRun({ maxTokens: 400 });
      const run = await finish(body.run.id);
      // Three trials spend 450 tokens, past the soft cap: no fourth trial starts.
      expect(run.status).toBe('over_budget');
      expect(order).toEqual(['A1', 'B1', 'C1']);
      expect(store.evals.trials(run.id).filter((t) => t.status === 'skipped')).toHaveLength(6);
      expect(run.inputTokens).toBe(450);
    });

    it('stops on request', async () => {
      prepare();
      await makeCase('A', 'capability');
      await makeCase('B', 'capability');
      let started = false;
      behavior = async (turn) => {
        started = true;
        await new Promise<void>((resolve) =>
          turn.signal.addEventListener('abort', () => resolve()),
        );
        return { status: 'interrupted', error: null };
      };
      const { body } = await startRun({ k: 2 });
      await until(() => started, 'the first trial');
      const stopped = await request(
        `/api/v1/projects/${projectId}/eval-runs/${body.run.id}/stop`,
        {},
      );
      expect(stopped.status).toBe(200);
      const run = await finish(body.run.id);
      expect(run.status).toBe('stopped');
      expect(store.evals.trials(run.id).map((t) => t.status)).toEqual([
        'stopped',
        'skipped',
        'skipped',
        'skipped',
      ]);
      // A run that ended cannot be stopped again.
      expect(
        (await request(`/api/v1/projects/${projectId}/eval-runs/${body.run.id}/stop`, {})).status,
      ).toBe(409);
    });

    it('requeues the trial a Stop cut short when the run is resumed', async () => {
      prepare();
      await makeCase('A', 'capability');
      let started = false;
      behavior = async (turn) => {
        started = true;
        await new Promise<void>((resolve) =>
          turn.signal.addEventListener('abort', () => resolve()),
        );
        return { status: 'interrupted', error: null };
      };
      const { body } = await startRun({ k: 1 });
      await until(() => started, 'the trial');
      await request(`/api/v1/projects/${projectId}/eval-runs/${body.run.id}/stop`, {});
      const stopped = await finish(body.run.id);
      expect(stopped.status).toBe('stopped');
      expect(store.evals.trials(stopped.id).map((t) => t.status)).toEqual(['stopped']);
      scripted(() => 'pass');
      const resumed = await request(
        `/api/v1/projects/${projectId}/eval-runs/${body.run.id}/resume`,
        {},
      );
      expect(resumed.status).toBe(200);
      const again = await finish(body.run.id);
      expect(again.status).toBe('done');
      expect(order).toEqual(['A1']);
      expect(store.evals.trials(again.id).map((t) => [t.status, t.passed])).toEqual([
        ['done', true],
      ]);
    });

    it('kills a running check when the run is stopped', async () => {
      prepare();
      const item = await makeCase('A', 'capability');
      store.evals.updateCase(projectId, item.id, { checkCommand: 'sleep 30' });
      let solved = false;
      behavior = async (turn) => {
        if (turn.text.includes('Review: Eval:')) return reviewerPasses(turn, 'claude');
        await writeFile(join(turn.cwd, 'A.md'), 'done\n');
        await call(turn, 'task_done', TASK_DONE);
        solved = true;
        return done;
      };
      const { body } = await startRun({ k: 1 });
      await until(() => solved, 'the worker');
      await new Promise((resolve) => setTimeout(resolve, 300));
      await request(`/api/v1/projects/${projectId}/eval-runs/${body.run.id}/stop`, {});
      const run = await finish(body.run.id);
      expect(run.status).toBe('stopped');
      expect(store.evals.trials(run.id).map((t) => t.status)).toEqual(['stopped']);
    }, 15_000);

    it('marks a running run interrupted on restart and resumes only the unfinished trials', async () => {
      prepare();
      const a = await makeCase('A', 'capability');
      const b = await makeCase('B', 'capability');
      const c = await makeCase('C', 'regression');
      scripted(() => 'pass');
      // A run the engine was driving when it went down: A1 and B1 finished, C1 was running.
      const run = store.evals.createRun({
        projectId,
        role: 'manual',
        caseIds: [a.id, b.id, c.id],
        k: 2,
        budget: { maxCases: 20, maxTrials: 60, maxTokens: null, parallel: 1 },
      });
      store.evals.setRunStatus(run.id, 'running');
      for (const item of [a, b])
        await orchestrator.evals.runTrial(item, null, { runId: run.id, n: 1 });
      const stuck = store.evals.createTrial(run.id, c.id, 1);
      store.evals.startTrial(stuck.id, null);
      order.length = 0;
      store.orchestration.recover();
      expect(store.evals.run(run.id).status).toBe('interrupted');
      expect(store.evals.run(run.id).endedAt).not.toBeNull();
      const resumed = await request(`/api/v1/projects/${projectId}/eval-runs/${run.id}/resume`, {});
      expect(resumed.status).toBe(200);
      const done_ = await finish(run.id);
      expect(done_.status).toBe('done');
      // Finished trials are not repeated: the first one run is C's.
      expect(order).toEqual(['C1', 'A2', 'B2', 'C2']);
      const trials = store.evals.trials(run.id);
      expect(trials).toHaveLength(6);
      expect(trials.every((t) => t.status === 'done' && t.passed)).toBe(true);
      expect(summaryOf(done_).trials).toMatchObject({ planned: 6, finished: 6, passed: 6 });
      // A finished run cannot be resumed.
      expect(
        (await request(`/api/v1/projects/${projectId}/eval-runs/${run.id}/resume`, {})).status,
      ).toBe(409);
    });

    it('refuses while a review pass or another eval run is going, and under Ask', async () => {
      await makeCase('A', 'capability');
      expect((await startRun({})).response.status).toBe(409);
      prepare();
      const pass = store.orchestration.startReviewPass({
        projectId,
        sessionId: null,
        runtime: 'claude',
        model: '',
        effort: '',
        origin: 'manual',
      });
      const refused = await startRun({});
      expect(refused.response.status).toBe(409);
      expect(refused.body.error).toContain('review pass');
      store.orchestration.finishReviewPass(pass.id, 'cancelled');
      const other = store.evals.createRun({
        projectId,
        role: 'manual',
        caseIds: [],
        k: 1,
        budget: { maxCases: 20, maxTrials: 60, maxTokens: null, parallel: 1 },
      });
      store.evals.setRunStatus(other.id, 'running');
      const busy = await startRun({});
      expect(busy.response.status).toBe(409);
      expect(busy.body.error).toContain('already running');
      store.evals.setRunStatus(other.id, 'done');
      scripted(() => 'pass');
      const started = await startRun({ k: 1 });
      expect(started.response.status).toBe(201);
      await finish(started.body.run.id);
    });

    it('keeps the last ten runs of a project and deletes the sessions of the rest', async () => {
      prepare();
      await makeCase('A', 'capability');
      scripted(() => 'pass');
      const first = (await startRun({ k: 1 })).body.run;
      await finish(first.id);
      const coordinator = store.evals.run(first.id).coordinatorSessionId as string;
      const trialSession = store.evals.trials(first.id)[0]?.sessionId as string;
      const sessionCount = (id: string) =>
        (
          store.sqlite.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id=?').get(id) as {
            n: number;
          }
        ).n;
      expect(sessionCount(coordinator)).toBe(1);
      expect(sessionCount(trialSession)).toBe(1);
      for (let i = 0; i < 9; i++) {
        const run = store.evals.createRun({
          projectId,
          role: 'manual',
          caseIds: [],
          k: 1,
          budget: { maxCases: 20, maxTrials: 60, maxTokens: null, parallel: 1 },
        });
        store.evals.setRunStatus(run.id, 'done');
      }
      expect(store.evals.runs(projectId, 100)).toHaveLength(10);
      const last = (await startRun({ k: 1 })).body.run;
      await finish(last.id);
      await until(() => store.evals.runs(projectId, 100).length === 10, 'retention');
      const kept = store.evals.runs(projectId, 100).map((run) => run.id);
      expect(kept).toContain(last.id);
      expect(kept).not.toContain(first.id);
      await until(() => sessionCount(coordinator) === 0, 'the sessions to go');
      expect(sessionCount(trialSession)).toBe(0);
      expect(
        store.sqlite.prepare('SELECT COUNT(*) AS n FROM eval_trials WHERE run_id=?').get(first.id),
      ).toEqual({ n: 0 });
    });

    it('reads the repository instructions from the trial copy, not the project files', async () => {
      await writeFile(join(repo, 'AGENTS.md'), 'BASE RULES: keep it small\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'agents');
      const evalCase = await capture((await escalatedTask()).id);
      prepare();
      // A Claude worker always gets the file in its instructions.
      store.sqlite
        .prepare('UPDATE eval_cases SET agent_snapshot=? WHERE id=?')
        .run(
          JSON.stringify({ ...evalCase.agent, configId: CLAUDE, runtime: 'claude' }),
          evalCase.id,
        );
      // The project's current file moved on after the base was pinned.
      await writeFile(join(repo, 'AGENTS.md'), 'NEW RULES: rewrite everything\n');
      const seen: string[] = [];
      script(
        'worker',
        async (turn) => {
          seen.push(turn.instructions ?? '');
          return solve()(turn);
        },
        reviewerPasses,
      );
      await orchestrator.evals.runTrial(store.evals.case(projectId, evalCase.id), null, {
        runId: newRun(evalCase).id,
        n: 1,
      });
      expect(seen[0]).toContain('BASE RULES: keep it small');
      expect(seen[0]).not.toContain('NEW RULES');
    });
  });

  describe('the gate', () => {
    const FIX = 'FIX-CAP: write the file named in the task first.';
    const BREAK = 'BREAK-REG: skip anything that already works.';
    const BASE_PROMPT = 'Be careful.\nAlways write tests.';
    let passId: string;
    const usage = (): LiveTurnResult => ({
      status: 'completed',
      error: null,
      usage: { scope: 'turn', input: 100, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const order: string[] = [];

    async function makeCase(
      title: string,
      kind: 'capability' | 'regression',
      over: { sourceSessionId?: string; sourceTaskId?: string; agent?: string } = {},
    ) {
      const id = randomUUID();
      const sha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'update-ref', `refs/ai-workspace/evals/${id}`, sha);
      store.evals.createCase({
        projectId,
        id,
        kind,
        title,
        sourceTaskId: over.sourceTaskId ?? null,
        sourceSessionId: over.sourceSessionId ?? null,
        sourceOutcome: 'revision_limit',
        baseRevision: sha,
        baseRef: `refs/ai-workspace/evals/${id}`,
        baseSubdir: '',
        baseSource: 'first_attempt',
        prompt: `Create ${title}.md`,
        criteria: ['It exists'],
        checkCommand: `test -f ${title}.md`,
        paths: [`${title}.md`],
        setupCommand: '',
        agent: {
          configId: over.agent ?? CODEX,
          name: 'Agent',
          role: null,
          runtime: 'codex',
          model: '',
          effort: '',
          sha256: null,
        },
      });
      store.evals.setCaseStatus(projectId, id, 'active');
      return store.evals.case(projectId, id);
    }
    /** `n` active cases: the first `caps` are capability cases, the rest regression cases. */
    async function suite(
      caps: number,
      regressions: number,
      over: Parameters<typeof makeCase>[2] = {},
    ) {
      for (let i = 0; i < caps; i++) await makeCase(`Cap${i}`, 'capability', over);
      for (let i = 0; i < regressions; i++) await makeCase(`Reg${i}`, 'regression', over);
    }
    /** Baseline fails capability cases and passes regression ones; candidates change that. */
    function behave() {
      order.length = 0;
      behavior = async (turn) => {
        if (turn.text.includes('Review: Eval:')) return reviewerPasses(turn, 'claude');
        const title = /Eval: (\S+)/.exec(turn.text)?.[1] ?? '';
        const text = turn.instructions ?? '';
        const arm = text.includes('FIX-CAP')
          ? 'fix'
          : text.includes('BREAK-REG')
            ? 'break'
            : 'base';
        order.push(`${arm}:${title}`);
        const pass =
          arm === 'fix'
            ? true
            : arm === 'break'
              ? title !== 'Reg0' && !title.startsWith('Cap')
              : title.startsWith('Reg');
        if (pass) await writeFile(join(turn.cwd, `${title}.md`), 'done\n');
        await call(
          turn,
          'task_done',
          pass ? TASK_DONE : { outcome: 'failed', summary: 'No', criteria: [] },
        );
        return usage();
      };
    }
    const propose = (
      oldText: string,
      newText: string,
      extra: { kind?: 'agent' | 'playbook'; evidence?: string[]; targetId?: string } = {},
    ) =>
      store.orchestration.addReviewProposal({
        projectId,
        passId,
        kind: extra.kind ?? 'agent',
        targetId: extra.targetId ?? CODEX,
        oldText,
        newText,
        reason: 'because',
        evidence: extra.evidence ?? [],
      });
    const evaluate = (proposalId: string, body: Record<string, unknown> = {}) =>
      request(`/api/v1/projects/${projectId}/review-proposals/${proposalId}/evaluate`, {
        k: 2,
        ...body,
      });
    const gate = async (proposalId: string) =>
      (
        (await (
          await request(`/api/v1/projects/${projectId}/review-proposals/${proposalId}/gate`)
        ).json()) as { gate: Record<string, unknown> | null }
      ).gate as {
        verdict: string | null;
        baseline: EvalRun;
        candidate: EvalRun;
        baselineReused: boolean;
        evidenceCases: { id: string }[];
        cases: { id: string }[];
        decision: { verdict: string; regressionDrops: string[] } | null;
        candidateTrials: { sessionId: string | null }[];
        active: boolean;
      };
    const settle = async (proposalId: string) => {
      const state = await gate(proposalId);
      await orchestrator.evals.settled(state.candidate.id);
      return gate(proposalId);
    };

    beforeEach(() => {
      library.update(CODEX, { prompt: BASE_PROMPT, sha256: library.get(CODEX).sha256 });
      settings({ permission: 'auto', workers: members(CODEX, CLAUDE, reviewerId) });
      passId = store.orchestration.startReviewPass({
        projectId,
        sessionId: null,
        runtime: 'claude',
        model: '',
        effort: '',
        origin: 'manual',
      }).id;
      store.orchestration.finishReviewPass(passId, 'done', { summary: '' });
    });

    it('says better for a candidate that fixes capability cases, reuses the baseline, and says worse for one that breaks a regression case', async () => {
      await suite(4, 4);
      behave();
      const fix = propose('Always write tests.', FIX);
      const before = await readFile(join(directory, 'agents', `${CODEX}.md`), 'utf8');
      const started = await evaluate(fix.id);
      expect(started.status).toBe(201);
      const better = await settle(fix.id);
      expect(better.verdict).toBe('better');
      expect(better.decision?.verdict).toBe('better');
      expect(better.baseline.status).toBe('done');
      expect(better.candidate.subject?.newText).toContain(FIX);
      expect(better.baselineReused).toBe(false);
      expect(better.candidate.caseIds).toHaveLength(8);
      expect(better.candidateTrials[0]?.sessionId).not.toBeNull();
      // The gate columns are stored on the proposal; the agent file was never written.
      expect(store.orchestration.reviewProposal(projectId, fix.id)).toMatchObject({
        gateBaselineRunId: better.baseline.id,
        gateCandidateRunId: better.candidate.id,
        gateVerdict: 'better',
        status: 'pending',
      });
      expect(await readFile(join(directory, 'agents', `${CODEX}.md`), 'utf8')).toBe(before);
      expect(library.get(CODEX).prompt).toBe(BASE_PROMPT);
      // Same case set, text hash and k: the next gate reuses the baseline and runs only the candidate.
      const breaks = propose('Be careful.', BREAK);
      order.length = 0;
      expect((await evaluate(breaks.id)).status).toBe(201);
      const worse = await settle(breaks.id);
      expect(worse.baselineReused).toBe(true);
      expect(worse.baseline.id).toBe(better.baseline.id);
      expect(order.every((entry) => entry.startsWith('break:'))).toBe(true);
      expect(order).toHaveLength(16);
      expect(worse.verdict).toBe('worse');
      expect(worse.decision?.regressionDrops).toHaveLength(1);
      // Rejecting leaves every file unchanged; accepting a worse proposal still works.
      expect(
        (await request(`/api/v1/projects/${projectId}/review-proposals/${fix.id}/reject`, {}))
          .status,
      ).toBe(200);
      expect(await readFile(join(directory, 'agents', `${CODEX}.md`), 'utf8')).toBe(before);
      expect(library.get(CODEX).prompt).toBe(BASE_PROMPT);
      const accepted = await request(
        `/api/v1/projects/${projectId}/review-proposals/${breaks.id}/accept`,
        {},
      );
      expect(accepted.status).toBe(200);
      expect(library.get(CODEX).prompt).toContain(BREAK);
    }, 60_000);

    it('refuses a suite under 8 cases as too small', async () => {
      await suite(4, 3);
      const proposal = propose('Always write tests.', FIX);
      const response = await evaluate(proposal.id);
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: string }).error).toContain('Suite too small');
      expect(store.evals.runs(projectId)).toHaveLength(0);
      // Cases of other agents do not count.
      await makeCase('Other', 'capability', { agent: CLAUDE });
      expect((await evaluate(proposal.id)).status).toBe(409);
    });

    it('leaves evidence cases out of the verdict and lists them separately', async () => {
      await suite(4, 4);
      const cited = await makeCase('Cited', 'capability', {
        sourceSessionId: 'session-from-evidence',
      });
      const proposal = propose('Always write tests.', FIX, { evidence: ['session-from-evidence'] });
      const estimate = (await (
        await request(
          `/api/v1/projects/${projectId}/review-proposals/${proposal.id}/evaluate/estimate`,
          { k: 2 },
        )
      ).json()) as {
        cases: { id: string }[];
        evidenceCases: { id: string }[];
        baselineReused: boolean;
        estimate: { trials: number };
      };
      expect(estimate.cases).toHaveLength(8);
      expect(estimate.cases.map((item) => item.id)).not.toContain(cited.id);
      expect(estimate.evidenceCases.map((item) => item.id)).toEqual([cited.id]);
      expect(estimate.estimate.trials).toBe(16);
      // Cited by task id works too, and with 8 cases of which one is evidence the suite is too small.
      store.sqlite.prepare("UPDATE eval_cases SET status='retired' WHERE title='Reg3'").run();
      const small = await evaluate(proposal.id);
      expect(small.status).toBe(409);
      expect(((await small.json()) as { error: string }).error).toContain('7 usable');
      // The running gate's case list leaves the evidence case out and shows it apart.
      store.evals.setCaseStatus(
        projectId,
        store.evals.cases(projectId).find((c) => c.title === 'Reg3')?.id as string,
        'active',
      );
      behave();
      expect((await evaluate(proposal.id)).status).toBe(201);
      const state = await settle(proposal.id);
      expect(state.cases.map((item) => item.id)).not.toContain(cited.id);
      expect(state.evidenceCases.map((item) => item.id)).toEqual([cited.id]);
    }, 60_000);

    it('does not gate playbook proposals, refuses a stale target and Ask, and starts nothing', async () => {
      await suite(4, 4);
      const playbook = propose('Team rule', 'Better rule', {
        kind: 'playbook',
        targetId: store.orchestration.playbookOwner(projectId),
      });
      const refused = await evaluate(playbook.id);
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toContain('not gated');
      const proposal = propose('Always write tests.', FIX);
      library.update(CODEX, {
        prompt: 'Something else entirely.',
        sha256: library.get(CODEX).sha256,
      });
      const stale = await evaluate(proposal.id);
      expect(stale.status).toBe(409);
      expect(((await stale.json()) as { error: string }).error).toContain('out of date');
      library.update(CODEX, { prompt: BASE_PROMPT, sha256: library.get(CODEX).sha256 });
      settings({ permission: 'ask' });
      expect((await evaluate(proposal.id)).status).toBe(409);
      expect(store.evals.runs(projectId)).toHaveLength(0);
      expect(await gate(proposal.id)).toBeNull();
    });

    const planOf = async (proposalId: string) =>
      (await (
        await request(
          `/api/v1/projects/${projectId}/review-proposals/${proposalId}/evaluate/estimate`,
          { k: 2 },
        )
      ).json()) as { baselineReused: boolean; unscoredCases?: { id: string }[]; error?: string };

    it('reuses a baseline only for the same model, reviewer and case text, not after a title edit', async () => {
      await suite(4, 4);
      behave();
      const first = propose('Always write tests.', FIX);
      expect((await evaluate(first.id)).status).toBe(201);
      await settle(first.id);
      const next = propose('Be careful.', BREAK);
      expect((await planOf(next.id)).baselineReused).toBe(true);
      // A title or note edit changes nothing a trial reads.
      const caseId = store.evals.cases(projectId)[0]?.id as string;
      store.evals.updateCase(projectId, caseId, { title: 'Renamed', notes: 'a note' });
      expect((await planOf(next.id)).baselineReused).toBe(true);
      // The model changed, then changed back.
      const codex = library.get(CODEX);
      library.update(CODEX, { model: 'another-model', prompt: codex.prompt, sha256: codex.sha256 });
      expect((await planOf(next.id)).baselineReused).toBe(false);
      library.update(CODEX, {
        model: codex.model,
        prompt: codex.prompt,
        sha256: library.get(CODEX).sha256,
      });
      expect((await planOf(next.id)).baselineReused).toBe(true);
      // The reviewer changed.
      const reviewer = library.get(reviewerId);
      library.update(reviewerId, { prompt: 'Be strict.', sha256: reviewer.sha256 });
      expect((await planOf(next.id)).baselineReused).toBe(false);
      // A frozen field of a case changed.
      store.evals.updateCase(projectId, caseId, { prompt: 'Something else' });
      expect((await planOf(next.id)).baselineReused).toBe(false);
    }, 60_000);

    it('does not reuse a baseline that itself had too many errors', async () => {
      await suite(4, 4);
      behave();
      const first = propose('Always write tests.', FIX);
      await evaluate(first.id);
      const done_ = await settle(first.id);
      const next = propose('Be careful.', BREAK);
      expect((await planOf(next.id)).baselineReused).toBe(true);
      const summary = done_.baseline.summary as unknown as EvalSummary;
      store.sqlite.prepare('UPDATE eval_runs SET summary=? WHERE id=?').run(
        JSON.stringify({
          ...summary,
          trials: { ...summary.trials, errored: summary.trials.planned },
        }),
        done_.baseline.id,
      );
      expect((await planOf(next.id)).baselineReused).toBe(false);
    }, 60_000);

    it('neither runs nor counts cases without a check command', async () => {
      await suite(4, 3);
      const free = await makeCase('Free', 'capability');
      store.evals.updateCase(projectId, free.id, { checkCommand: null });
      const proposal = propose('Always write tests.', FIX);
      const response = await evaluate(proposal.id);
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: string }).error).toContain('Suite too small');
      const eighth = await makeCase('Eighth', 'regression');
      const plan = await planOf(proposal.id);
      expect(plan.unscoredCases?.map((item) => item.id)).toEqual([free.id]);
      expect(eighth.id).not.toBe(free.id);
    });

    it('stops its runs when the proposal is decided and never writes a verdict on it', async () => {
      await suite(4, 4);
      let started = false;
      behavior = async (turn) => {
        started = true;
        await new Promise<void>((resolve) =>
          turn.signal.addEventListener('abort', () => resolve()),
        );
        return { status: 'interrupted', error: null };
      };
      const proposal = propose('Always write tests.', FIX);
      expect((await evaluate(proposal.id)).status).toBe(201);
      await until(() => started, 'the gate to start');
      const live = store.orchestration.reviewProposal(projectId, proposal.id);
      expect(
        (await request(`/api/v1/projects/${projectId}/review-proposals/${proposal.id}/reject`, {}))
          .status,
      ).toBe(200);
      await orchestrator.evals.settled(live.gateCandidateRunId as string);
      for (const id of [live.gateBaselineRunId, live.gateCandidateRunId])
        expect(store.evals.run(id as string).status).toBe('stopped');
      expect(store.orchestration.reviewProposal(projectId, proposal.id)).toMatchObject({
        status: 'rejected',
        gateVerdict: null,
      });
    }, 20_000);

    it("gives a trial worker the team's note for it, the same in both arms", async () => {
      await suite(4, 4);
      behave();
      settings({
        workers: [
          { configId: CODEX, note: 'TEAM-NOTE-XYZ' },
          { configId: CLAUDE, note: '' },
          { configId: reviewerId, note: '' },
        ],
      });
      const proposal = propose('Always write tests.', FIX);
      await evaluate(proposal.id);
      await settle(proposal.id);
      const workers = turns.filter(
        (turn) => /Eval: /.test(turn.text) && !turn.text.includes('Review:'),
      );
      expect(workers.length).toBeGreaterThan(0);
      expect(workers.every((turn) => (turn.instructions ?? '').includes('TEAM-NOTE-XYZ'))).toBe(
        true,
      );
    }, 60_000);

    it("uses the person's edit of the replacement as the candidate text", async () => {
      await suite(4, 4);
      behave();
      const proposal = propose('Always write tests.', 'Something unhelpful.');
      expect((await evaluate(proposal.id, { newText: FIX })).status).toBe(201);
      const state = await settle(proposal.id);
      expect(state.candidate.subject?.newText).toBe(`Be careful.\n${FIX}`);
      expect(state.verdict).toBe('better');
    }, 60_000);
  });
});
