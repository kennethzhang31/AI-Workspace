// Opt-in qualification of runner-hosted live sessions on the workstation. It talks over HTTP to an
// engine you already run under systemd with AI_WORKSPACE_LIVE_HOST=runner, the way the web app
// does, and uses a throwaway git repository registered as a project with a one-worker team.
// Spends a few model turns from your existing Claude and ChatGPT plans. Never run in CI.
// Most people run it through deploy/qualify-live-runner.sh; directly:
//   node tests/spikes/live-runner-qualify.mjs --run --runtime claude [--phase hosting]
// See --help. Evidence is appended to docs/evidence/live-runner-qualification.md.
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  cgroupProblems,
  envValue,
  formatEvidence,
  identifyUnit,
  idleExitProblem,
  isApprovalRefusal,
  isFixtureApproval,
  parseArgs,
  parseUnits,
  phasesOf,
  runtimesOf,
} from './live-runner-qualify-lib.mjs';

const exec = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HELP = `Usage: node tests/spikes/live-runner-qualify.mjs --run [options]

Qualifies runner-hosted live sessions against a running systemd engine. Each scenario starts a
coordinator and a worker, which is several real turns from your Claude and ChatGPT plans.
Refuses without --run. On a terminal it asks y/N before each phase unless --yes is given.

  --runtime claude|codex|both   runtime of the coordinator and the worker (default claude)
  --phase <a,b,..>             phases to run (comma list): hosting, restart-approval, kill-unit,
                                idempotence, stop, idle-exit (default: all but idle-exit)
  --evidence <file>             Markdown file to append to (default docs/evidence/live-runner-qualification.md)
  --max-scenarios <n>           most scenarios (each several real turns) per runtime (default 5)
                                (--max-turns is a deprecated alias)
  --yes                         do not ask before each phase
  --allow-restart               restart ai-workspace-engine itself (else it asks you to)
  --allow-kill                  kill the worker's runner unit itself (else it asks you to)
  --with-tests                  run tests/live-runner.test.ts for the idempotence phase
  --idle-exit                   also run idle-exit: waits for the 15 minute idle exit
  --engine-url <url>            default http://127.0.0.1:3001
`;

const { options, errors, warnings } = parseArgs(process.argv.slice(2));
if (process.argv.includes('--help')) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (errors.length || !options.run) {
  for (const message of [...errors, ...warnings]) process.stderr.write(`${message}\n`);
  process.stderr.write(
    `${options.run ? '' : 'Refusing to run: pass --run to confirm you accept the quota use.\n'}${HELP}`,
  );
  process.exit(2);
}
for (const message of warnings) process.stderr.write(`${message}\n`);
process.stdout.write(
  'WARNING: each scenario spends several real turns from your Claude / ChatGPT subscriptions (capped by --max-scenarios).\n',
);

