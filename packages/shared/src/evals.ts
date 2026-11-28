import { z } from 'zod';
import { type AgentSnapshot, ORCHESTRATION_LIMITS } from './agent.js';

/** Eval suite limits: cases per project, and the stored bounds of a trial's evidence. */
export const EVAL_LIMITS = {
  activeCases: 50,
  titleChars: 120,
  notesChars: 4000,
  diffBytes: 64 * 1024,
  outputChars: 4000,
} as const;

/** A `task` case replays one worker task; a `session` case (M11) replays a whole session. */
export type EvalLevel = 'task' | 'session';
/** A capability case is one the agent failed; a regression case is one that worked. */
export type EvalKind = 'capability' | 'regression';
export type EvalCaseStatus = 'draft' | 'active' | 'retired';
/** Where the frozen base commit came from; `worker_session` is the weaker fallback. */
export type EvalBaseSource = 'first_attempt' | 'worker_session';

/** The agent the source task ran, frozen for display. */
export interface EvalAgentSnapshot
  extends Pick<AgentSnapshot, 'configId' | 'name' | 'runtime' | 'model' | 'effort'> {
  role: string | null;
  /** The agent file's hash when the task ran. */
  sha256: string | null;
}

/** What Validate found. It is code only: nothing here used a model. */
export interface EvalValidation {
  at: string;
  /** The check failed on the base, as a useful case needs. Null when the case has no check. */
  baseFailed: boolean | null;
  baseOutput: string;
  /** Present when a reference revision was given: the check passed there. */
  referencePassed: boolean | null;
  referenceOutput: string;
  /** The project's setup command failed in the clean copy, so no check result is trustworthy. */
  setupFailed: boolean;
  /** Plain-language reasons the case is not usable as it stands; empty when it is. */
  problems: string[];
  ok: boolean;
}

export interface EvalCase {
  id: string;
  projectId: string;
  level: EvalLevel;
  kind: EvalKind;
  status: EvalCaseStatus;
  title: string;
  notes: string;
  sourceTaskId: string | null;
  sourceSessionId: string | null;
  /** The M9 outcome label of the source task, `accepted`, or `discarded`. */
  sourceOutcome: string | null;
  baseRevision: string;
  /** `refs/ai-workspace/evals/<id>` in the project repository; keeps the base reachable. */
  baseRef: string;
  /** The project's folder inside its repository, when it is attached to a subdirectory. */
  baseSubdir: string;
  baseSource: EvalBaseSource;
  prompt: string;
  criteria: string[];
  checkCommand: string | null;
  paths: string[];
  setupCommand: string;
  agent: EvalAgentSnapshot | null;
  /** A commit that solves the case, such as the person's own fix. */
  referenceRevision: string | null;
  validatedAt: string | null;
  validation: EvalValidation | null;
  createdAt: string;
  updatedAt: string;
}

/** Adds a case from an Outcomes row: one task, copied as it was. */
export const evalCaseCaptureInput = z
  .object({
    taskId: z.string().min(1).max(80),
    kind: z.enum(['capability', 'regression']).optional(),
  })
  .strict();
/** The person's edits; anything left out stays. `level` accepts only `task` for now. */
export const evalCaseUpdateInput = z
  .object({
    title: z.string().trim().min(1).max(EVAL_LIMITS.titleChars),
    notes: z.string().max(EVAL_LIMITS.notesChars),
    kind: z.enum(['capability', 'regression']),
    level: z.literal('task'),
    prompt: z.string().trim().min(1).max(ORCHESTRATION_LIMITS.specChars),
    criteria: z
      .array(z.string().trim().min(1).max(ORCHESTRATION_LIMITS.criterionChars))
      .min(1)
      .max(ORCHESTRATION_LIMITS.criteria),
    checkCommand: z.string().trim().max(ORCHESTRATION_LIMITS.checkChars).nullable(),
    paths: z.array(z.string().trim().min(1).max(1000)).max(ORCHESTRATION_LIMITS.paths),
    setupCommand: z.string().max(2000),
    referenceRevision: z
      .string()
      .trim()
      .regex(/^[0-9a-f]{7,64}$/)
      .nullable(),
  })
  .partial()
  .strict();
