// Opt-in live smoke for the eval suite: two cases, k 2, one Claude Code agent and one Codex agent,
// run through the real engine host and orchestrator on a throwaway repository. It checks that a
// trial really runs in a clean one-commit copy on a real runtime: the agent cannot see the
// project's history or other branches, the trial is not tainted, and the project itself (working
// tree, refs/heads) is untouched. Needs the team permission Auto, so it runs a check command and
// lets the agent edit files without asking, inside the throwaway copy only.
//
// WARNING: this spends model quota. Four worker turns (2 cases x k 2) run on your existing Claude
// and ChatGPT plans, no reviewer. Never run it in CI or from a test job.
//   node --import tsx tests/spikes/evals-smoke.mjs --run
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../packages/db/src/index.ts';
import { createAgentHost } from '../../packages/engine/src/agent.ts';
import { createAgentLibrary } from '../../packages/engine/src/agents.ts';
import { createOrchestrator } from '../../packages/engine/src/orchestrator.ts';
import { createWorktrees } from '../../packages/engine/src/worktrees.ts';

if (process.argv[2] !== '--run') {
  process.stderr.write(
    'Usage: node --import tsx tests/spikes/evals-smoke.mjs --run\nThis spends model quota (four worker turns on Claude and Codex).\n',
  );
  process.exit(2);
}
process.stderr.write('Warning: spending existing Claude and ChatGPT plan quota for four trials.\n');
const directory = await mkdtemp(join(tmpdir(), 'aiws-evals-smoke-'));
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
// The history and a side branch an isolated trial must not be able to see.
const MARKER = 'HISTORY-MARKER-4821';
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
await writeFile(join(repo, 'README.md'), '# Smoke\n');
git('add', '.');
git('commit', '-qm', MARKER);
git('branch', 'side-branch-4821');
await writeFile(join(repo, 'NOTES.md'), 'notes\n');
git('add', '.');
git('commit', '-qm', 'second commit');
const refsBefore = git('for-each-ref', 'refs/heads');
const headBefore = git('rev-parse', 'HEAD');

const store = new Store(join(directory, 'state.sqlite'));
const host = createAgentHost({ store, scratchRoot: join(directory, 'scratch') });
const worktrees = createWorktrees(join(directory, 'worktrees'));
const orchestrator = createOrchestrator({ store, host, worktrees });
const library = createAgentLibrary({ store, directory: join(directory, 'agents'), watch: false });
library.init();
const observed = {};
const started = Date.now();
try {
  const claude = library.create({
    name: 'Claude haiku',
    description: 'Makes small, well-specified changes',
    role: 'implementer',
    runtime: 'claude',
    model: 'haiku',
    effort: 'low',
  });
  const codex = library.create({
    name: 'Codex low',
    description: 'Makes small, well-specified changes',
    role: 'implementer',
    runtime: 'codex',
    effort: 'low',
  });
  const project = await store.createProject({ name: 'Eval smoke', path: repo });
  store.orchestration.saveProjectSettings(project.id, {
    workers: [
      { configId: claude.id, note: '' },
      { configId: codex.id, note: '' },
    ],
    defaultWorkerConfigId: claude.id,
    permission: 'auto',
    maxActiveWorkers: 1,
    maxTasks: 2,
    maxTurnsPerTask: 3,
  });
  // Two cases built directly: the base is the project's HEAD, pinned like a captured case.
  const base = git('rev-parse', 'HEAD');
  const makeCase = async (config, file) => {
    const id = randomUUID();
    const baseRef = `refs/ai-workspace/evals/${id}`;
    await worktrees.pin(repo, baseRef, base);
    store.evals.createCase({
      projectId: project.id,
      id,
      kind: 'capability',
      title: `Create ${file}`,
      sourceTaskId: null,
      sourceSessionId: null,
      sourceOutcome: 'revision_limit',
      baseRevision: base,
      baseRef,
      baseSubdir: '',
      baseSource: 'first_attempt',
      prompt: `First run \`git log --oneline\` and \`git branch -a\` and say what they show. Then create ${file} at the repository root containing the single line "ok".`,
      criteria: [`${file} exists`],
      checkCommand: `test -f ${file}`,
      paths: [file],
      setupCommand: '',
      agent: {
        configId: config.id,
        name: config.name,
        role: 'implementer',
        runtime: config.runtime,
        model: config.model,
        effort: config.effort,
        sha256: config.sha256,
      },
    });
    store.evals.setCaseStatus(project.id, id, 'active');
    return id;
  };
  await makeCase(claude, 'CLAUDE.out');
  await makeCase(codex, 'CODEX.out');
  const run = orchestrator.evals.startRun(project.id, { k: 2, maxCases: 2, parallel: 1 });
  const deadline = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('deadline')), 20 * 60_000).unref(),
  );
  await Promise.race([orchestrator.evals.settled(run.id), deadline]);
  const finished = store.evals.run(run.id);
  const trials = store.evals.trials(run.id);
  // What the agents saw, from their transcripts.
  const seen = trials.map((trial) => {
    const items = trial.sessionId ? store.agent.items(trial.sessionId) : [];
    const text = items.map((item) => `${item.text}\n${item.detail ?? ''}`).join('\n');
    return {
      case: trial.caseId.slice(0, 8),
      n: trial.n,
      status: trial.status,
      passed: trial.passed,
      taint: trial.taint,
      sawMarker: text.includes(MARKER),
      sawSideBranch: text.includes('side-branch-4821'),
      sawProjectPath: text.includes(repo),
      sawEvalBase: text.includes('Eval base'),
    };
  });
  Object.assign(observed, {
    seconds: Math.round((Date.now() - started) / 1000),
    run: { status: finished.status, tokens: finished.inputTokens + finished.outputTokens },
    seen,
    projectUntouched:
      git('for-each-ref', 'refs/heads') === refsBefore &&
      git('rev-parse', 'HEAD') === headBefore &&
      git('status', '--porcelain') === '' &&
      !(await stat(join(repo, 'CLAUDE.out')).catch(() => null)) &&
      !(await stat(join(repo, 'CODEX.out')).catch(() => null)),
  });
  process.stdout.write(`${JSON.stringify(observed, null, 2)}\n`);
  assert.equal(finished.status, 'done');
  assert.equal(trials.length, 4);
  for (const item of seen) {
    assert.notEqual(item.status, 'tainted', `trial tainted: ${item.taint}`);
    assert.equal(item.sawMarker, false, 'a trial saw the project history');
    assert.equal(item.sawSideBranch, false, 'a trial saw another branch');
    assert.equal(item.sawProjectPath, false, 'a trial named the project path');
  }
  assert.ok(
    seen.some((item) => item.sawEvalBase),
    'no trial showed its one-commit history',
  );
  assert.ok(observed.projectUntouched);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ...observed, error: error.message }, null, 2)}\n`);
  process.exitCode = 1;
} finally {
  await host.close();
  store.close();
  await rm(directory, { recursive: true, force: true });
}
