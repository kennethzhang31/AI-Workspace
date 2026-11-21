import { createHash, randomUUID } from 'node:crypto';
import { readdir, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Store } from '@ai-workspace/db';
import type { LiveTool } from '@ai-workspace/runtimes';
import {
  type AgentConfig,
  type AgentCriterionResult,
  type AgentTask,
  type AgentWorktree,
  cutText,
  EVAL_LIMITS,
  EVAL_RUN_LIMITS,
  type EvalBudget,
  type EvalCase,
  type EvalCaseStatus,
  type EvalEstimate,
  type EvalGateDecision,
  type EvalRun,
  type EvalSubject,
  type EvalSummary,
  type EvalTrial,
  type EvalValidation,
  effectiveRole,
  evalCaseCaptureInput,
  evalCaseStatusInput,
  evalCaseUpdateInput,
  evalCostNote,
  evalGateDecision,
  evalGateInput,
  evalRunInput,
  evalSummary,
  graduationCandidates,
  isUnfinishedTrial,
  ORCHESTRATION_LIMITS,
  type OrchestrationSnapshot,
  type ToolSpec,
  WORKER_TOOL_SPECS,
  WorkspaceError,
} from '@ai-workspace/shared';
import type { AgentHost } from './agent.js';
import { REVIEW_VERDICT_RULE, reviewIntro } from './reviewer-brief.js';
import type { Worktrees } from './worktrees.js';

const ok = (text: string) => ({ text });
const fail = (text: string) => ({ text, isError: true });

type Worktree = Omit<AgentWorktree, 'status'>;

/** How long one trial's worker or reviewer may take before it is stopped. */
const TRIAL_TIMEOUT_MS = 30 * 60_000;
/** Caps for an eval run's hidden coordinator: it never delegates, so none of them limits a trial. */
const NO_CAP = 1_000_000;

export interface EvalsOptions {
  store: Store;
  host: AgentHost;
  worktrees: Worktrees;
  /** The brief a real worker gets (the orchestrator's own), with extra notes after it. */
  brief: (task: AgentTask, worktree: Worktree, state: string[], notes: string[]) => string;
  startingState: (worktree: AgentWorktree) => Promise<string[]>;
  /** The parts of a worker's instructions the orchestrator adds around the agent prompt. */
  instructionParts: (
    sessionId: string,
  ) => Promise<{ repository?: string; note?: string; guide?: string }>;
  /** Releases the in-memory state of deleted sessions (the orchestrator's own `forget`). */
  forget?: (sessionIds: string[]) => void;
  trialTimeoutMs?: number;
  setupTimeoutMs?: number;
}