export const evalCaseStatusInput = z
  .object({ status: z.enum(['draft', 'active', 'retired']) })
  .strict();

export type EvalRunRole = 'baseline' | 'candidate' | 'manual';
export type EvalRunStatus =
  | 'queued'
  | 'running'
  | 'done'
  | 'stopped'
  | 'over_budget'
  | 'failed'
  | 'interrupted';
export type EvalTrialStatus =
  | 'queued'
  | 'running'
  | 'done'
  | 'error'
  | 'skipped'
  | 'tainted'
  /** Cut short by Stop: not a result, so Resume runs it again. */
  | 'stopped';
/** A trial without a result yet, or one that a Resume runs again. */
export const isUnfinishedTrial = (trial: { status: EvalTrialStatus }) =>
  ['queued', 'running', 'skipped', 'stopped'].includes(trial.status);

/** The text a run swaps in; null `newText` runs the current files. */
export interface EvalSubject {
  kind: 'agent' | 'playbook';
  targetId: string;
  textSha256: string;
  newText: string | null;
  /** A baseline arm's prompt body, frozen when the gate starts; the files are not read again. */
  baseText?: string;
  /**
   * What a baseline arm was run with besides the text: runtime, model, effort, the reviewer, the
   * team's worker note and the cases' frozen fields. Another run reuses it only when this matches.
   */
  fingerprint?: string;
}
export interface EvalBudget {
  maxCases: number;
  maxTrials: number;
  maxTokens: number | null;
  parallel: number;
}
export interface EvalRun {
  id: string;
  projectId: string;
  /** The hidden coordinator session that owns the run's tasks; null once deleted. */
  coordinatorSessionId: string | null;
  role: EvalRunRole;
  proposalId: string | null;
  subject: EvalSubject | null;
  caseIds: string[];
  k: number;
  budget: EvalBudget;
  estimate: Record<string, unknown> | null;
  status: EvalRunStatus;
  inputTokens: number;
  outputTokens: number;
  wallMs: number;
  summary: Record<string, unknown> | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
}
export type EvalReviewer = 'passed' | 'failed';
export interface EvalTrial {
  id: string;
  runId: string;
  caseId: string;
  /** 1 to k; unique with the run and case. */
  n: number;
  /** The trial's worker session, kept for its transcript; null once deleted. */
  sessionId: string | null;
  status: EvalTrialStatus;
  /** Null when the case has no check. */
  checkPassed: boolean | null;
  scopeOk: boolean | null;
  criteriaMet: number | null;
  criteriaTotal: number | null;
  reviewer: EvalReviewer | null;
  /** The code-graded result; for a case with no check, the reviewer's overall pass. */
  passed: boolean | null;
  approvalsDenied: number;
  /** Why the trial is `tainted`: what in the transcript reached outside the trial directory. */
  taint: string | null;
  diff: string;
  checkOutput: string;
  inputTokens: number;
  outputTokens: number;
  wallMs: number;
  error: string | null;
}

// Runs: budget, estimate, metrics and the gate's decision rule.

/** Defaults and limits for one run. `maxTokens` is a soft cap: it only stops new trials. */
export const EVAL_RUN_LIMITS = {
  maxCases: 20,
  k: 3,
  maxK: 10,
  maxTrials: 60,
  maxTrialsCeiling: 500,
  parallel: 1,
  maxParallel: 3,
  /** Runs kept per project; deleting a run deletes its sessions. */
  keepRuns: 10,
  /** The fewest cases a gate verdict is computed from. */
  gateMinCases: 8,
} as const;

