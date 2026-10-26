// Opt-in live smoke: a Claude Code coordinator delegates one small task to a Codex worker in a
// throwaway repository, through the real engine host and orchestrator. Spends a few model turns
// from your existing Claude and ChatGPT plans. Never run in CI.
//   node --import tsx tests/spikes/orchestration-smoke.mjs --run
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../packages/db/src/index.ts';
import { createAgentHost } from '../../packages/engine/src/agent.ts';
import { createAgentLibrary } from '../../packages/engine/src/agents.ts';
import { createOrchestrator } from '../../packages/engine/src/orchestrator.ts';
import { createWorktrees } from '../../packages/engine/src/worktrees.ts';

if (process.argv[2] !== '--run') {
  process.stderr.write('Usage: node --import tsx tests/spikes/orchestration-smoke.mjs --run\n');
  process.exit(2);
}
const directory = await mkdtemp(join(tmpdir(), 'aiws-orch-smoke-'));
const repo = join(directory, 'repo');
const git = (...args) =>
  execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'smoke',
      GIT_AUTHOR_EMAIL: 'smoke@localhost',
      GIT_COMMITTER_NAME: 'smoke',
      GIT_COMMITTER_EMAIL: 'smoke@localhost',
    },
  }).trim();
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
await writeFile(join(repo, 'README.md'), '# Smoke\n');
git('add', '.');
git('commit', '-qm', 'init');
const store = new Store(join(directory, 'state.sqlite'));
const host = createAgentHost({ store, scratchRoot: join(directory, 'scratch') });
const worktrees = createWorktrees(join(directory, 'worktrees'));
const orchestrator = createOrchestrator({ store, host, worktrees });
const library = createAgentLibrary({ store, directory: join(directory, 'agents'), watch: false });
library.init();
const observed = { approvalsDeclined: 0 };
const started = Date.now();
try {
  const coordinator = library.create({
    name: 'Claude haiku',
    description: 'Plans and delegates',
    runtime: 'claude',
    model: 'haiku',
    effort: 'low',
  });
  const worker = library.create({
    name: 'Codex low',
    description: 'Makes small, well-specified changes',
    runtime: 'codex',
    effort: 'low',
  });
  const project = await store.createProject({ name: 'Smoke', path: repo });
  store.orchestration.saveProjectSettings(project.id, {
    coordinator: { configId: coordinator.id, note: '' },
    workers: [{ configId: worker.id, note: '' }],
    defaultWorkerConfigId: worker.id,
    permission: 'auto',
    maxActiveWorkers: 1,
    maxTasks: 2,
    maxTurnsPerTask: 3,
  });
  const { session } = await orchestrator.startCoordinated(project.id, {
    text: 'Delegate exactly one task to a worker: create a file named HELLO.md at the repository root containing the single line "hello from the worker". When the task finishes, check its result and reply with the branch name. Do not delegate anything else.',
  });
  const deadline = Date.now() + 10 * 60_000;
  const idle = () => store.agent.session(session.id).status === 'idle' && !host.running(session.id);
  for (;;) {
    // This script plays the person: it declines anything that asks, so only `auto` edits land.
    for (const item of orchestrator.needs({ sessionId: session.id }))
      if (item.kind === 'approval') {
        host.decide(item.sessionId, item.item.id, { decision: 'deny' });
        observed.approvalsDeclined++;
      }
    const tasks = store.orchestration.tasks(session.id);
    if (
      tasks.length &&
      tasks.every((task) => ['completed', 'failed', 'cancelled'].includes(task.status)) &&
      idle()
    )
      break;
    if (Date.now() > deadline) throw new Error('deadline');
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  // Let the woken coordinator finish its final turn.
  while (!idle() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 1000));
  const [task] = store.orchestration.tasks(session.id);
  const workerSession = store.agent.session(task.workerSessionId);
  const coordinatorItems = store.agent.items(session.id);
  const finalReply =
    coordinatorItems.filter((item) => item.kind === 'assistant').at(-1)?.text ?? '';
  Object.assign(observed, {
    seconds: Math.round((Date.now() - started) / 1000),
    task: {
      status: task.status,
      outcome: task.outcome,
      turns: task.turns,
      files: task.files,
      summary: task.summary,
    },
    worker: {
      runtime: workerSession.runtime,
      role: workerSession.role,
      branch: workerSession.worktree?.branch,
    },
    coordinatorTurns: coordinatorItems.filter((item) => item.kind === 'user').length,
    coordinatorWoken: coordinatorItems.some(
      (item) => item.kind === 'user' && item.data.origin === 'engine',
    ),
    coordinatorTools: coordinatorItems
      .filter((item) => item.kind === 'tool')
      .map((item) => item.data.tool ?? item.text),
    finalReplyMentionsBranch: finalReply.includes(workerSession.worktree?.branch ?? '\0'),
    worktreeFile: await readFile(join(workerSession.worktree.path, 'HELLO.md'), 'utf8').catch(
      () => null,
    ),
    checkoutUntouched:
      !(await stat(join(repo, 'HELLO.md')).catch(() => null)) &&
      git('status', '--porcelain') === '',
  });
  process.stdout.write(`${JSON.stringify(observed, null, 2)}\n`);
  assert.equal(task.status, 'completed');
  assert.equal(workerSession.runtime, 'codex');
  assert.match(observed.worktreeFile ?? '', /hello from the worker/);
  assert.ok(observed.checkoutUntouched);
  // The coordinator learns the result from a wake turn or from task_wait inside its turn.
  assert.ok(observed.finalReplyMentionsBranch);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ...observed, error: error.message }, null, 2)}\n`);
  process.exitCode = 1;
} finally {
  await host.close();
  store.close();
  await rm(directory, { recursive: true, force: true });
}
