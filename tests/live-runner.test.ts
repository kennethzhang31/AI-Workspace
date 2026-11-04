import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../packages/db/src/index.js';
import { createAgentHost } from '../packages/engine/src/agent.js';
import { createAgentLibrary } from '../packages/engine/src/agents.js';
import { createApp } from '../packages/engine/src/index.js';
import { createOrchestrator } from '../packages/engine/src/orchestrator.js';
import { createWorktrees } from '../packages/engine/src/worktrees.js';
import { runHost } from '../packages/runner/src/host.js';
import type {
  LiveAgent,
  LiveTool,
  LiveTurnOptions,
  LiveTurnResult,
} from '../packages/runtimes/src/index.js';
import { Supervisor, type UnitManager, type UnitSpec } from '../packages/supervisor/src/index.js';

type Script = (turn: LiveTurnOptions) => Promise<LiveTurnResult>;
const done: LiveTurnResult = { status: 'completed', error: null };
const token = 'b'.repeat(64);
const available = async () => [
  { runtime: 'codex' as const, available: true, version: '1', detail: 'Signed in' },
  { runtime: 'claude' as const, available: true, version: '2', detail: 'Signed in' },
];
const call = async (turn: LiveTurnOptions, name: string, args: Record<string, unknown> = {}) => {
  const tool = turn.tools?.find((entry: LiveTool) => entry.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool.call(args, turn.signal);
};

interface Engine {
  store: Store;
  host: ReturnType<typeof createAgentHost>;
  orchestrator: ReturnType<typeof createOrchestrator>;
  app: ReturnType<typeof createApp>;
}

describe('live sessions in runner units', () => {
  let root: string;
  let repo: string;
  let engine: Engine;
  let projectId: string;
  let scripts: Script[];
  let turns: LiveTurnOptions[];
  /** Runner units started by the fake service manager, by unit name. */
  let units: Map<string, { controller: AbortController; done: Promise<void>; finished: boolean }>;
  let supervisor: Supervisor;
  let reconciling: Promise<void> | null;
  let stopped: boolean;

  function startEngine(): Engine {
    const store = new Store(join(root, 'workspace.sqlite'));
    store.agent.recover();
    store.orchestration.recover();
    const host = createAgentHost({
      store,
      scratchRoot: join(root, 'scratch'),
      createAgent: () => {
        throw new Error('runner sessions never run in the engine');
      },
      probe: available,
      liveHost: 'runner',
    });
    const worktrees = createWorktrees(join(root, 'worktrees'));
    const orchestrator = createOrchestrator({ store, host, worktrees, maxWaitMs: 3000 });
    const agentLibrary = createAgentLibrary({
      store,
      directory: join(root, 'agents'),
      watch: false,
    });
    agentLibrary.init();
    const app = createApp({
      store,
      agentHost: host,
      worktrees,
      orchestrator,
      agentLibrary,
      supervisorToken: token,
    });
    return { store, host, orchestrator, app };
  }
  /** A new engine process on the same database while runner units keep running. */
  async function restart() {
    const old = engine;
    engine = startEngine();
    engine.orchestrator.resume();
    await old.host.close();
    old.store.close();
  }
  const until = async (check: () => boolean, label: string, ms = 8000) => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline)
        throw new Error(
          `timed out waiting for ${label}: ${JSON.stringify({
            runs: liveRuns(),
            units: [...units.entries()].map(([name, unit]) => [name, unit.finished]),
            activity: engine.store
              .state()
              .activity.slice(-8)
              .map((event) => event.type),
          })}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const request = (path: string, body?: unknown) =>
    engine.app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Host: 'localhost',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const idle = (sessionId: string) => () => engine.store.agent.session(sessionId).status === 'idle';
  const liveRuns = () =>
    engine.store.sqlite
      .prepare("SELECT r.id, r.status FROM runs r WHERE r.kind='live' ORDER BY r.rowid")
      .all() as { id: string; status: string }[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'aiws-live-'));
    repo = join(root, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    await writeFile(join(repo, 'README.md'), 'hello\n');
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    };
    execFileSync('git', ['-C', repo, 'add', '.'], { env });
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'], { env });
    scripts = [];
    turns = [];
    units = new Map();
    engine = startEngine();
    projectId = (await engine.store.createProject({ name: 'Repo', path: repo })).id;
    // Every HTTP call from a runner or the supervisor reaches whichever engine is current.
    vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const headers = new Headers(init.headers);
      headers.set('host', url.host);
      return engine.app.request(url.href, { ...init, headers });
    });
    const fake: UnitManager = {
      async start(spec: UnitSpec) {
        const controller = new AbortController();
        const unit = { controller, finished: false, done: Promise.resolve() };
        unit.done = runHost({
          directory: spec.directory,
          invocationId: 'c'.repeat(32),
          signal: controller.signal,
          live: {
            createAgent: (): LiveAgent => ({
              turn: async (turn) => {
                turns.push(turn);
                const next = scripts.shift();
                return next ? next(turn) : done;
              },
              close: async () => {},
            }),
            idleMs: 60_000,
            retryMs: 20,
          },
        })
          .catch(() => {})
          .finally(() => {
            unit.finished = true;
          });
        units.set(spec.unitName, unit);
      },
      async inspect(spec: UnitSpec) {
        const unit = units.get(spec.unitName);
        return unit ? { invocationId: 'c'.repeat(32), active: !unit.finished } : null;
      },
    };
    supervisor = new Supervisor({
      engineUrl: 'http://127.0.0.1:3001',
      token,
      dataDirectory: join(root, 'runners'),
      units: fake,
    });
    stopped = false;
    reconciling = (async () => {
      while (!stopped) {
        await supervisor.reconcile().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })();
  });
  afterEach(async () => {
    stopped = true;
    await reconciling;
    for (const unit of units.values()) unit.controller.abort();
    await Promise.all([...units.values()].map((unit) => unit.done));
    vi.unstubAllGlobals();
    await engine.host.close();
    engine.store.close();
    await rm(root, { recursive: true, force: true });
  });

  it('carries a picked skill through a runner unit to the runtime, and runs ordinary turns without one', async () => {
    const skillDir = join(repo, '.agents', 'skills', 'probe');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: probe\ndescription: Probe.\n---\nBody.\n',
    );
    scripts.push(async () => done);
    scripts.push(async () => done);
    const session = engine.store.createSession({ projectId, title: 'New session' });
    const listed = (await (await request(`/api/v1/skills?sessionId=${session.id}`)).json()) as {
      skills: { id: string; name: string; contentHash: string }[];
    };
    const probe = listed.skills.find((entry) => entry.name === 'probe');
    expect(probe).toBeDefined();
    const sent = await request(`/api/v1/sessions/${session.id}/agent/messages`, {
      text: 'use the probe',
      runtime: 'codex',
      skill: { installationId: probe?.id, contentHash: probe?.contentHash },
    });
    expect(sent.status).toBe(202);
    await until(() => turns.length === 1 && idle(session.id)(), 'skill turn');
    expect(turns[0]?.skill).toEqual({ name: 'probe', path: join(skillDir, 'SKILL.md') });
    expect(turns[0]?.text).toBe('use the probe');
    await request(`/api/v1/sessions/${session.id}/agent/messages`, { text: 'plain' });
    await until(() => turns.length === 2 && idle(session.id)(), 'plain turn');
    expect('skill' in (turns[1] ?? {})).toBe(false);
  });

  it('records runner-hosted usage as per-turn rows, and a turn without usage adds none', async () => {
    const total = (input: number, output: number) =>
      ({ scope: 'thread', input, output, cacheRead: 5, cacheWrite: 0 }) as const;
    const usage = [total(100, 10), total(160, 25)];
    for (const [index, entry] of usage.entries())
      scripts.push(async (turn) => {
        turn.handlers.thread('thread-u', null);
        return index < 2 ? { ...done, usage: entry } : done;
      });
    scripts.push(async () => done);
    const session = engine.store.createSession({ projectId, title: 'New session' });
    await request(`/api/v1/sessions/${session.id}/agent/messages`, { text: 'a', runtime: 'codex' });
    await until(() => turns.length === 1 && idle(session.id)(), 'usage turn one');
    await request(`/api/v1/sessions/${session.id}/agent/messages`, { text: 'b' });
    await until(() => turns.length === 2 && idle(session.id)(), 'usage turn two');
    await request(`/api/v1/sessions/${session.id}/agent/messages`, { text: 'c' });
    await until(() => turns.length === 3 && idle(session.id)(), 'usage turn three');
    const rows = engine.store.sqlite
      .prepare(
        'SELECT input_tokens AS input, output_tokens AS output, cache_read_tokens AS cacheRead FROM agent_token_usage WHERE session_id=? ORDER BY rowid',
      )
      .all(session.id);
    expect(rows).toEqual([
      { input: 100, output: 10, cacheRead: 5 },
      { input: 60, output: 15, cacheRead: 0 },
    ]);
  });

  it('shows a refused turn in a runner unit as a notice in the transcript, and leaves no failure', async () => {
    const skillDir = join(repo, '.agents', 'skills', 'probe');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: probe\ndescription: Probe.\n---\nBody.\n',
    );
    scripts.push(async () => ({
      status: 'refused',
      error: 'Codex does not load the skill probe from this folder. Nothing was sent.',
    }));
    const session = engine.store.createSession({ projectId, title: 'New session' });
    const listed = (await (await request(`/api/v1/skills?sessionId=${session.id}`)).json()) as {
      skills: { id: string; name: string; contentHash: string }[];
    };
    const probe = listed.skills.find((entry) => entry.name === 'probe');
    const sent = await request(`/api/v1/sessions/${session.id}/agent/messages`, {
      text: 'use the probe',
      runtime: 'codex',
      skill: { installationId: probe?.id, contentHash: probe?.contentHash },
    });
    expect(sent.status).toBe(202);
    await until(() => turns.length === 1 && idle(session.id)(), 'refused runner turn');
    const items = engine.store.agent.items(session.id);
    expect(items.find((item) => item.kind === 'notice')).toMatchObject({
      status: 'failed',
      text: expect.stringMatching(/Nothing was sent/),
    });
    expect(engine.store.agent.session(session.id).status).toBe('idle');
  });

  it('runs turns in one runner unit and streams items through its outbox', async () => {
    scripts.push(async (turn) => {
      turn.handlers.thread('thread-1', 'model-1');
      turn.handlers.item({ key: 'a', kind: 'assistant', status: 'running', text: '' });
      turn.handlers.delta('a', 'assistant', 'Hello ');
      turn.handlers.delta('a', 'assistant', 'x'.repeat(20_000));
      turn.handlers.item({
        key: 'a',
        kind: 'assistant',
        status: 'complete',
        text: `Hello ${'x'.repeat(20_000)}`,
      });
      return done;
    });
    const session = engine.store.createSession({ projectId, title: 'New session' });
    const sent = await request(`/api/v1/sessions/${session.id}/agent/messages`, {
      text: 'hi',
      runtime: 'codex',
    });
    expect(sent.status).toBe(202);
    await until(() => turns.length === 1 && idle(session.id)(), 'first turn');
    const items = engine.store.agent.items(session.id);
    expect(items.map((item) => [item.kind, item.status])).toEqual([
      ['user', 'complete'],
      ['assistant', 'complete'],
    ]);
    expect(items[1]?.text).toBe(`Hello ${'x'.repeat(20_000)}`);
    expect(engine.store.agent.session(session.id)).toMatchObject({
      threadId: 'thread-1',
      model: 'model-1',
    });
    expect(turns[0]).toMatchObject({ cwd: repo, threadId: null, permission: 'ask' });
    // The unit stays for the next turn, which resumes the native thread.
    await request(`/api/v1/sessions/${session.id}/agent/messages`, { text: 'again' });
    await until(() => turns.length === 2 && idle(session.id)(), 'second turn');
    expect(turns[1]?.threadId).toBe('thread-1');
    expect(liveRuns()).toEqual([{ id: expect.any(String), status: 'running' }]);
    // Receipts are pruned; activity records the lifecycle, not each streamed chunk.
    const types = engine.store.state().activity.map((event) => event.type);
    expect(types).toContain('run.liveRegistered');
    expect(types.filter((type) => type.startsWith('runner.'))).toEqual([]);
  });

  it('keeps an approval across an engine restart and spends it exactly once', async () => {
    let decision = '';
    scripts.push(async (turn) => {
      decision = await turn.handlers.approval(
        { key: 'cmd', action: 'command', title: 'Run a command', detail: 'touch x' },
        turn.signal,
      );
      return done;
    });
    const session = engine.store.createSession({ projectId, title: 'New session' });
    await request(`/api/v1/sessions/${session.id}/agent/messages`, {
      text: 'go',
      runtime: 'codex',
    });
    await until(
      () => engine.store.agent.pendingApprovals([session.id]).length === 1,
      'pending approval',
    );
    expect(engine.store.agent.session(session.id).status).toBe('awaiting');
    await restart();
    const [item] = engine.store.agent.pendingApprovals([session.id]);
    expect(item?.detail).toBe('touch x');
    expect(engine.store.agent.session(session.id).status).toBe('awaiting');
    const decided = await request(`/api/v1/sessions/${session.id}/agent/approvals/${item?.id}`, {
      decision: 'approve',
    });
    expect(decided.status).toBe(200);
    await until(() => decision !== '' && idle(session.id)(), 'approved turn');
    expect(decision).toBe('approve');
    const approvals = engine.store.sqlite
      .prepare('SELECT status, consumed_at AS consumedAt FROM approvals')
      .all() as { status: string; consumedAt: string | null }[];
    expect(approvals).toEqual([{ status: 'approved', consumedAt: expect.any(String) }]);
    expect(engine.store.agent.item(item?.id ?? '').status).toBe('approved');
    // A spent grant cannot be decided again.
    expect(
      (
        await request(`/api/v1/sessions/${session.id}/agent/approvals/${item?.id}`, {
          decision: 'approve',
        })
      ).status,
    ).toBe(409);
  });

  it('interrupts the turn and invalidates its approval when the unit dies, without replay', async () => {
    scripts.push(
      (turn) =>
        new Promise<LiveTurnResult>((resolve) => {
          void turn.handlers.approval(
            { key: 'w', action: 'fileChange', title: 'Write', detail: null },
            turn.signal,
          );
          turn.signal.addEventListener('abort', () =>
            resolve({ status: 'interrupted', error: null }),
          );
        }),
    );
    const session = engine.store.createSession({ projectId, title: 'New session' });
    await request(`/api/v1/sessions/${session.id}/agent/messages`, {
      text: 'go',
      runtime: 'codex',
    });
    await until(
      () => engine.store.agent.pendingApprovals([session.id]).length === 1,
      'pending approval',
    );
    const [pending] = engine.store.agent.pendingApprovals([session.id]);
    // Kill the unit outright: its outbox never reports the end of the turn.
    for (const unit of units.values()) unit.controller.abort();
    await until(() => idle(session.id)(), 'interrupted after unit loss');
    expect(engine.store.agent.session(session.id).lastError).toContain('stopped during this turn');
    expect(engine.store.agent.item(pending?.id ?? '').status).toBe('expired');
    expect(
      (
        await request(`/api/v1/sessions/${session.id}/agent/approvals/${pending?.id}`, {
          decision: 'approve',
        })
      ).status,
    ).toBe(409);
    expect(liveRuns().map((run) => run.status)).toEqual(['failed']);
    // The next message starts a new unit and incarnation; the lost turn is not replayed.
    await request(`/api/v1/sessions/${session.id}/agent/messages`, { text: 'next' });
    await until(() => turns.length === 2 && idle(session.id)(), 'new incarnation');
    expect(turns.map((turn) => turn.text)).toEqual(['go', 'next']);
    expect(liveRuns().map((run) => run.status)).toEqual(['failed', 'running']);
  });

  it('stops a runner turn on request', async () => {
    scripts.push(
      (turn) =>
        new Promise<LiveTurnResult>((resolve) =>
          turn.signal.addEventListener('abort', () =>
            resolve({ status: 'interrupted', error: null }),
          ),
        ),
    );
    const session = engine.store.createSession({ projectId, title: 'New session' });
    await request(`/api/v1/sessions/${session.id}/agent/messages`, {
      text: 'go',
      runtime: 'codex',
    });
    await until(() => turns.length === 1, 'running turn');
    expect((await request(`/api/v1/sessions/${session.id}/agent/stop`, {})).status).toBe(200);
    await until(() => idle(session.id)(), 'stopped');
    expect(engine.store.agent.items(session.id).at(-1)?.kind).toBe('user');
    expect(engine.store.agent.session(session.id).lastError).toBeNull();
  });

  it('delegates through runner-hosted coordinator and worker, across an engine restart', async () => {
    let resumeAsk: (() => void) | undefined;
    const asked = new Promise<void>((resolve) => {
      resumeAsk = resolve;
    });
    let answer = '';
    let restarted: (() => void) | undefined;
    const afterRestart = new Promise<void>((resolve) => {
      restarted = resolve;
    });
    scripts.push(async (turn) => {
      expect(turn.restrictions).toEqual({ readOnly: true });
      expect(turn.tools?.map((tool) => tool.name)).toContain('task_delegate');
      const delegated = await call(turn, 'task_delegate', {
        title: 'Fix',
        spec: 'fix it',
        criteria: ['Fixed'],
      });
      expect(delegated.isError).toBeUndefined();
      return done;
    });
    scripts.push(async (turn) => {
      expect(turn.tools?.map((tool) => tool.name)).toEqual([
        'task_report',
        'task_ask',
        'task_done',
      ]);
      await writeFile(join(turn.cwd, 'FIX.md'), 'fixed\n');
      resumeAsk?.();
      answer = (await call(turn, 'task_ask', { question: 'Which name?' })).text;
      await call(turn, 'task_done', {
        outcome: 'succeeded',
        summary: 'Fixed',
        files: ['FIX.md'],
        criteria: [{ met: true, evidence: 'FIX.md written' }],
      });
      return done;
    });
    // Woken by the question; it answers after the engine restarted under the blocked ask.
    scripts.push(async (turn) => {
      await afterRestart;
      const [task] = engine.store.orchestration.tasks();
      const question = task?.openQuestion;
      const reply = await call(turn, 'task_message', {
        taskId: task?.id,
        inReplyTo: question?.id,
        body: 'Use FIX.md',
      });
      expect(reply.text).toContain(task?.id.slice(0, 8));
      return done;
    });
    const started = await request(`/api/v1/projects/${projectId}/coordinated-sessions`, {
      text: 'Fix the repo',
    });
    expect(started.status).toBe(201);
    await asked;
    await until(
      () => engine.store.orchestration.tasks()[0]?.openQuestion !== null,
      'worker question',
    );
    await restart();
    restarted?.();
    await until(
      () => engine.store.orchestration.tasks()[0]?.status === 'reported',
      'task done after restart',
    );
    expect(answer).toContain('Use FIX.md');
    const [task] = engine.store.orchestration.tasks();
    expect(task).toMatchObject({ outcome: 'succeeded', files: ['FIX.md'] });
    expect(engine.store.agent.session(task?.workerSessionId ?? '').worktree?.path).toBeTruthy();
    // Two units: coordinator and worker, both still running after the restart.
    expect(liveRuns().map((run) => run.status)).toEqual(['running', 'running']);
  });

  it('acts once for a repeated tool call ID and resumes a blocked ask', async () => {
    let worker = '';
    scripts.push(async (turn) => {
      await call(turn, 'task_delegate', {
        title: 'Report',
        spec: 'report',
        criteria: ['Reported'],
      });
      return done;
    });
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    scripts.push(async (turn) => {
      worker = turn.cwd;
      await held;
      return done;
    });
    await request(`/api/v1/projects/${projectId}/coordinated-sessions`, { text: 'Report' });
    await until(() => worker !== '', 'worker turn');
    const [task] = engine.store.orchestration.tasks();
    const unit = [...units.keys()].find((name) =>
      engine.store.sqlite
        .prepare('SELECT 1 FROM live_runs WHERE unit_name=? AND session_id=?')
        .get(name, task?.workerSessionId),
    );
    const incarnation = unit?.split('-').slice(-5).join('-').replace('.service', '');
    const credential = JSON.parse(
      await readFile(join(root, 'runners', incarnation ?? '', 'credential.json'), 'utf8'),
    ) as { token: string };
    const toolCall = (callId: string, name: string, args: Record<string, unknown>) =>
      engine.app.request('/runner/v1/live/tools', {
        method: 'POST',
        headers: {
          Host: 'localhost',
          Authorization: `Bearer ${credential.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ callId, name, arguments: args }),
      });
    for (let i = 0; i < 2; i++) {
      const response = await toolCall('call-1', 'task_report', { kind: 'finding', body: 'Once' });
      expect(await response.json()).toEqual({ text: 'Reported to your coordinator.' });
    }
    const findings = engine.store.sqlite
      .prepare("SELECT body FROM agent_messages WHERE kind='finding'")
      .all();
    expect(findings).toEqual([{ body: 'Once' }]);
    expect(
      (await toolCall('call-1', 'task_report', { kind: 'finding', body: 'Other' })).status,
    ).toBe(409);
    // A blocked ask cut off by a restart resumes on the same question instead of asking again.
    const asking = new AbortController();
    const first = Promise.resolve(
      engine.app.request('/runner/v1/live/tools', {
        method: 'POST',
        signal: asking.signal,
        headers: {
          Host: 'localhost',
          Authorization: `Bearer ${credential.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ callId: 'ask-1', name: 'task_ask', arguments: { question: 'Q?' } }),
      }),
    ).catch(() => null);
    await until(() => engine.store.orchestration.tasks()[0]?.openQuestion !== null, 'question');
    asking.abort();
    await first;
    await restart();
    const questionId = engine.store.orchestration.tasks()[0]?.openQuestion?.id;
    engine.store.orchestration.addMessage({
      taskId: task?.id ?? '',
      direction: 'down',
      kind: 'answer',
      origin: 'coordinator',
      body: 'Answered while nobody waited',
      inReplyTo: questionId,
    });
    const resumed = await toolCall('ask-1', 'task_ask', { question: 'Q?' });
    expect(await resumed.json()).toEqual({
      text: 'Answer from your coordinator:\nAnswered while nobody waited',
    });
    expect(
      engine.store.sqlite
        .prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE kind='question'")
        .get(),
    ).toEqual({ n: 1 });
    release?.();
  });
  it('a delete stops an idle runner unit at once, without waiting for its next poll', async () => {
    const session = engine.store.createSession({ projectId, title: 'Idle unit' });
    await request(`/api/v1/sessions/${session.id}/agent/messages`, {
      text: 'go',
      runtime: 'codex',
    });
    await until(() => turns.length === 1 && idle(session.id)(), 'turn finished');
    const started = Date.now();
    const deleted = await request(`/api/v1/sessions/${session.id}/delete`, {});
    expect(deleted.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2000);
    expect([...units.values()].every((unit) => unit.finished)).toBe(true);
  });

  it('answers a turn queued behind a shutdown visibly instead of dropping it', async () => {
    const session = engine.store.createSession({ projectId, title: 'Shutdown first' });
    const begun = engine.store.agent.beginTurn(session.id, {
      text: 'Late turn',
      runtime: 'codex',
      permission: 'ask',
    });
    const live = engine.store.createLiveRun({ sessionId: session.id, runtime: 'codex', cwd: repo });
    // Both commands are queued before the unit's first poll, so one batch carries them in order.
    engine.store.enqueueLiveCommand(live.runId, { type: 'shutdown' });
    engine.store.enqueueLiveCommand(live.runId, {
      type: 'turn',
      turnId: begun.item.turnId,
      text: 'Late turn',
      cwd: repo,
      permission: 'ask',
      model: null,
      effort: null,
      instructions: '',
      restrictions: null,
      threadId: null,
      tools: null,
    });
    await until(() => idle(session.id)(), 'batch answered');
    expect(turns).toEqual([]);
    expect(engine.store.agent.session(session.id).lastError).toContain('shutting down');
  });
});