// ---------------------------------------------------------------------------------------------
const base = options.engineUrl.replace(/\/$/, '');
const sh = async (file, args, timeout = 20_000, cwd = undefined) => {
  const { stdout } = await exec(file, args, { timeout, maxBuffer: 1 << 20, cwd });
  return stdout;
};
const systemctl = (...args) => sh('systemctl', ['--user', ...args]);
const log = (message) =>
  process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${message}\n`);

async function api(path, body) {
  const response = await fetch(`${base}/api/v1/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  if (!response.ok) {
    const error = new Error(`${path}: HTTP ${response.status} ${text.slice(0, 200)}`);
    error.status = response.status;
    throw error;
  }
  return data;
}
const health = async () => {
  try {
    return (await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
};
const runnerUnits = async () =>
  parseUnits(
    await systemctl('list-units', '--all', '--plain', '--no-legend', 'ai-workspace-runner-*'),
  );
const activeUnits = async () => (await runnerUnits()).filter((u) => u.active === 'active');

async function waitFor(label, check, { timeout = 8 * 60_000, every = 2000 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await delay(every);
  }
}

let scenarios = 0;
const spend = (label) => {
  if (++scenarios > options.maxScenarios)
    throw new Error(`Scenario budget of ${options.maxScenarios} exceeded before: ${label}`);
};

const rl = createInterface({ input: process.stdin, output: process.stdout });
// Raw-mode readline swallows Ctrl-C; hand it to the same cleanup as a signal.
rl.on('SIGINT', () => process.emit('SIGINT'));
const askYes = async (question) => /^y/i.test(await rl.question(`\n  ${question} [y/N] `));
async function operator(instruction) {
  if (!process.stdin.isTTY) throw new Error(`Operator step needed (no terminal): ${instruction}`);
  await rl.question(`\n  OPERATOR: ${instruction}\n  Press Enter when done. `);
}

// ---------------------------------------------------------------------------------------------
// Fixture: a throwaway repository and a project with one coordinator and one implementer.
const tag = randomBytes(3).toString('hex');
const fixture = { directory: null, repo: null, project: null, workers: {} };
async function setupFixture(runtime) {
  if (!fixture.project) {
    fixture.directory = await mkdtemp(join(tmpdir(), 'aiws-qualify-'));
    fixture.repo = join(fixture.directory, 'repo');
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'qualify',
      GIT_AUTHOR_EMAIL: 'qualify@localhost',
      GIT_COMMITTER_NAME: 'qualify',
      GIT_COMMITTER_EMAIL: 'qualify@localhost',
    };
    execFileSync('git', ['init', '-q', '-b', 'main', fixture.repo]);
    await writeFile(join(fixture.repo, 'NOTES.md'), '# Notes\n');
    execFileSync('git', ['-C', fixture.repo, 'add', '.'], { env });
    execFileSync('git', ['-C', fixture.repo, 'commit', '-qm', 'init'], { env });
    fixture.project = await api('projects', {
      name: `Live-runner qualify ${tag}`,
      path: fixture.repo,
    });
  }
  if (!fixture.workers[runtime]) {
    const worker = await api('agents', {
      name: `qualify ${runtime} ${tag}`,
      description: 'Makes one-line file edits',
      role: 'implementer',
      runtime,
      effort: 'low',
    });
    fixture.workers[runtime] = worker;
    await api(`projects/${fixture.project.id}/agent-settings`, {
      teamId: null,
      workers: [{ configId: worker.id, note: '' }],
      defaultWorkerConfigId: worker.id,
      permission: 'ask',
      maxActiveWorkers: 1,
      maxTasks: 1,
      maxTurnsPerTask: 2,
    });
  }
  return fixture.workers[runtime];
}

// Exact unit identification. The engine records each runner run in live_runs(session_id,
// unit_name), and the supervisor names the unit from the same ids. Read that table read-only from
// the DB the systemd engine uses (managed.env AI_WORKSPACE_DB, else the engine's default
// $XDG_DATA_HOME/ai-workspace/workspace.sqlite) so a session maps to its own unit, never to
// whichever unit appeared second.
const managedEnv = () =>
  readFile(join(homedir(), '.config/ai-workspace/managed.env'), 'utf8').catch(() => '');
async function engineDbPath() {
  const env = await managedEnv();
  const explicit = envValue(env, 'AI_WORKSPACE_DB');
  if (explicit) return explicit;
  const data = envValue(env, 'XDG_DATA_HOME') ?? join(homedir(), '.local', 'share');
  return join(data, 'ai-workspace', 'workspace.sqlite');
}
async function liveRunRows(sessionIds) {
  const Database = createRequire(join(root, 'packages/db/package.json'))('better-sqlite3');
  const db = new Database(await engineDbPath(), { readonly: true, fileMustExist: true });
  try {
    const query = db.prepare(
      'SELECT session_id AS sessionId, unit_name AS unitName FROM live_runs WHERE session_id = ?',
    );
    return sessionIds.flatMap((id) => query.all(id));
  } finally {
    db.close();
  }
}
/** New runner units (not in the scenario's baseline) with their state. */
async function newUnits(s) {
  return (await runnerUnits()).filter((u) => !s.baseline.has(u.name));
}
/** Waits for the exact unit of one session of the scenario; fails rather than guessing. */
async function unitOf(s, sessionId, { activeOnly = true } = {}) {
  let last = 'no attempt';
  const found = await waitFor(
    `the runner unit of session ${sessionId}`,
    async () => {
      const result = identifyUnit({
        rows: await liveRunRows([sessionId]),
        sessionId,
        units: await newUnits(s),
        activeOnly,
      });
      last = result.error ?? '';
      return result.unit ?? null;
    },
    { timeout: 60_000, every: 1000 },
  ).catch((error) => {
    throw new Error(`${error.message}: ${last}`);
  });
  return found;
}

/** The live scenario, so a failure, timeout or signal can stop its coordinator and workers. */
let current = null;

/** A fresh coordinated session. Returns what the phases need to watch and drive it. */
async function startScenario(runtime) {
  await setupFixture(runtime);
  const baseline = new Set((await runnerUnits()).map((u) => u.name));
  spend('start coordinated session');
  const marker = randomBytes(3).toString('hex');
  const { session } = await api(`projects/${fixture.project.id}/coordinated-sessions`, {
    text: `Delegate exactly one task to the worker: append the single line "qualify ${marker}" to NOTES.md at the repository root. When it finishes, reply with the branch name. Do nothing else.`,
    runtime,
    effort: 'low',
    permission: 'ask',
  });
  current = {
    runtime,
    sessionId: session.id,
    marker,
    baseline,
    startedAt: new Date().toISOString(),
    approvedTexts: [],
    seen: [],
  };
  return current;
}
const tasksOf = async (s) => (await api(`sessions/${s.sessionId}/tasks`)).tasks;
const needsOf = async (s) => (await api(`sessions/${s.sessionId}/needs`)).items;
const statusOf = async (s) => (await api(`sessions/${s.sessionId}/agent`)).session.status;
const approvalsOf = async (s) => (await needsOf(s)).filter((n) => n.kind === 'approval');

/** The new runner units that belong to this scenario's own sessions (coordinator and workers). */
async function trackUnits(s) {
  const sessions = [s.sessionId, ...(await tasksOf(s)).map((t) => t.workerSessionId)];
  const owned = new Set((await liveRunRows(sessions)).map((r) => r.unitName));
  for (const unit of await newUnits(s))
    if (owned.has(unit.name) && !s.seen.includes(unit.name)) s.seen.push(unit.name);
  return s.seen;
}
/** Which processes run inside a unit's cgroup: proof the runtime lives there, not in the engine. */
async function cgroupProcesses(unit) {
  const group = (await systemctl('show', '-p', 'ControlGroup', '--value', unit)).trim();
  if (!group.startsWith('/')) throw new Error(`No cgroup for ${unit}`);
  const pids = (await readFile(`/sys/fs/cgroup${group}/cgroup.procs`, 'utf8'))
    .split('\n')
    .filter(Boolean);
  const procs = [];
  for (const pid of pids) {
    const comm = (await readFile(`/proc/${pid}/comm`, 'utf8').catch(() => '?')).trim();
    const cmd = (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => ''))
      .split('\0')
      .filter(Boolean);
    procs.push({ pid, comm, argv0: cmd[0] ?? '', cmd: cmd.join(' ').slice(0, 200) });
  }
  return procs;
}
/** Drives a scenario until `done(state)` is truthy, approving nothing unless `autoApprove`. */
async function drive(s, done, { autoApprove = false, timeout } = {}) {
  return waitFor(
    `scenario state (${s.runtime})`,
    async () => {
      await trackUnits(s);
      const tasks = await tasksOf(s);
      const approvals = await approvalsOf(s);
      if (autoApprove)
        for (const need of approvals) {
          const text = String(need.item.text ?? '');
          if (!isFixtureApproval(text)) {
            s.approvedTexts.push(`REFUSED: ${text}`);
            await stopAll(s);
            throw new Error(
              `An approval was not about the NOTES.md edit; stopped the session: ${text.slice(0, 200)}`,
            );
          }
          await s.onApproval?.(need);
          await api(`sessions/${need.sessionId}/agent/approvals/${need.item.id}`, {
            decision: 'approve',
          });
          s.approvedTexts.push(text);
        }
      const snapshot = await api(`sessions/${s.sessionId}/agent`);
      if (snapshot.session.lastError && snapshot.session.status === 'idle' && !tasks.length)
        throw new Error(`Coordinator failed: ${snapshot.session.lastError}`);
      return done({ tasks, approvals, status: snapshot.session.status });
    },
    { timeout },
  );
}
const taskDone = ({ tasks }) =>
  tasks.length &&
  tasks.every((t) =>
    ['reported', 'completed', 'failed', 'cancelled', 'interrupted'].includes(t.status),
  )
    ? tasks
    : null;