/** Starts a manual run. Anything left out takes its default. */
export const evalRunInput = z
  .object({
    caseIds: z.array(z.string().min(1).max(80)).max(EVAL_LIMITS.activeCases),
    k: z.number().int().min(1).max(EVAL_RUN_LIMITS.maxK),
    maxCases: z.number().int().min(1).max(EVAL_LIMITS.activeCases),
    maxTrials: z.number().int().min(1).max(EVAL_RUN_LIMITS.maxTrialsCeiling),
    maxTokens: z.number().int().min(1).nullable(),
    parallel: z.number().int().min(1).max(EVAL_RUN_LIMITS.maxParallel),
  })
  .partial()
  .strict();
/** Evaluating a proposal: the budget, and the person's edit of the replacement when there is one. */
export const evalGateInput = evalRunInput
  .omit({ caseIds: true })
  .extend({ newText: z.string().trim().min(1).max(20000).optional() })
  .strict();
export type EvalRunInput = z.infer<typeof evalRunInput>;
export type EvalGateInput = z.infer<typeof evalGateInput>;

/** The estimate shown before a run: recorded tokens of the source tasks times `k`. */
export interface EvalEstimate {
  /** Cases the run would use, after the case and trial caps. */
  cases: number;
  trials: number;
  /** Null when no chosen case has a recorded token count: shown as unknown. */
  tokens: number | null;
  /** Cases whose source task has no recorded tokens, left out of `tokens`. */
  unknownCases: number;
}

export type EvalVerdict = 'better' | 'same' | 'worse' | 'inconclusive';

/** One case over the trials of one run. */
export interface EvalCaseMetric {
  caseId: string;
  kind: EvalKind;
  /** Graded by a check; a case with none is model-graded only and kept out of the split. */
  checked: boolean;
  /** Trials that count: done, with a grade. Errored and tainted trials do not. */
  scored: number;
  passed: number;
  errored: number;
  tainted: number;
  /** Trials not finished (queued, running or skipped). */
  unfinished: number;
  /** Any scored trial passed. */
  passAtK: boolean;
  /** All `k` trials passed. */
  passPowK: boolean;
}
export interface EvalGroupMetric {
  cases: number;
  /** Capability cases read on pass@k: the cases with any pass. */
  passAtK: number;
  /** Regression cases read on pass^k: the cases that passed every trial. */
  passPowK: number;
  passedTrials: number;
  scoredTrials: number;
}
export interface EvalSummary {
  k: number;
  cases: EvalCaseMetric[];
  capability: EvalGroupMetric;
  regression: EvalGroupMetric;
  /** Model-graded only cases: shown in a line of their own, never part of a verdict. */
  modelGraded: EvalGroupMetric;
  trials: {
    planned: number;
    finished: number;
    errored: number;
    tainted: number;
    passed: number;
  };
  /** Why the run failed, when it did. */
  error?: string;
}
/** A trial without its diff and check output, which are fetched one trial at a time. */
export type EvalTrialSummary = Omit<EvalTrial, 'diff' | 'checkOutput'>;

type TrialLike = Pick<EvalTrial, 'caseId' | 'status' | 'passed'>;
const emptyGroup = (): EvalGroupMetric => ({
  cases: 0,
  passAtK: 0,
  passPowK: 0,
  passedTrials: 0,
  scoredTrials: 0,
});

/**
 * Per-case and suite metrics of one run. pass@k: any scored trial passed. pass^k: every one of
 * the `k` trials passed, so a case with a trial missing or errored is not pass^k. Capability
 * cases are read on pass@k and passed trials, regression cases on pass^k.
 */