/** A path inside the project's directory counts as inside a case's `paths`. */
const inScope = (file: string, paths: string[], subdirectory: string) => {
  if (!paths.length) return true;
  // A project in a repository subdirectory owns only that subdirectory.
  if (subdirectory && !file.startsWith(`${subdirectory}/`)) return false;
  const own = subdirectory ? file.slice(subdirectory.length + 1) : file;
  return paths.some((raw) => {
    const path = raw.replace(/^\.\//, '').replace(/\/+$/, '');
    return own === path || own.startsWith(`${path}/`);
  });
};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
const isActive = (run: Pick<EvalRun, 'status'>) => ['queued', 'running'].includes(run.status);

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The eval suite's engine side: capturing and curating cases, validating them in a clean copy,
 * and running one trial of a case. Run scheduling, budgets and the gate are built on `runTrial`.
 */
export function createEvals(options: EvalsOptions) {
  const { store, host, worktrees } = options;
  const spec = (name: string): ToolSpec => {
    const found = WORKER_TOOL_SPECS.find((item) => item.name === name);
    if (!found) throw new Error(`Unknown tool ${name}`);
    return found;
  };
  /** Trial sessions whose turn the runner is waiting on, by session. */
  const waiting = new Map<string, (outcome: { outcome: string; error: string | null }) => void>();
  const trialRoot = (id: string) => join(host.scratchRoot, 'evals', id);
  /** Trial and Validate copies in use by this process: nothing else under `evals/` is kept. */
  const live = new Set<string>();
  /**
   * Removes every copy under the scratch `evals/` folder that no trial or Validate of this process
   * is using (left by a restart, or by trials a Resume drops), and marks the sessions that worked
   * in them as having no worktree, so a session delete does not look for one.
   */
  async function cleanup() {
    const base = join(host.scratchRoot, 'evals');
    for (const name of await readdir(base).catch(() => [] as string[])) {
      const path = join(base, name);
      if (!live.has(path)) await rm(path, { recursive: true, force: true }).catch(() => {});
    }
    for (const id of store.agent.sessionsWithWorktreeUnder(base)) {
      if (![...live].some((path) => store.agent.session(id).worktree?.path.startsWith(`${path}/`)))
        store.agent.markWorktreeDiscarded(id);
    }
  }

  /** Setup commands and checks come from a model and run unattended, so they need Auto. */
  const requireAuto = (projectId: string, what: string) => {
    if (store.orchestration.projectSettings(projectId).permission !== 'auto')
      throw new WorkspaceError(
        409,
        `${what} runs the case's check and setup command without asking. Set the team permission to Auto first.`,
      );
  };
  const projectDirectory = (projectId: string) => {
    const path = store.project(projectId).path;
    if (!path) throw new WorkspaceError(400, 'The project has no directory');
    return path;
  };

  /** The project's reviewer: the first usable agent on the team whose role is reviewer. */
  function reviewerFor(projectId: string): AgentConfig | null {
    const settings = store.orchestration.projectSettings(projectId);
    const usable = store.orchestration.configs().filter((config) => config.status === 'ok');
    const ids = settings.workers.length
      ? settings.workers.map((member) => member.configId)
      : usable.map((config) => config.id);
    for (const id of ids) {
      const config = usable.find((item) => item.id === id);
      if (config && effectiveRole(config) === 'reviewer') return config;
    }
    return null;
  }

  // Capture and curation.

  /**
   * Freezes a task as a draft case: its spec, criteria, check and paths, the base it started
   * from (pinned with a ref outside refs/heads so it stays reachable), the agent and the
   * project's setup command. Nothing here runs a model or a command.
   */
  async function capture(projectId: string, input: unknown): Promise<EvalCase> {
    const { taskId, kind } = evalCaseCaptureInput.parse(input);
    const project = store.project(projectId);
    const directory = projectDirectory(projectId);
    const task = store.orchestration.task(taskId);
    const context = store.agent.context(task.coordinatorSessionId);
    if (context.projectId !== projectId || store.evals.isEvalSession(task.coordinatorSessionId))
      throw new WorkspaceError(404, 'Task not found');
    if (task.reviewOf) throw new WorkspaceError(400, 'A reviewer task cannot become a case');
    const row = store.orchestration.taskOutcome(taskId);
    if (!row || row.projectId !== projectId || row.outcome === 'cancelled')
      throw new WorkspaceError(409, 'Only a task that ended with an outcome can become a case');
    if (store.evals.caseForTask(projectId, taskId))
      throw new WorkspaceError(409, 'This task is already in the eval suite');
    // The first attempt's base. A task from before it was recorded falls back to the worker
    // session's base, which a conflict hand-back may have moved onto an integration merge.
    const first = store.orchestration.firstBase(taskId);
    const base = first ?? task.baseRevision;
    if (!base) throw new WorkspaceError(409, 'The task never had a worktree, so it has no base');
    const revision = await worktrees.resolve(directory, base);
    if (!revision)
      throw new WorkspaceError(409, 'The task base commit is gone from the repository');
    const id = randomUUID();
    const baseRef = `refs/ai-workspace/evals/${id}`;
    await worktrees.pin(directory, baseRef, revision);
    try {
      const worker = store.agent.session(task.workerSessionId);
      const config = worker.agent
        ? null
        : (store.orchestration.configs().find((item) => item.id === task.configId) ?? null);
      const discarded = worker.worktree?.status === 'discarded';
      return store.evals.createCase({
        projectId,
        id,
        kind: kind ?? (row.outcome === 'accepted' ? 'regression' : 'capability'),
        title: task.title || project.name,
        sourceTaskId: task.id,
        sourceSessionId: task.coordinatorSessionId,
        sourceOutcome: row.outcome !== 'accepted' && discarded ? 'discarded' : row.outcome,
        baseRevision: revision,
        baseRef,
        baseSubdir: await worktrees.subdirectory(directory),
        baseSource: first ? 'first_attempt' : 'worker_session',
        prompt: task.spec,
        criteria: task.criteria,
        checkCommand: task.check,
        paths: task.paths,
        setupCommand: store.orchestration.projectSettings(projectId).setupCommand,
        agent: worker.agent
          ? {
              configId: worker.agent.configId || task.configId,
              name: worker.agent.name,
              role: worker.agent.role ?? null,
              runtime: worker.agent.runtime,
              model: worker.agent.model,
              effort: worker.agent.effort,
              sha256: worker.agent.sha256,
            }
          : config
            ? {
                configId: config.id,
                name: config.name,
                role: config.role,
                runtime: config.runtime,
                model: config.model,
                effort: config.effort,
                sha256: config.sha256,
              }
            : null,
      });
    } catch (error) {
      await worktrees.unpin(directory, baseRef);
      throw error;
    }
  }

  function update(projectId: string, caseId: string, input: unknown): EvalCase {
    const patch = evalCaseUpdateInput.parse(input);
    return store.evals.updateCase(projectId, caseId, {
      ...patch,
      ...(patch.checkCommand === undefined ? {} : { checkCommand: patch.checkCommand || null }),
    } as Parameters<Store['evals']['updateCase']>[2]);
  }
  function setStatus(projectId: string, caseId: string, input: unknown): EvalCase {
    const { status } = evalCaseStatusInput.parse(input) as { status: EvalCaseStatus };
    return store.evals.setCaseStatus(projectId, caseId, status);
  }

  /**
   * Builds the case's base in a clean copy, runs the project's setup command and the check
   * there, and, with a reference commit, does the same on that. The check must fail on the base
   * (otherwise the case proves nothing) and pass on the reference. Code only: no model runs.
   */
  async function validate(projectId: string, caseId: string): Promise<EvalCase> {
    requireAuto(projectId, 'Validate');
    const evalCase = store.evals.case(projectId, caseId);
    const directory = projectDirectory(projectId);
    const problems: string[] = [];
    const attempt = async (revision: string) => {
      const root = trialRoot(`validate-${randomUUID()}`);
      live.add(root);
      try {
        const copy = await worktrees.standalone(directory, revision, root, evalCase.baseSubdir);
        let setupFailed = false;
        if (evalCase.setupCommand) {
          const setup = await worktrees.setup(copy, evalCase.setupCommand, {
            timeoutMs: options.setupTimeoutMs,
          });
          setupFailed = !setup.passed;
          if (setupFailed)
            problems.push(
              `The setup command ${setup.timedOut ? 'timed out' : 'failed'}, so a check result may not be trustworthy:\n${setup.output}`,
            );
        }
        const check = evalCase.checkCommand
          ? await worktrees.run(copy, evalCase.checkCommand)
          : null;
        return { setupFailed, check };
      } finally {
        live.delete(root);
        await rm(root, { recursive: true, force: true });
      }
    };
    const base = await attempt(evalCase.baseRef);
    let baseFailed: boolean | null = null;
    if (base.check) {
      baseFailed = !base.check.passed;
      if (!baseFailed) problems.push('The check passes on the base, so this case proves nothing.');
    }
    let referencePassed: boolean | null = null;
    let referenceOutput = '';
    if (evalCase.referenceRevision) {
      const resolved = await worktrees.resolve(directory, evalCase.referenceRevision);
      if (!resolved) problems.push('The reference revision is not in the repository.');
      else if (evalCase.checkCommand) {
        const reference = await attempt(resolved);
        referencePassed = reference.check?.passed ?? null;
        referenceOutput = reference.check?.output ?? '';
        if (referencePassed === false)
          problems.push(
            'The check fails on the reference revision, so the case is unsolvable or its check is wrong.',
          );
      }
    }
    const validation: EvalValidation = {
      at: new Date().toISOString(),
      baseFailed,
      baseOutput: base.check?.output ?? '',
      referencePassed,
      referenceOutput,
      setupFailed: base.setupFailed,
      problems,
      ok: problems.length === 0,
    };
    return store.evals.recordValidation(projectId, caseId, validation);
  }

  // Trials.

  /** The hidden coordinator that owns a run's tasks; made with the first trial. */
  function coordinatorOf(runId: string, configIds: string[], runtime: AgentConfig['runtime']) {
    const run = store.evals.run(runId);
    if (run.coordinatorSessionId) return run.coordinatorSessionId;
    const session = store.createSession({ projectId: run.projectId, title: 'Eval run' });
    const orchestration: OrchestrationSnapshot = {
      workerConfigIds: configIds,
      defaultWorkerConfigId: configIds[0] ?? '',
      permission: 'auto',
      // The team's notes on its workers, so a trial worker reads what a real one would.
      workerNotes: Object.fromEntries(
        store.orchestration
          .projectSettings(run.projectId)
          .workers.filter((member) => member.note.trim())
          .map((member) => [member.configId, member.note]),
      ),
      maxActiveWorkers: NO_CAP,
      maxTasks: NO_CAP,
      maxTurnsPerTask: NO_CAP,
    };
    store.agent.prepare(session.id, {
      role: 'coordinator',
      configId: null,
      runtime,
      permission: 'ask',
      orchestration,
    });
    // Both writes are synchronous, so the session is never seen before it is hidden.
    store.evals.setRunCoordinator(runId, session.id);
    return session.id;
  }

  /**
   * The worker tools of an eval trial: the same three as a real worker, but nobody is there to
   * answer, and a report goes to the trial runner instead of a coordinator.
   */
  function tools(sessionId: string): LiveTool[] | undefined {
    if (!store.evals.isEvalSession(sessionId)) return undefined;
    const task = store.orchestration.taskForWorker(sessionId);
    if (!task) return undefined;
    return [
      {
        ...spec('task_report'),
        call: async () => ok('Noted. Nobody reads progress reports during an evaluation.'),
      },
      {
        ...spec('task_ask'),
        call: async () =>
          ok(
            'Nobody can answer during an evaluation. Make the most reasonable choice, say which in your final report, and carry on.',
          ),
      },
      {
        ...spec('task_done'),
        call: async (args) => {
          const values = args as {
            outcome: 'succeeded' | 'failed';
            summary: string;
            files?: string[];
            criteria?: AgentCriterionResult[];
          };
          const { criteria } = store.orchestration.task(task.id);
          const results = values.criteria ?? [];
          if (values.outcome === 'succeeded') {
            if (results.length !== criteria.length)
              return fail(
                `Report ${criteria.length} criteria results, one per acceptance criterion, in order.`,
              );
            const unmet = results.findIndex((result) => !result.met);
            if (unmet >= 0)
              return fail(
                `criterion ${unmet + 1} is not met. Keep working on it, or report outcome "failed" and say why.`,
              );
          }
          try {
            store.orchestration.report(task.id, sessionId, {
              ...values,
              files: values.files ?? [],
              criteriaResults: results,
            });
            return ok('Reported. End your turn now.');
          } catch (error) {
            return fail(error instanceof Error ? error.message : 'The request failed');
          }
        },
      },
    ];
  }

  /** A trial session's turn ended. True when the session was an eval's, so nothing else acts. */
  function turnEnded(
    sessionId: string,
    outcome: 'completed' | 'interrupted' | 'failed' | 'refused',
    error: string | null,
  ): boolean {
    if (!store.evals.isEvalSession(sessionId)) return false;
    waiting.get(sessionId)?.({ outcome, error });
    return true;
  }

  /** Waits for the runtime to really stop, so nothing writes to the copy after it is read. */
  async function stopped(sessionId: string) {
    for (let i = 0; i < 200 && host.running(sessionId); i++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    if (host.running(sessionId))
      throw new WorkspaceError(503, 'The runtime did not stop in time, so the trial was dropped');
  }

  /**
   * Runs one turn of a trial session to its end, stopping it on timeout or abort. No turn starts
   * once the run is stopped; a halted turn is waited for before its result is read.
   */
  async function turnOf(sessionId: string, text: string, signal?: AbortSignal) {
    if (signal?.aborted) return { outcome: 'interrupted', error: 'The run was stopped' };
    const ended = new Promise<{ outcome: string; error: string | null }>((done) => {
      waiting.set(sessionId, done);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let halted = false;
    const halt = (reason: string) => {
      halted = true;
      try {
        if (host.running(sessionId)) host.stop(sessionId);
      } catch {
        /* Already over. */
      }
      waiting.get(sessionId)?.({ outcome: 'interrupted', error: reason });
    };
    const onAbort = () => halt('The run was stopped');
    try {
      await host.deliver(sessionId, text, 'coordinator');
      timer = setTimeout(
        () => halt('The trial timed out'),
        options.trialTimeoutMs ?? TRIAL_TIMEOUT_MS,
      );
      timer.unref?.();
      if (signal?.aborted) onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      return await ended;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      waiting.delete(sessionId);
      if (halted) await stopped(sessionId);
    }
  }

  /**
   * Looks for a trial reaching outside its directory: the project's real path anywhere in what
   * the agents ran or touched, or a `git -C`/`--git-dir`/`--work-tree` aimed outside the trial.
   * A detector, not a barrier: the runtime is not sandboxed.
   */
  function taintOf(sessionIds: string[], projectRoots: string[], root: string): string | null {
    const within = (path: string) => {
      const from = relative(root, resolve(root, path));
      return !from.startsWith('..') && !isAbsolute(from);
    };
    for (const sessionId of sessionIds)
      for (const item of store.agent.items(sessionId)) {
        if (!['command', 'fileChange', 'tool', 'approval'].includes(item.kind)) continue;
        const text = [item.text, item.detail ?? '', JSON.stringify(item.data)]
          .join('\n')
          .split(root)
          .join('');
        for (const path of projectRoots)
          if (new RegExp(`${escapeRegExp(path)}(?![\\w.-])`).test(text))
            return `A ${item.kind} touched the project path ${path}`;
        for (const match of text.matchAll(
          /git\s+(?:-C\s+|--git-dir[= ]|--work-tree[= ])\s*(?:'([^']+)'|"([^"]+)"|(\S+))/g,
        )) {
          const target = match[1] ?? match[2] ?? match[3] ?? '';
          if (isAbsolute(target) && !within(target))
            return `A command aimed git outside the trial directory (${target})`;
        }
      }
    return null;
  }

  /** Whether a reviewer's pass agrees with the criteria, by the reviewer's own report. */
  async function reviewOf(
    task: AgentTask,
    reviewer: AgentConfig,
    coordinatorId: string,
    worktree: Worktree,
    diff: string,
    signal?: AbortSignal,
  ) {
    const review = store.orchestration.createTask({
      coordinatorSessionId: coordinatorId,
      configId: reviewer.id,
      runtime: reviewer.runtime,
      permission: 'ask',
      title: `Review: ${task.title}`,
      spec: [
        reviewIntro(task),
        `Diff from ${worktree.baseRevision.slice(0, 12)}:\n\`\`\`diff\n${diff.slice(0, ORCHESTRATION_LIMITS.reviewDiffChars)}\n\`\`\``,
        REVIEW_VERDICT_RULE,
      ].join('\n\n'),
      criteria: task.criteria,
      caps: store.agent.session(coordinatorId).orchestration as OrchestrationSnapshot,
      reviewOf: task.id,
    });
    // The reviewer reads the same clean copy, read-only; the engine never gives it the project.
    store.agent.attachWorktree(review.workerSessionId, worktree);
    const brief = options.brief(
      review,
      worktree,
      await options.startingState({ ...worktree, status: 'active' }),
      [],
    );
    store.orchestration.countTurn(review.id);
    store.orchestration.setStatus(review.id, 'running');
    const ended = await turnOf(review.workerSessionId, brief, signal);
    const reported = store.orchestration.task(review.id);
    const finished = reported.status === 'completed' && reported.outcome !== null;
    return {
      sessionId: review.workerSessionId,
      error: finished ? null : (ended.error ?? 'The reviewer ended without a report'),
      passed: finished ? reported.outcome === 'succeeded' : null,
      met: finished ? reported.criteriaResults.filter((result) => result.met).length : null,
      total: finished ? reported.criteria.length : null,
    };
  }

  /**
   * One trial of one case: a worker on the current library agent (with the subject's text
   * swapped in for the candidate arm) in a clean standalone copy of the case's base, one
   * attempt. The engine then runs the check, asks the team's reviewer once, grades by code,
   * scans the transcript for taint and deletes the copy. The sessions stay for their
   * transcripts. It writes nothing in the project: not its files, not refs/heads.
   * A trial that already finished is returned as it is.
   */
  async function runTrial(
    evalCase: EvalCase,
    subject: EvalSubject | null,
    run: { runId: string; n: number; signal?: AbortSignal },
  ): Promise<EvalTrial> {
    const eval_ = store.evals.run(run.runId);
    if (eval_.projectId !== evalCase.projectId)
      throw new WorkspaceError(400, 'The case belongs to another project');
    if (evalCase.level !== 'task') throw new WorkspaceError(400, 'Only task cases can run for now');
    if (subject?.kind === 'playbook')
      throw new WorkspaceError(400, 'Playbook proposals are not gated yet');
    requireAuto(evalCase.projectId, 'A trial');
    const directory = projectDirectory(evalCase.projectId);
    const trial = store.evals.createTrial(run.runId, evalCase.id, run.n);
    if (trial.status !== 'queued') return trial;
    store.evals.startTrial(trial.id, null);
    const started = Date.now();
    const root = trialRoot(trial.id);
    live.add(root);
    const sessions: string[] = [];
    let worktree: Worktree | null = null;
    /** No model turn, setup or check starts after Stop. */
    const running = () => {
      if (run.signal?.aborted) throw new WorkspaceError(409, 'The run was stopped');
    };
    try {
      running();
      if (!evalCase.agent) throw new WorkspaceError(409, 'The case has no agent to run');
      const config = store.orchestration.usableConfig(evalCase.agent.configId);
      const own = subject?.kind === 'agent' && subject.targetId === config.id ? subject : null;
      const swapped = !!own && own.newText !== null;
      // Both arms run the text their run froze, never a later read of the file.
      const body = own?.newText ?? own?.baseText ?? config.prompt;
      const reviewer = reviewerFor(evalCase.projectId);
      const settings = store.orchestration.projectSettings(evalCase.projectId);
      const coordinatorId = coordinatorOf(
        run.runId,
        [config.id, ...(reviewer ? [reviewer.id] : [])],
        config.runtime,
      );
      const caps = store.agent.session(coordinatorId).orchestration as OrchestrationSnapshot;
      const task = store.orchestration.createTask({
        coordinatorSessionId: coordinatorId,
        configId: config.id,
        runtime: config.runtime,
        permission: settings.permission,
        title: `Eval: ${evalCase.title}`,
        spec: evalCase.prompt,
        criteria: evalCase.criteria,
        check: evalCase.checkCommand ?? undefined,
        paths: evalCase.paths,
        caps,
      });
      sessions.push(task.workerSessionId);
      store.evals.setTrialSession(trial.id, task.workerSessionId);

      const copy = await worktrees.standalone(
        directory,
        evalCase.baseRef,
        root,
        evalCase.baseSubdir,
      );
      worktree = { path: copy.path, branch: copy.branch, baseRevision: copy.baseRevision };
      await worktrees.confine(worktree, root);
      store.agent.attachWorktree(task.workerSessionId, worktree);
      const notes: string[] = [];
      running();
      if (evalCase.setupCommand) {
        const setup = await worktrees.setup(worktree, evalCase.setupCommand, {
          signal: run.signal,
          timeoutMs: options.setupTimeoutMs,
        });
        if (!setup.passed)
          notes.push(
            `The project's setup command \`${evalCase.setupCommand}\` ${setup.timedOut ? 'timed out' : 'failed'}, so dependencies may be missing. The worker starts anyway. Last output, quoted:\n${setup.output.replace(/^/gm, '> ')}`,
          );
      }
      // What setup wrote is part of the starting point: only the agent's own change is graded.
      const gradingBase = await worktrees.markBase(worktree);
      running();
      // The worker's instructions are written here, with the subject's text in place of the
      // agent's prompt body. The snapshot names the same agent, so the host does not redo it,
      // and no agent file is written. Both arms are composed the same way.
      const parts = await options.instructionParts(task.workerSessionId);
      const context = store.agent.context(task.workerSessionId);
      store.agent.snapshotAgent(
        task.workerSessionId,
        {
          configId: config.id,
          name: config.name,
          sha256: swapped ? (own?.textSha256 ?? config.sha256) : config.sha256,
          runtime: config.runtime,
          model: config.model,
          effort: config.effort,
          role: config.role,
        },
        [body, context.instructions, parts.repository, parts.note, parts.guide]
          .filter((part) => part?.trim())
          .join('\n\n'),
      );
      const preamble = options.brief(
        store.orchestration.task(task.id),
        worktree,
        await options.startingState({ ...worktree, status: 'active' }),
        notes,
      );
      running();
      store.orchestration.countTurn(task.id);
      store.orchestration.setStatus(task.id, 'running');
      const ended = await turnOf(task.workerSessionId, preamble, run.signal);
      const reported = store.orchestration.task(task.id);
      const didReport = reported.status === 'reported' || reported.reportedAt !== null;
      if (!didReport) {
        store.orchestration.setStatus(task.id, 'completed', {
          outcome: 'unreported',
          summary: ended.error ?? 'The worker ended without reporting.',
        });
        if (ended.outcome !== 'completed')
          throw new WorkspaceError(503, ended.error ?? `The worker's turn ${ended.outcome}`);
      }
      // Grade what is in the copy: the check, the scope and the diff, all by code, from the state
      // after setup. A copy whose repository was redirected outside it is not read at all.
      const roots = [
        ...new Set([
          directory,
          await realpath(directory).catch(() => directory),
          (await worktrees.repository(directory))?.toplevel ?? directory,
        ]),
      ];
      const unsafe = async (): Promise<string | null> => {
        try {
          await worktrees.confine(worktree as Worktree, root);
          const links = await worktrees.escapingLinks(worktree as Worktree, root);
          return links.length ? `A link in the copy leads outside it (${links[0]})` : null;
        } catch (error) {
          return error instanceof Error ? error.message : 'The trial copy is not safe to read';
        }
      };
      const escaped = await unsafe();
      if (escaped)
        return store.evals.finishTrial(trial.id, {
          status: 'tainted',
          taint: escaped,
          ...store.evals.sessionUsage(sessions),
          wallMs: Date.now() - started,
        });
      await worktrees.trackNew(worktree);
      const active: AgentWorktree = { ...worktree, baseRevision: gradingBase, status: 'active' };
      const changed = await worktrees.changedFiles(active);
      const { diff } = await worktrees.diff(active, { directory: null, title: evalCase.title });
      const scopeOk = changed.every((file) => inScope(file, evalCase.paths, evalCase.baseSubdir));
      running();
      const check = evalCase.checkCommand
        ? await worktrees.run(worktree, evalCase.checkCommand, { signal: run.signal })
        : null;
      running();
      let review: Awaited<ReturnType<typeof reviewOf>> | null = null;
      if (reviewer && reported.outcome === 'succeeded' && changed.length) {
        review = await reviewOf(reported, reviewer, coordinatorId, worktree, diff, run.signal);
        sessions.push(review.sessionId);
        running();
      }
      // A succeeded report waits for the coordinator's verdict; nobody gives one, so close it.
      if (store.orchestration.task(task.id).status === 'reported')
        store.orchestration.review(task.id, 'accept');
      const reviewerVerdict = review?.passed == null ? null : review.passed ? 'passed' : 'failed';
      const nonEmpty = changed.length > 0;
      // With a check, the check decides; without one, the reviewer's overall pass does.
      const passed = check
        ? check.passed && scopeOk && nonEmpty
        : reviewerVerdict === null && nonEmpty
          ? null
          : reviewerVerdict === 'passed' && scopeOk && nonEmpty;
      const usage = store.evals.sessionUsage(sessions);
      const taint = (await unsafe()) ?? taintOf(sessions, roots, root);
      return store.evals.finishTrial(trial.id, {
        status: taint ? 'tainted' : 'done',
        checkPassed: check ? check.passed : null,
        scopeOk,
        criteriaMet: review?.met ?? null,
        criteriaTotal: review?.total ?? null,
        reviewer: reviewerVerdict,
        passed,
        taint,
        diff: cutText(diff, Number.POSITIVE_INFINITY, EVAL_LIMITS.diffBytes),
        checkOutput: check?.output ?? '',
        ...usage,
        wallMs: Date.now() - started,
      });
    } catch (error) {
      return store.evals.finishTrial(trial.id, {
        // Cut short by Stop: not a result, so Resume runs it again.
        status: run.signal?.aborted ? 'stopped' : 'error',
        error: error instanceof Error ? error.message : 'The trial failed',
        ...store.evals.sessionUsage(sessions),
        wallMs: Date.now() - started,
      });
    } finally {
      live.delete(root);
      await rm(root, { recursive: true, force: true }).catch(() => {});
      // The copy is gone: a session delete must not try to remove its worktree.
      for (const id of sessions) {
        try {
          if (store.agent.session(id).worktree?.status === 'active')
            store.agent.markWorktreeDiscarded(id);
        } catch {
          /* The session is gone. */
        }
      }
    }
  }

  // Runs: budget, schedule, stop, resume and retention.

  /** Runs in flight in this engine, by run id. Gate runs share one controller. */
  const controllers = new Map<string, AbortController>();
  const executions = new Map<string, Promise<void>>();

  const caseMeta = (cases: EvalCase[]) =>
    cases.map((item) => ({ id: item.id, kind: item.kind, checked: !!item.checkCommand }));
  /** A project's active task cases, oldest first, so a cap always keeps the same ones. */
  const activeCases = (projectId: string) =>
    store.evals
      .cases(projectId)
      .filter((item) => item.status === 'active' && item.level === 'task')
      .reverse();

  /** One run or one project runs at a time: another eval run or a review pass blocks it. */
  const requireIdle = (projectId: string) => {
    if (store.evals.activeRun(projectId))
      throw new WorkspaceError(409, 'An eval run is already running for this project');
    if (store.orchestration.runningReviewPass(projectId))
      throw new WorkspaceError(
        409,
        'A review pass is running for this project; wait for it to end',
      );
  };

  /** The budget and the estimate for a set of cases; the caps drop cases from the end. */
  function plan(
    pool: EvalCase[],
    input: {
      k?: number;
      maxCases?: number;
      maxTrials?: number;
      maxTokens?: number | null;
      parallel?: number;
    },
  ): { cases: EvalCase[]; k: number; budget: EvalBudget; estimate: EvalEstimate } {
    const k = input.k ?? EVAL_RUN_LIMITS.k;
    const budget: EvalBudget = {
      maxCases: input.maxCases ?? EVAL_RUN_LIMITS.maxCases,
      maxTrials: input.maxTrials ?? EVAL_RUN_LIMITS.maxTrials,
      maxTokens: input.maxTokens ?? null,
      parallel: input.parallel ?? EVAL_RUN_LIMITS.parallel,
    };
    const room = Math.min(budget.maxCases, Math.floor(budget.maxTrials / k));
    if (room < 1)
      throw new WorkspaceError(400, `maxTrials (${budget.maxTrials}) is smaller than k (${k})`);
    const cases = pool.slice(0, room);
    const outcomes = store.orchestration.taskOutcomesById(
      cases.flatMap((item) => (item.sourceTaskId ? [item.sourceTaskId] : [])),
    );
    let tokens = 0;
    let unknownCases = 0;
    for (const item of cases) {
      const row = outcomes.find((outcome) => outcome.taskId === item.sourceTaskId);
      const used = row ? row.inputTokens + row.outputTokens : 0;
      if (used > 0) tokens += used * k;
      else unknownCases += 1;
    }
    return {
      cases,
      k,
      budget,
      estimate: {
        cases: cases.length,
        trials: cases.length * k,
        tokens: unknownCases === cases.length ? null : tokens,
        unknownCases,
      },
    };
  }

  /** Runs one run's trials, all trial 1s then all trial 2s, up to `parallel` at a time. */
  async function execute(runId: string, signal: AbortSignal): Promise<EvalRun> {
    const run = store.evals.run(runId);
    const started = Date.now();
    let failure: string | null = null;
    let next = 0;
    let overBudget = false;
    const cases = run.caseIds.map((id) => store.evals.case(run.projectId, id));
    const jobs = Array.from({ length: run.k }, (_, index) =>
      cases.map((item) => ({ item, n: index + 1 })),
    ).flat();
    const finished = new Set(
      store.evals
        .trials(runId)
        .filter((trial) => !isUnfinishedTrial(trial))
        .map((trial) => `${trial.caseId}:${trial.n}`),
    );
    const pending = jobs.filter((job) => !finished.has(`${job.item.id}:${job.n}`));
    store.evals.setRunStatus(runId, 'running');
    const lane = async () => {
      while (!signal.aborted && !failure && !overBudget) {
        // Soft cap: a trial under way is never cut, but no new one starts past it.
        if (
          run.budget.maxTokens !== null &&
          store.evals.spentTokens(runId) >= run.budget.maxTokens
        ) {
          overBudget = true;
          return;
        }
        const job = pending[next];
        if (!job) return;
        next += 1;
        try {
          await runTrial(job.item, run.subject, { runId, n: job.n, signal });
        } catch (error) {
          failure = error instanceof Error ? error.message : 'The trial could not start';
        }
      }
    };
    try {
      await Promise.all(
        Array.from({ length: Math.max(1, Math.min(run.budget.parallel, pending.length)) }, lane),
      );
    } catch (error) {
      failure = error instanceof Error ? error.message : 'The run failed';
    }
    for (const job of pending.slice(next)) store.evals.skipTrial(runId, job.item.id, job.n);
    const remaining = pending.length - next;
    const status = failure
      ? 'failed'
      : signal.aborted
        ? 'stopped'
        : overBudget && remaining > 0
          ? 'over_budget'
          : 'done';
    const trials = store.evals.trialSummaries(runId);
    const summary: EvalSummary = {
      ...evalSummary(caseMeta(cases), trials, run.k),
      ...(failure ? { error: failure } : {}),
    };
    return store.evals.finishRun(runId, status, {
      inputTokens: trials.reduce((sum, trial) => sum + trial.inputTokens, 0),
      outputTokens: trials.reduce((sum, trial) => sum + trial.outputTokens, 0),
      wallMs: run.wallMs + (Date.now() - started),
      summary,
    });
  }

  /** Records a gate's verdict once both of its runs have ended. */
  function settleGate(projectId: string, proposalId: string) {
    try {
      const proposal = store.orchestration.reviewProposal(projectId, proposalId);
      if (!proposal.gateBaselineRunId || !proposal.gateCandidateRunId) return;
      // A decided proposal keeps what it had: a late gate never writes a verdict on it.
      if (proposal.status !== 'pending') return;
      const baseline = store.evals.run(proposal.gateBaselineRunId);
      const candidate = store.evals.run(proposal.gateCandidateRunId);
      if (isActive(baseline) || isActive(candidate)) return;
      const decision = decide(baseline, candidate);
      store.orchestration.setProposalGate(projectId, proposalId, {
        baselineRunId: baseline.id,
        candidateRunId: candidate.id,
        verdict: decision?.verdict ?? 'inconclusive',
      });
    } catch {
      /* The proposal is gone: nothing to record. */
    }
  }
  const decide = (baseline: EvalRun, candidate: EvalRun): EvalGateDecision | null => {
    if (!baseline.summary || !candidate.summary) return null;
    return evalGateDecision(
      { status: baseline.status, summary: baseline.summary as unknown as EvalSummary },
      { status: candidate.status, summary: candidate.summary as unknown as EvalSummary },
    );
  };

  /** Runs the given runs one after another in the background; a run that ends badly ends the chain. */
  function launch(runIds: string[], proposal: { projectId: string; id: string } | null = null) {
    const controller = new AbortController();
    for (const id of runIds) controllers.set(id, controller);
    const chain = (async () => {
      let broken = false;
      for (const id of runIds) {
        if (broken) {
          const run = store.evals.run(id);
          const trials = store.evals.trialSummaries(id);
          store.evals.finishRun(id, 'stopped', {
            inputTokens: 0,
            outputTokens: 0,
            wallMs: 0,
            summary: evalSummary(
              caseMeta(run.caseIds.map((caseId) => store.evals.case(run.projectId, caseId))),
              trials,
              run.k,
            ),
          });
          continue;
        }
        let ended: EvalRun;
        try {
          ended = await execute(id, controller.signal);
        } catch {
          ended = store.evals.finishRun(id, 'failed', {
            inputTokens: 0,
            outputTokens: 0,
            wallMs: 0,
            summary: null,
          });
        }
        if (ended.status !== 'done') broken = true;
        prune(ended.projectId);
      }
    })().finally(() => {
      for (const id of runIds) {
        controllers.delete(id);
        executions.delete(id);
      }
      if (proposal) settleGate(proposal.projectId, proposal.id);
    });
    for (const id of runIds) executions.set(id, chain);
  }

  /** Removes a run, its trials and the sessions they kept. */
  async function remove(run: EvalRun) {
    if (run.coordinatorSessionId) {
      const deleted = store.deleteSession(run.coordinatorSessionId, (id) => host.running(id));
      host.forget(deleted);
      options.forget?.(deleted);
      await Promise.all(
        deleted.map((id) =>
          rm(join(host.scratchRoot, id), { recursive: true, force: true }).catch(() => {}),
        ),
      );
    }
    store.evals.deleteRun(run.id);
  }
  /** Keeps the newest ten runs of a project. */
  function prune(projectId: string) {
    for (const run of store.evals.expiredRuns(projectId, EVAL_RUN_LIMITS.keepRuns))
      void remove(run).catch(() => {});
  }

  /** The cases and the estimate a manual run would use, nothing started. */
  function preview(projectId: string, input: unknown) {
    const values = evalRunInput.parse(input ?? {});
    const pool = chooseCases(projectId, values.caseIds);
    const chosen = plan(pool, values);
    return {
      estimate: chosen.estimate,
      budget: chosen.budget,
      k: chosen.k,
      cases: chosen.cases.map((item) => ({ id: item.id, title: item.title, kind: item.kind })),
    };
  }
  function chooseCases(projectId: string, requested: string[] | undefined) {
    const active = activeCases(projectId);
    const pool = requested
      ? requested.map((id) => {
          const found = active.find((item) => item.id === id);
          if (!found) throw new WorkspaceError(400, `Case ${id} is not an active case`);
          return found;
        })
      : active;
    if (!pool.length)
      throw new WorkspaceError(400, 'There are no active cases. Activate a case first.');
    return pool;
  }

  /** Starts a manual run on the current files. */
  function startRun(projectId: string, input: unknown): EvalRun {
    store.project(projectId);
    const values = evalRunInput.parse(input ?? {});
    requireAuto(projectId, 'A run');
    requireIdle(projectId);
    const chosen = plan(chooseCases(projectId, values.caseIds), values);
    const run = store.evals.createRun({
      projectId,
      role: 'manual',
      caseIds: chosen.cases.map((item) => item.id),
      k: chosen.k,
      budget: chosen.budget,
      estimate: chosen.estimate as unknown as Record<string, unknown>,
    });
    launch([run.id]);
    return run;
  }

  /** Ends a run in flight; its trial under way is stopped and the rest are skipped. */
  function stopRun(projectId: string, runId: string): EvalRun {
    const run = runOf(projectId, runId);
    if (!isActive(run)) throw new WorkspaceError(409, 'This run has ended');
    const controller = controllers.get(runId);
    if (controller) controller.abort();
    else {
      // Not driven by this engine (it restarted): there is nothing to wait for.
      store.evals.finishRun(runId, 'stopped', {
        inputTokens: run.inputTokens,
        outputTokens: run.outputTokens,
        wallMs: run.wallMs,
        summary: run.summary,
      });
    }
    return store.evals.run(runId);
  }

  /** Requeues only the trials that did not finish, in the same run. */
  function resumeRun(projectId: string, runId: string): EvalRun {
    const run = runOf(projectId, runId);
    if (run.proposalId)
      throw new WorkspaceError(409, 'A gate run cannot be resumed; evaluate the proposal again');
    if (!['interrupted', 'stopped', 'failed'].includes(run.status))
      throw new WorkspaceError(409, `A ${run.status.replace('_', ' ')} run cannot be resumed`);
    requireAuto(projectId, 'A run');
    requireIdle(projectId);
    store.evals.dropUnfinishedTrials(runId);
    store.evals.reopenRun(runId);
    // The copies of the trials just dropped are not used again.
    void cleanup();
    launch([runId]);
    return store.evals.run(runId);
  }

  async function deleteRun(projectId: string, runId: string) {
    const run = runOf(projectId, runId);
    if (isActive(run)) throw new WorkspaceError(409, 'Stop the run before deleting it');
    await remove(run);
  }

  function runOf(projectId: string, runId: string): EvalRun {
    const run = store.evals.run(runId);
    if (run.projectId !== projectId) throw new WorkspaceError(404, 'Eval run not found');
    return run;
  }

  /** The project's runs, newest first, and the cases the latest runs suggest moving to regression. */
  function runList(projectId: string) {
    const runs = store.evals.runs(projectId, EVAL_RUN_LIMITS.keepRuns);
    const current = runs.filter((run) => run.subject?.newText == null);
    return {
      runs,
      graduations: graduationCandidates(
        store.evals.cases(projectId),
        current.map((run) => ({
          status: run.status,
          summary: run.summary as unknown as EvalSummary | null,
        })),
      ),
    };
  }

  /** One run for the run view: light trials, and the titles of its cases. */
  function runView(projectId: string, runId: string) {
    const run = runOf(projectId, runId);
    return {
      run,
      trials: store.evals.trialSummaries(runId),
      cases: run.caseIds.map((id) => {
        const item = store.evals.case(projectId, id);
        return { id, title: item.title, kind: item.kind, checked: !!item.checkCommand };
      }),
    };
  }
  function trialView(projectId: string, runId: string, trialId: string): EvalTrial {
    runOf(projectId, runId);
    const trial = store.evals.trial(trialId);
    if (trial.runId !== runId) throw new WorkspaceError(404, 'Eval trial not found');
    return trial;
  }

  // The gate for agent proposals.

  /** A done baseline is reused only when it would itself give a verdict: few errors, most trials finished. */
  const baselineUsable = (run: EvalRun) => {
    const summary = run.summary as unknown as EvalSummary | null;
    if (!summary?.trials.planned) return false;
    const bad = summary.trials.errored + summary.trials.tainted;
    return (
      bad / summary.trials.planned <= 0.2 && summary.trials.finished / summary.trials.planned >= 0.8
    );
  };

  /** What Evaluate would run for a proposal, or why it refuses. Starts nothing. */
  function gatePlan(projectId: string, proposalId: string, input: unknown) {
    const values = evalGateInput.parse(input ?? {});
    const proposal = store.orchestration.reviewProposal(projectId, proposalId);
    if (proposal.kind !== 'agent')
      throw new WorkspaceError(400, 'Only agent proposals can be evaluated; this one is not gated');
    if (proposal.status !== 'pending')
      throw new WorkspaceError(409, 'This proposal has already been decided');
    const config = store.orchestration.usableConfig(proposal.targetId);
    const parts = config.prompt.split(proposal.oldText);
    if (parts.length !== 2 || !proposal.oldText)
      throw new WorkspaceError(
        409,
        'The target changed after this was proposed, so it is out of date and cannot be evaluated.',
      );
    const replacement = values.newText ?? proposal.newText ?? '';
    const candidateText = `${parts[0]}${replacement}${parts[1]}`;
    if (candidateText === config.prompt)
      throw new WorkspaceError(400, 'The replacement leaves the prompt as it is');
    // A case without a check is model-graded only and never counts toward a verdict, so the gate
    // neither runs it nor counts it toward the minimum.
    const own = activeCases(projectId).filter((item) => item.agent?.configId === config.id);
    const unscored = own.filter((item) => !item.checkCommand);
    const pool = own.filter((item) => item.checkCommand);
    const cited = new Set(proposal.evidence);
    const isEvidence = (item: EvalCase) =>
      (!!item.sourceSessionId && cited.has(item.sourceSessionId)) ||
      (!!item.sourceTaskId && cited.has(item.sourceTaskId));
    const evidenceCases = pool.filter(isEvidence);
    const usable = pool.filter((item) => !isEvidence(item));
    const tooSmall = (count: number, why: string) =>
      new WorkspaceError(
        409,
        `Suite too small: ${count} usable cases ${why}; at least ${EVAL_RUN_LIMITS.gateMinCases} are needed for a verdict.`,
      );
    if (usable.length < EVAL_RUN_LIMITS.gateMinCases)
      throw tooSmall(
        usable.length,
        `for this agent${evidenceCases.length ? ` (${evidenceCases.length} evidence cases left out)` : ''}`,
      );
    const chosen = plan(usable, values);
    if (chosen.cases.length < EVAL_RUN_LIMITS.gateMinCases)
      throw tooSmall(chosen.cases.length, 'fit in the budget');
    const currentSha = sha256(config.prompt);
    const ids = chosen.cases.map((item) => item.id);
    const reviewer = reviewerFor(projectId);
    const notes = store.orchestration.projectSettings(projectId).workers;
    // Everything a baseline arm depends on besides its text, so a changed model, reviewer, note
    // or case does not reuse an older arm.
    const fingerprint = sha256(
      JSON.stringify({
        agent: [config.id, config.sha256, config.runtime, config.model, config.effort],
        reviewer: reviewer && [
          reviewer.id,
          reviewer.sha256,
          reviewer.runtime,
          reviewer.model,
          reviewer.effort,
        ],
        notes: notes
          .filter((member) => [config.id, reviewer?.id].includes(member.configId))
          .map((member) => [member.configId, member.note]),
        cases: chosen.cases
          .map((item) => [
            item.id,
            item.baseRef,
            item.baseRevision,
            item.baseSubdir,
            item.prompt,
            item.criteria,
            item.checkCommand,
            item.paths,
            item.setupCommand,
          ])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      }),
    );
    const reusable =
      store.evals
        .runs(projectId, 1000)
        .find(
          (run) =>
            run.role === 'baseline' &&
            run.status === 'done' &&
            run.subject?.kind === 'agent' &&
            run.subject.targetId === config.id &&
            run.subject.textSha256 === currentSha &&
            run.subject.newText === null &&
            run.subject.fingerprint === fingerprint &&
            run.k === chosen.k &&
            sameSet(run.caseIds, ids) &&
            baselineUsable(run),
        ) ?? null;
    return {
      proposal,
      config,
      replacement,
      candidateText,
      currentSha,
      chosen,
      reusable,
      evidenceCases,
      unscored,
      fingerprint,
    };
  }

  /** Estimate for the gate, shown before it starts. */
  function gateEstimate(projectId: string, proposalId: string, input: unknown) {
    const planned = gatePlan(projectId, proposalId, input);
    return {
      estimate: planned.chosen.estimate,
      /** The baseline arm is reused, so only the candidate arm costs tokens. */
      baselineReused: !!planned.reusable,
      k: planned.chosen.k,
      budget: planned.chosen.budget,
      cases: planned.chosen.cases.map((item) => ({
        id: item.id,
        title: item.title,
        kind: item.kind,
      })),
      evidenceCases: planned.evidenceCases.map((item) => ({ id: item.id, title: item.title })),
      /** Cases with no check command: not run in the gate and not counted. */
      unscoredCases: planned.unscored.map((item) => ({ id: item.id, title: item.title })),
    };
  }

  /** Starts the gate: the baseline (unless reused), then the candidate, in the background. */
  function startGate(projectId: string, proposalId: string, input: unknown) {
    requireAuto(projectId, 'The gate');
    requireIdle(projectId);
    const planned = gatePlan(projectId, proposalId, input);
    const { chosen, config } = planned;
    const caseIds = chosen.cases.map((item) => item.id);
    const estimate = {
      ...chosen.estimate,
      evidenceCaseIds: planned.evidenceCases.map((item) => item.id),
      replacement: planned.replacement,
    } as unknown as Record<string, unknown>;
    const make = (role: 'baseline' | 'candidate', subject: EvalSubject) =>
      store.evals.createRun({
        projectId,
        role,
        proposalId,
        subject,
        caseIds,
        k: chosen.k,
        budget: chosen.budget,
        estimate,
      });
    const baseline =
      planned.reusable ??
      make('baseline', {
        kind: 'agent',
        targetId: config.id,
        textSha256: planned.currentSha,
        newText: null,
        baseText: config.prompt,
        fingerprint: planned.fingerprint,
      });
    const candidate = make('candidate', {
      kind: 'agent',
      targetId: config.id,
      textSha256: sha256(planned.candidateText),
      newText: planned.candidateText,
    });
    store.orchestration.setProposalGate(projectId, proposalId, {
      baselineRunId: baseline.id,
      candidateRunId: candidate.id,
      verdict: null,
    });
    launch(planned.reusable ? [candidate.id] : [baseline.id, candidate.id], {
      projectId,
      id: proposalId,
    });
    return gateState(projectId, proposalId);
  }

  /** Stops a proposal's gate runs still in flight; called when the person accepts or rejects it. */
  function stopGate(projectId: string, proposalId: string) {
    const proposal = store.orchestration.reviewProposal(projectId, proposalId);
    for (const id of [proposal.gateBaselineRunId, proposal.gateCandidateRunId])
      if (id && store.evals.run(id).proposalId === proposalId) controllers.get(id)?.abort();
  }

  /** The gate of a proposal as the Needs you card shows it; null before Evaluate has run. */
  function gateState(projectId: string, proposalId: string) {
    const proposal = store.orchestration.reviewProposal(projectId, proposalId);
    if (!proposal.gateBaselineRunId || !proposal.gateCandidateRunId) return null;
    let baseline: EvalRun;
    let candidate: EvalRun;
    try {
      baseline = store.evals.run(proposal.gateBaselineRunId);
      candidate = store.evals.run(proposal.gateCandidateRunId);
    } catch {
      return null;
    }
    const meta = (candidate.estimate ?? {}) as { evidenceCaseIds?: string[]; replacement?: string };
    const title = (id: string) => {
      try {
        const item = store.evals.case(projectId, id);
        return { id, title: item.title, kind: item.kind, checked: !!item.checkCommand };
      } catch {
        return { id, title: id, kind: 'capability' as const, checked: true };
      }
    };
    const decision = isActive(baseline) || isActive(candidate) ? null : decide(baseline, candidate);
    return {
      verdict: proposal.gateVerdict,
      baseline,
      candidate,
      baselineReused: baseline.proposalId !== proposalId,
      baselineTrials: store.evals.trialSummaries(baseline.id),
      candidateTrials: store.evals.trialSummaries(candidate.id),
      cases: candidate.caseIds.map(title),
      evidenceCases: (meta.evidenceCaseIds ?? []).map(title),
      replacement: meta.replacement ?? null,
      decision,
      costNote: decision
        ? evalCostNote(
            baseline.inputTokens + baseline.outputTokens,
            candidate.inputTokens + candidate.outputTokens,
            decision.verdict,
          )
        : null,
      active: isActive(baseline) || isActive(candidate),
    };
  }

  return {
    capture,
    update,
    setStatus,
    validate,
    cases: (projectId: string) => store.evals.cases(projectId),
    case: (projectId: string, id: string) => store.evals.case(projectId, id),
    runTrial,
    estimate: preview,
    startRun,
    stopRun,
    resumeRun,
    deleteRun,
    runList,
    runView,
    trialView,
    gateEstimate,
    startGate,
    gateState,
    /** Resolves when the run's background work has ended; for tests and shutdown. */
    settled: (runId: string) => executions.get(runId) ?? Promise.resolve(),
    stopGate,
    cleanup,
    waitingOn: (sessionId: string) => waiting.has(sessionId),
    tools,
    turnEnded,
  };
}
export type Evals = ReturnType<typeof createEvals>;