const pendingApproval = ({ approvals }) => (approvals.length ? approvals : null);
async function stopAll(s) {
  try {
    await api(`sessions/${s.sessionId}/agent/stop`, { workers: true });
  } catch (error) {
    log(`stop failed (ignored): ${error.message}`);
  }
}
const worktreeNote = async (task) => {
  try {
    const out = await sh('git', ['-C', fixture.repo, 'show', `${task.branch}:NOTES.md`]);
    return out.trim().split('\n').pop();
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------------------------
const completed = (tasks) => tasks.some((t) => ['reported', 'completed'].includes(t.status));
const taskLine = (tasks) => tasks.map((t) => `${t.id}:${t.status}`);
const fail = (message, evidence) => Object.assign(new Error(message), { evidence });

// Phases. Each returns { status, summary, evidence }; a thrown error is a failure. The scenario
// each one starts is stopped by runPhase whatever happens.
const phases = {
  async hosting(runtime) {
    // The script is not a browser: this proves work needs none. The operator attests none is open.
    const evidence = {};
    evidence.operatorConfirmedNoBrowser = process.stdin.isTTY
      ? await askYes('OPERATOR: close every browser tab of the app (and the mobile page). Closed?')
      : false;
    if (!evidence.operatorConfirmedNoBrowser)
      throw fail('No operator attestation that every browser was closed', evidence);
    const s = await startScenario(runtime);
    Object.assign(evidence, { session: s.sessionId, startedAt: s.startedAt });
    // While the first approval is pending: where do the runtime and the engine's processes live?
    s.onApproval = async (need) => {
      if (evidence.whilePending) return;
      const tasks = await tasksOf(s);
      if (!tasks.some((t) => t.workerSessionId === need.sessionId))
        throw fail("The first approval is not the worker session's", evidence);
      const unit = await unitOf(s, need.sessionId);
      const engineGroup = (
        await systemctl('show', '-p', 'ControlGroup', '--value', 'ai-workspace-engine')
      ).trim();
      const worker = await cgroupProcesses(unit);
      const engine = await cgroupProcesses('ai-workspace-engine');
      const problems = cgroupProblems({ worker, engine });
      evidence.whilePending = {
        workerUnit: unit,
        workerProcesses: worker.map((p) => `${p.pid}:${p.comm}`),
        engineCgroup: engineGroup,
        engineProcesses: engine.map((p) => `${p.pid}:${p.comm}`),
        problems,
      };
      if (problems.length) throw fail(problems.join('; '), evidence);
    };
    const tasks = await drive(s, taskDone, { autoApprove: true });
    evidence.runnerUnitsSeen = await trackUnits(s);
    evidence.taskStatus = taskLine(tasks);
    evidence.engineActive = (await systemctl('is-active', 'ai-workspace-engine')).trim();
    evidence.noteOnBranch = tasks[0] ? await worktreeNote(tasks[0]) : null;
    if (!evidence.whilePending)
      throw fail(
        'No approval appeared, so the cgroups could not be checked while one was pending',
        evidence,
      );
    if (!completed(tasks)) throw fail('Worker task did not report', evidence);
    return {
      status: 'pass',
      summary: `With no browser open, the worker ran in ${evidence.whilePending.workerUnit} (runtime process inside; none in the engine cgroup) and task ${tasks[0].status}.`,
      evidence,
    };
  },

  async 'restart-approval'(runtime) {
    const s = await startScenario(runtime);
    const evidence = { session: s.sessionId };
    const [approval] = await drive(s, pendingApproval);
    const seenBefore = [...(await trackUnits(s))];
    evidence.approvalBefore = {
      session: approval.sessionId,
      item: approval.item.id,
      title: approval.item.text,
    };
    if (!isFixtureApproval(approval.item.text))
      throw fail(`The approval is not about the NOTES.md edit: ${approval.item.text}`, evidence);
    evidence.unitsBefore = seenBefore;
    const stamp = async () =>
      (
        await systemctl(
          'show',
          '-p',
          'ActiveEnterTimestampMonotonic',
          '--value',
          'ai-workspace-engine',
        )
      ).trim();
    const before = await stamp();
    if (options.allowRestart) {
      log('restarting ai-workspace-engine');
      await systemctl('restart', 'ai-workspace-engine');
    } else await operator('run: systemctl --user restart ai-workspace-engine');
    await waitFor(
      'engine health after restart',
      async () => (await health()) && (await stamp()) !== before,
      { timeout: 120_000 },
    );
    evidence.engineRestartedAt = new Date().toISOString();
    const activeAfter = (await activeUnits()).map((u) => u.name);
    evidence.unitsActiveAfter = activeAfter;
    const again = await waitFor('the approval to reappear', async () =>
      (await approvalsOf(s)).find(
        (n) => n.item.id === approval.item.id && n.item.status === 'pending',
      ),
    );
    evidence.approvalReappeared = again.item.id === approval.item.id;
    s.approvedTexts.push(again.item.text);
    await api(`sessions/${again.sessionId}/agent/approvals/${again.item.id}`, {
      decision: 'approve',
    });
    const tasks = await drive(s, taskDone, { autoApprove: true });
    evidence.taskStatus = taskLine(tasks);
    evidence.noteOnBranch = tasks[0] ? await worktreeNote(tasks[0]) : null;
    if (!(seenBefore.some((u) => activeAfter.includes(u)) && completed(tasks)))
      throw fail('Unit did not survive the restart or the worker did not report', evidence);
    return {
      status: 'pass',
      summary:
        'Same approval reappeared after an engine restart; approving it let the worker report.',
      evidence,
    };
  },

  async 'kill-unit'(runtime) {
    const s = await startScenario(runtime);
    const evidence = { session: s.sessionId };
    const [approval] = await drive(s, pendingApproval);
    evidence.approval = approval.item.id;
    evidence.approvalText = approval.item.text;
    const tasksBefore = await tasksOf(s);
    if (!tasksBefore.some((t) => t.workerSessionId === approval.sessionId))
      throw fail("The pending approval is not the worker session's; nothing killed", evidence);
    // Exactly the worker session's own unit, and one that is new in this scenario.
    const worker = await unitOf(s, approval.sessionId);
    evidence.workerSession = approval.sessionId;
    evidence.workerUnit = worker;
    evidence.identifiedBy =
      'live_runs.session_id -> unit_name, intersected with units new since the scenario began';
    if (options.allowKill) {
      log(`killing ${worker}`);
      await systemctl('kill', worker);
    } else await operator(`run: systemctl --user kill ${worker}`);
    const tasks = await waitFor(
      'the task to become interrupted',
      async () => {
        const list = await tasksOf(s);
        return list.some((t) => t.status === 'interrupted') ? list : null;
      },
      { timeout: 120_000 },
    );
    evidence.taskStatus = taskLine(tasks);
    let refusal = null;
    try {
      await api(`sessions/${approval.sessionId}/agent/approvals/${approval.item.id}`, {
        decision: 'approve',
      });
    } catch (error) {
      refusal = error;
    }
    evidence.oldApprovalDecision = refusal
      ? `HTTP ${refusal.status} ${refusal.message}`
      : 'accepted';
    await delay(15_000);
    const stillPending = (await approvalsOf(s)).some((n) => n.item.id === approval.item.id);
    const after = await runnerUnits();
    const tasksAfter = await tasksOf(s);
    evidence.oldApprovalPending = stillPending;
    evidence.workerUnitAfter = after.find((u) => u.name === worker)?.active ?? 'gone';
    evidence.unitsAfter = after.filter((u) => u.active === 'active').map((u) => u.name);
    evidence.taskStatusAfter = taskLine(tasksAfter);
    evidence.taskCount = `${tasksBefore.length} before, ${tasksAfter.length} after`;
    const running = tasksAfter.filter((t) => t.status === 'running');
    const replayed = running.length > 0 || tasksAfter.length > tasksBefore.length;
    evidence.replayed = replayed;
    if (!isApprovalRefusal(refusal) || stillPending)
      throw fail('Old approval was still usable, or refused for another reason', evidence);
    if (replayed)
      throw fail(
        'A task is running again or a task was added after the kill: possible replay',
        evidence,
      );
    return {
      status: 'pass',
      summary: `Killing ${worker} interrupted the task, the engine refused the old approval (${refusal.message.slice(0, 80)}), and no task ran again or was added in 15 s.`,
      evidence,
    };
  },

  async idempotence() {
    const evidence = {
      covered:
        'tests/live-runner.test.ts: a duplicated command and a repeated callId each act once',
    };
    if (!options.withTests)
      return {
        status: 'skipped',
        summary: 'Covered in-process; pass --with-tests to run it here.',
        evidence,
      };
    try {
      const out = await sh(
        'pnpm',
        ['exec', 'vitest', 'run', 'tests/live-runner.test.ts'],
        300_000,
        root,
      ).catch((e) => {
        throw Object.assign(e, { out: `${e.stdout ?? ''}${e.stderr ?? ''}` });
      });
      evidence.vitest = out.trim().split('\n').slice(-6).join(' / ');
      return { status: 'pass', summary: 'tests/live-runner.test.ts passed.', evidence };
    } catch (error) {
      evidence.vitest = String(error.out ?? error.message)
        .trim()
        .split('\n')
        .slice(-8)
        .join(' / ');
      return { status: 'fail', summary: 'tests/live-runner.test.ts failed.', evidence };
    }
  },

  async stop(runtime) {
    const s = await startScenario(runtime);
    const evidence = { session: s.sessionId };
    await waitFor(
      'a running coordinator',
      async () => (await trackUnits(s)).length && (await statusOf(s)) !== 'idle',
    );
    evidence.unitsBeforeStop = [...(await trackUnits(s))];
    await stopAll(s);
    evidence.stoppedAt = new Date().toISOString();
    await waitFor('the session to go idle', async () => (await statusOf(s)) === 'idle', {
      timeout: 120_000,
    });
    const tasks = await tasksOf(s);
    evidence.taskStatus = taskLine(tasks);
    const own = await trackUnits(s);
    // Documented behaviour (packages/runner/src/live-host.ts): stop aborts the turn; the unit then
    // sits idle and exits by itself after 15 minutes. Either it is gone within the bound below,
    // or every own session must be idle with its unit waiting, not working.
    const ownActive = async () =>
      (await activeUnits()).map((u) => u.name).filter((n) => own.includes(n));
    await waitFor('own units to stop', async () => !(await ownActive()).length, {
      timeout: 60_000,
      every: 3000,
    }).catch(() => {});
    evidence.ownUnitsStillActive = await ownActive();
    const sessionIds = [s.sessionId, ...tasks.map((t) => t.workerSessionId)];
    const statuses = [];
    for (const id of sessionIds)
      statuses.push(`${id}:${(await api(`sessions/${id}/agent`)).session.status}`);
    evidence.sessionStatuses = statuses;
    const busy = statuses.filter((x) => !x.endsWith(':idle'));
    const live = tasks.filter((t) => ['running', 'awaiting', 'queued'].includes(t.status));
    if (live.length) throw fail('Tasks still live after stop', evidence);
    if (busy.length) throw fail(`Sessions not idle after stop: ${busy.join(', ')}`, evidence);
    const left = evidence.ownUnitsStillActive.length;
    return {
      status: 'pass',
      summary: left
        ? `Stop idled every session and left no live task; ${left} own unit(s) remain, idle, and exit by themselves after the 15 minute idle limit.`
        : 'Stop idled every session, left no live task, and own units exited.',
      evidence,
    };
  },

  async 'idle-exit'(runtime) {
    const s = await startScenario(runtime);
    const evidence = { session: s.sessionId };
    await drive(s, taskDone, { autoApprove: true });
    evidence.unitsSeen = [...(await trackUnits(s))];
    await stopAll(s);
    const idleSince = Date.now();
    evidence.idleSince = new Date(idleSince).toISOString();
    log('waiting up to 17 minutes for the 15-minute idle exit');
    await waitFor(
      'runner units to exit',
      async () => !(await activeUnits()).some((u) => s.seen.includes(u.name)),
      { timeout: 17 * 60_000, every: 15_000 },
    );
    const minutes = (Date.now() - idleSince) / 60_000;
    evidence.unitsGoneAfterMinutes = minutes.toFixed(1);
    const problem = idleExitProblem({ unitsSeen: evidence.unitsSeen, minutes });
    if (problem) throw fail(problem, evidence);
    return {
      status: 'pass',
      summary: `Runner units exited ${evidence.unitsGoneAfterMinutes} minutes after going idle.`,
      evidence,
    };
  },
};

/** Runs one phase and always stops the scenario it started, even on failure or timeout. */
async function runPhase(runtime, phase) {
  const merge = (evidence) => ({
    ...(current ? { session: current.sessionId } : {}),
    ...(current?.approvedTexts.length ? { approvalTexts: current.approvedTexts } : {}),
    ...evidence,
  });
  try {
    const result = await phases[phase](runtime);
    return { ...result, evidence: merge(result.evidence) };
  } catch (error) {
    error.evidence = merge(error.evidence);
    throw error;
  } finally {
    await stopCurrent();
  }
}
async function stopCurrent() {
  if (!current) return;
  const scenario = current;
  current = null;
  await stopAll(scenario);
}

// ---------------------------------------------------------------------------------------------
async function preflight() {
  const out = { engineHealthy: await health() };
  if (!out.engineHealthy)
    throw new Error(`No healthy engine at ${base}; start ai-workspace-engine first.`);
  for (const unit of ['ai-workspace-engine', 'ai-workspace-supervisor'])
    out[unit] = (await systemctl('is-active', unit).catch((e) => e.stdout ?? 'inactive')).trim();
  if (out['ai-workspace-supervisor'] !== 'active')
    throw new Error('ai-workspace-supervisor is not active');
  const env = await managedEnv();
  out.liveHostRunnerConfigured = /^AI_WORKSPACE_LIVE_HOST=.?runner/m.test(env);
  if (!out.liveHostRunnerConfigured)
    throw new Error('managed.env has no AI_WORKSPACE_LIVE_HOST=runner');
  out.engineDb = await engineDbPath();
  await liveRunRows([]); // fails now if the engine's DB cannot be opened read-only
  return out;
}

const results = [];
const record = (runtime, phase, started, partial) => {
  const result = {
    runtime,
    phase,
    status: 'fail',
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    summary: '',
    evidence: {},
    ...partial,
  };
  results.push(result);
  log(`${runtime} ${phase}: ${result.status.toUpperCase()} - ${result.summary}`);
};

async function writeEvidence() {
  const section = formatEvidence({
    date: new Date().toISOString().slice(0, 10),
    host: hostname(),
    options,
    results,
  });
  const target = options.evidence.startsWith('/') ? options.evidence : join(root, options.evidence);
  await mkdir(dirname(target), { recursive: true });
  const exists = await readFile(target).then(
    () => true,
    () => false,
  );
  await appendFile(
    target,
    `${exists ? '\n' : '# Live-runner qualification\n\nAppended by tests/spikes/live-runner-qualify.mjs; one dated section per run.\n\n'}${section}`,
  );
  log(`evidence appended to ${target}`);
  if (fixture.repo)
    log(
      `throwaway repo ${fixture.repo} and project "Live-runner qualify ${tag}" remain; delete them when done`,
    );
}

// Ctrl-C or a termination signal: stop the live scenario (it spends quota), record the abort,
// write the evidence, exit non-zero.
let aborting = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (aborting) return;
    aborting = true;
    log(`${signal}: stopping the live scenario`);
    const session = current?.sessionId ?? null;
    await stopCurrent();
    record('-', 'abort', Date.now(), {
      summary: `Aborted by ${signal}; the live scenario was asked to stop.`,
      evidence: { signal, session },
    });
    try {
      rl.close();
      await writeEvidence();
    } catch (error) {
      log(`could not write evidence: ${error.message}`);
    }
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

let fatal = null;
try {
  const pre = await preflight();
  log(`preflight ok: ${JSON.stringify(pre)}`);
  const available = (await api('agent/runtimes')).runtimes;
  for (const runtime of runtimesOf(options)) {
    const status = available.find((r) => r.runtime === runtime);
    if (!status?.available) {
      record(runtime, 'preflight', Date.now(), {
        summary: `Runtime unavailable: ${status?.detail ?? 'unknown'}`,
        evidence: { engineSeesRuntime: status ?? null },
      });
      continue;
    }
    scenarios = 0;
    for (const phase of phasesOf(options)) {
      const started = Date.now();
      if (phase !== 'idempotence' && !options.yes && process.stdin.isTTY) {
        if (!(await askYes(`Run ${phase} on ${runtime}? It spends several real turns.`))) {
          record(runtime, phase, started, {
            status: 'skipped',
            summary: 'Declined at the prompt.',
          });
          continue;
        }
      }
      try {
        record(runtime, phase, started, await runPhase(runtime, phase));
      } catch (error) {
        record(runtime, phase, started, {
          status: 'fail',
          summary: error.message,
          evidence: error.evidence ?? {},
        });
      }
    }
  }
} catch (error) {
  fatal = error;
  record('-', 'setup', Date.now(), { summary: error.message });
}
rl.close();
await writeEvidence();
process.exit(fatal || results.some((r) => r.status === 'fail') ? 1 : 0);