export function evalSummary(
  cases: { id: string; kind: EvalKind; checked: boolean }[],
  trials: TrialLike[],
  k: number,
): EvalSummary {
  const metrics = cases.map((item): EvalCaseMetric => {
    const own = trials.filter((trial) => trial.caseId === item.id);
    const scored = own.filter((trial) => trial.status === 'done' && trial.passed !== null);
    const passed = scored.filter((trial) => trial.passed).length;
    return {
      caseId: item.id,
      kind: item.kind,
      checked: item.checked,
      scored: scored.length,
      passed,
      errored: own.filter((trial) => trial.status === 'error').length,
      tainted: own.filter((trial) => trial.status === 'tainted').length,
      unfinished: Math.max(0, k - own.filter((trial) => !isUnfinishedTrial(trial)).length),
      passAtK: passed > 0,
      passPowK: passed === k,
    };
  });
  const group = (pick: (metric: EvalCaseMetric) => boolean) => {
    const total = emptyGroup();
    for (const metric of metrics.filter(pick)) {
      total.cases += 1;
      total.passAtK += metric.passAtK ? 1 : 0;
      total.passPowK += metric.passPowK ? 1 : 0;
      total.passedTrials += metric.passed;
      total.scoredTrials += metric.scored;
    }
    return total;
  };
  const finished = trials.filter((trial) => !isUnfinishedTrial(trial));
  return {
    k,
    cases: metrics,
    capability: group((m) => m.checked && m.kind === 'capability'),
    regression: group((m) => m.checked && m.kind === 'regression'),
    modelGraded: group((m) => !m.checked),
    trials: {
      planned: cases.length * k,
      finished: finished.length,
      errored: trials.filter((trial) => trial.status === 'error').length,
      tainted: trials.filter((trial) => trial.status === 'tainted').length,
      passed: metrics.reduce((sum, metric) => sum + metric.passed, 0),
    },
  };
}

/**
 * A capability case offered for `regression`: its latest three runs on the current files were
 * all done and it passed every trial in each. Only an offer; the person moves it.
 */
export function graduationCandidates(
  cases: Pick<EvalCase, 'id' | 'kind' | 'status'>[],
  runs: { status: EvalRunStatus; summary: EvalSummary | null }[],
): string[] {
  const done = runs.filter((run) => run.status === 'done' && run.summary);
  return cases
    .filter((item) => item.kind === 'capability' && item.status === 'active')
    .filter((item) => {
      // Only runs that included the case count: a run on other cases says nothing about it.
      const latest = done
        .filter((run) => run.summary?.cases.some((entry) => entry.caseId === item.id))
        .slice(0, 3);
      return (
        latest.length === 3 &&
        latest.every((run) => {
          const metric = run.summary?.cases.find((entry) => entry.caseId === item.id);
          return !!metric?.checked && metric.passPowK;
        })
      );
    })
    .map((item) => item.id);
}

export interface EvalGateDecision {
  verdict: EvalVerdict;
  /** Why, in plain words, with the numbers. */
  reasons: string[];
  capabilityGain: number;
  /** Net capability trials the candidate needed to gain for `better`. */
  gainNeeded: number;
  /** Regression cases whose passed count dropped by two or more. */
  regressionDrops: string[];
  improved: string[];
  worsened: string[];
  /** Share of planned trials finished, the lower of the two arms. */
  finishedShare: number;
}

const ENDED_CLEAN: EvalRunStatus[] = ['done'];

/**
 * The gate's decision rule, a directional signal and not a statistical test.
 * inconclusive: an arm did not end `done`, or over 20% of an arm's trials errored or were tainted.
 * worse: a regression case lost two or more passed trials, or capability cases lost two or more net.
 * better: not worse, capability cases gained at least max(2, 10% of their trials) net, and more
 * cases improved than worsened. same: everything else. Under 80% of trials finished is inconclusive.
 */
export function evalGateDecision(
  baseline: { status: EvalRunStatus; summary: EvalSummary },
  candidate: { status: EvalRunStatus; summary: EvalSummary },
): EvalGateDecision {
  const b = baseline.summary;
  const c = candidate.summary;
  const reasons: string[] = [];
  const share = (s: EvalSummary) => (s.trials.planned ? s.trials.finished / s.trials.planned : 0);
  const finishedShare = Math.min(share(b), share(c));
  const bad = (s: EvalSummary) => s.trials.errored + s.trials.tainted;
  const base = {
    capabilityGain: 0,
    gainNeeded: 0,
    regressionDrops: [] as string[],
    improved: [] as string[],
    worsened: [] as string[],
    finishedShare,
  };
  const incomplete = [baseline, candidate].filter((arm) => !ENDED_CLEAN.includes(arm.status));
  if (incomplete.length)
    reasons.push(
      `A run ended ${incomplete.map((arm) => arm.status.replace('_', ' ')).join(' and ')} instead of finishing.`,
    );
  for (const [name, s] of [
    ['baseline', b],
    ['candidate', c],
  ] as const)
    if (s.trials.planned && bad(s) / s.trials.planned > 0.2)
      reasons.push(
        `${bad(s)} of ${s.trials.planned} ${name} trials errored or were tainted, over 20%.`,
      );
  // Missing trials count as lost passes, so too few finished trials cannot support any verdict.
  if (!reasons.length && finishedShare < 0.8)
    reasons.push(
      `Only ${Math.round(finishedShare * 100)}% of trials finished; at least 80% is needed.`,
    );
  if (reasons.length) return { verdict: 'inconclusive', reasons, ...base };

  // Paired by case: only a checked case that is in both runs.
  const pairs = b.cases
    .filter((item) => item.checked)
    .flatMap((item) => {
      const other = c.cases.find((entry) => entry.caseId === item.caseId);
      return other ? [{ before: item, after: other }] : [];
    });
  const delta = (pair: (typeof pairs)[number]) => pair.after.passed - pair.before.passed;
  const drops = pairs
    .filter((pair) => pair.before.kind === 'regression' && delta(pair) <= -2)
    .map((pair) => pair.before.caseId);
  const capability = pairs.filter((pair) => pair.before.kind === 'capability');
  const capabilityGain = capability.reduce((sum, pair) => sum + delta(pair), 0);
  const capabilityTrials = capability.length * c.k;
  const gainNeeded = Math.max(2, capabilityTrials * 0.1);
  const improved = pairs.filter((pair) => delta(pair) > 0).map((pair) => pair.before.caseId);
  const worsened = pairs.filter((pair) => delta(pair) < 0).map((pair) => pair.before.caseId);
  const result = {
    capabilityGain,
    gainNeeded,
    regressionDrops: drops,
    improved,
    worsened,
    finishedShare,
  };
  if (drops.length)
    reasons.push(`${drops.length} regression case(s) lost two or more passed trials.`);
  if (capabilityGain <= -2)
    reasons.push(`Capability cases lost ${-capabilityGain} passed trials net.`);
  if (reasons.length) return { verdict: 'worse', reasons, ...result };
  if (capabilityGain >= gainNeeded && improved.length > worsened.length) {
    reasons.push(
      `Capability cases gained ${capabilityGain} passed trials net (needed ${gainNeeded}); ${improved.length} cases improved, ${worsened.length} got worse.`,
    );
    return { verdict: 'better', reasons, ...result };
  }
  reasons.push(
    `Capability cases changed by ${capabilityGain} passed trials net (needed ${gainNeeded} for better); no regression case lost two trials.`,
  );
  return { verdict: 'same', reasons, ...result };
}

/** A note when the candidate costs over 50% more tokens than the baseline with no gain. */
export function evalCostNote(
  baselineTokens: number,
  candidateTokens: number,
  verdict: EvalVerdict,
): string | null {
  if (verdict === 'better' || baselineTokens <= 0) return null;
  if (candidateTokens <= baselineTokens * 1.5) return null;
  const extra = Math.round((candidateTokens / baselineTokens - 1) * 100);
  return `The candidate used ${extra}% more tokens than the baseline without a clear gain.`;
}
