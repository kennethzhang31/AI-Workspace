import type {
  EvalCase,
  EvalCaseStatus,
  EvalRun,
  EvalRunInput,
  EvalSummary,
  EvalTrial,
  EvalTrialSummary,
} from '@ai-workspace/shared';
import { EVAL_RUN_LIMITS, isUnfinishedTrial } from '@ai-workspace/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { createApi, EvalCaseEdit, EvalPlan, EvalRunView as RunView } from './api';
import { Button } from './button';
import { Modal } from './modal';
import { relativeTime } from './project';

type Api = ReturnType<typeof createApi>;
const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : 'Request failed.');

const SOURCE_LABEL: Record<string, string> = {
  accepted: 'Accepted task',
  reported_failed: 'Reported failed',
  unreported: 'Ended without a report',
  revision_limit: 'Escalated',
  error: 'Failed',
  discarded: 'Discarded worktree',
};
const sourceLabel = (value: string | null) => (value ? (SOURCE_LABEL[value] ?? value) : 'Manual');

function validationLabel(evalCase: EvalCase) {
  const { validation } = evalCase;
  if (!validation) return 'Not validated';
  return validation.ok ? 'Validated' : 'Validate found problems';
}

/** One case's fields as plain text, so the editor can start from them and compare on save. */
const lines = (items: string[]) => items.join('\n');
const split = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** The cases of a project as a plain table; a row opens the editor. */
export function EvalCasesView({
  cases,
  selectedId,
  onSelect,
  latest = {},
  suggested = [],
  onGraduate,
  now = Date.now(),
}: {
  cases: EvalCase[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** The newest finished run's numbers per case, for the last-run column. */
  latest?: Record<string, { passed: number; k: number; passAtK: boolean; passPowK: boolean }>;
  /** Capability cases that passed every trial in three runs: offered, never moved on their own. */
  suggested?: string[];
  onGraduate?: (id: string) => void;
  now?: number;
}) {
  if (cases.length === 0)
    return (
      <p className="fine">
        No cases yet. Use Add to eval suite on a task in Outcomes to freeze it as a draft case.
      </p>
    );
  return (
    <div className="pt-outcomes-scroll">
      <table>
        <caption className="fine">Eval cases</caption>
        <thead>
          <tr>
            <th scope="col">Case</th>
            <th scope="col">Status</th>
            <th scope="col">Kind</th>
            <th scope="col">Source</th>
            <th scope="col">Validated</th>
            <th scope="col">Last run</th>
          </tr>
        </thead>
        <tbody>
          {cases.map((item) => (
            <tr key={item.id} aria-selected={item.id === selectedId}>
              <th scope="row">
                <button
                  type="button"
                  className="pt-eval-open"
                  aria-expanded={item.id === selectedId}
                  onClick={() => onSelect(item.id)}
                >
                  {item.title}
                </button>
              </th>
              <td>{item.status}</td>
              <td>{item.kind}</td>
              <td>
                {sourceLabel(item.sourceOutcome)} ·{' '}
                <time dateTime={item.createdAt}>{relativeTime(item.createdAt, now)}</time>
              </td>
              <td>
                {validationLabel(item)}
                {item.checkCommand ? '' : ' · model-graded only'}
              </td>
              <td>
                {latest[item.id]
                  ? `${latest[item.id]?.passed} of ${latest[item.id]?.k} passed · pass@k ${latest[item.id]?.passAtK ? 'yes' : 'no'} · pass^k ${latest[item.id]?.passPowK ? 'yes' : 'no'}`
                  : 'No run yet'}
                {suggested.includes(item.id) && (
                  <>
                    {' '}
                    <span className="fine">Passed every trial in three runs.</span>{' '}
                    <Button variant="secondary" onClick={() => onGraduate?.(item.id)}>
                      Move to regression
                    </Button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The side panel: edit a case, Validate it, and move it between draft, active and retired. */
export function EvalCaseEditor({
  evalCase,
  busy,
  error,
  onSave,
  onValidate,
  onStatus,
  onClose,
}: {
  evalCase: EvalCase;
  busy: boolean;
  error: string;
  onSave: (edit: EvalCaseEdit) => void;
  onValidate: () => void;
  onStatus: (status: EvalCaseStatus) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(evalCase.title);
  const [kind, setKind] = useState(evalCase.kind);
  const [prompt, setPrompt] = useState(evalCase.prompt);
  const [criteria, setCriteria] = useState(lines(evalCase.criteria));
  const [check, setCheck] = useState(evalCase.checkCommand ?? '');
  const [paths, setPaths] = useState(lines(evalCase.paths));
  const [setup, setSetup] = useState(evalCase.setupCommand);
  const [reference, setReference] = useState(evalCase.referenceRevision ?? '');
  const [notes, setNotes] = useState(evalCase.notes);
  const { validation } = evalCase;
  return (
    <aside className="pt-eval-editor" aria-label={`Eval case: ${evalCase.title}`}>
      <header className="section-title">
        <h3>{evalCase.title}</h3>
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </header>
      <p className="fine">
        {evalCase.status} · {sourceLabel(evalCase.sourceOutcome)} · base{' '}
        {evalCase.baseRevision.slice(0, 12)}
      </p>
      {evalCase.baseSource === 'worker_session' && (
        <p className="fine" role="note">
          Warning: this task's original base was not recorded, so the worker session's base was
          used. If a merge conflict was handed back, it may include an integration merge.
        </p>
      )}
      {!evalCase.checkCommand && (
        <p className="fine" role="note">
          No check command: this case is graded by the reviewer only.
        </p>
      )}
      <label className="pt-eval-field">
        Title
        <input value={title} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label className="pt-eval-field">
        Kind
        <select value={kind} onChange={(event) => setKind(event.target.value as EvalCase['kind'])}>
          <option value="capability">Capability (the agent failed it)</option>
          <option value="regression">Regression (it worked; keep it working)</option>
        </select>
      </label>
      <label className="pt-eval-field">
        Task
        <textarea value={prompt} rows={5} onChange={(event) => setPrompt(event.target.value)} />
      </label>
      <label className="pt-eval-field">
        Criteria, one per line
        <textarea value={criteria} rows={4} onChange={(event) => setCriteria(event.target.value)} />
      </label>
      <label className="pt-eval-field">
        Check command
        <input value={check} onChange={(event) => setCheck(event.target.value)} />
      </label>
      <label className="pt-eval-field">
        Paths the task may change, one per line
        <textarea value={paths} rows={2} onChange={(event) => setPaths(event.target.value)} />
      </label>
      <label className="pt-eval-field">
        Setup command
        <input value={setup} onChange={(event) => setSetup(event.target.value)} />
      </label>
      <label className="pt-eval-field">
        Reference revision (a commit that solves it, optional)
        <input value={reference} onChange={(event) => setReference(event.target.value)} />
      </label>
      <label className="pt-eval-field">
        Notes
        <textarea value={notes} rows={2} onChange={(event) => setNotes(event.target.value)} />
      </label>
      <div className="pt-memory-actions">
        <Button
          disabled={busy || !title.trim() || !prompt.trim() || split(criteria).length === 0}
          onClick={() =>
            onSave({
              title,
              kind,
              prompt,
              criteria: split(criteria),
              checkCommand: check.trim() || null,
              paths: split(paths),
              setupCommand: setup,
              referenceRevision: reference.trim() || null,
              notes,
            })
          }
        >
          Save
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onValidate}>
          Validate
        </Button>
        {evalCase.status === 'active' ? (
          <Button variant="secondary" disabled={busy} onClick={() => onStatus('retired')}>
            Retire
          </Button>
        ) : (
          <Button variant="secondary" disabled={busy} onClick={() => onStatus('active')}>
            Activate
          </Button>
        )}
        {evalCase.status !== 'active' && (!validation || !validation.ok) && (
          <p className="fine" role="note">
            {validation
              ? 'The last Validate found problems. You can still activate this case.'
              : 'This case has not been validated. You can still activate it.'}
          </p>
        )}
        {evalCase.status === 'retired' && (
          <Button variant="secondary" disabled={busy} onClick={() => onStatus('draft')}>
            Back to draft
          </Button>
        )}
      </div>
      <p className="fine">
        Validate runs the check in a clean copy of the base and needs the team permission Auto. It
        uses no model. Save edits first: Validate reads the saved case.
      </p>
      {validation && (
        <div className="pt-eval-validation">
          <p>
            <strong>{validation.ok ? 'Validated' : 'Validation found problems'}</strong>{' '}
            <span className="fine">
              <time dateTime={validation.at}>{relativeTime(validation.at, Date.now())}</time>
            </span>
          </p>
          <p className="fine">
            {validation.baseFailed === null
              ? 'No check ran.'
              : validation.baseFailed
                ? 'The check fails on the base, as it should.'
                : 'The check passes on the base.'}
            {validation.referencePassed === null
              ? ''
              : validation.referencePassed
                ? ' It passes on the reference revision.'
                : ' It fails on the reference revision.'}
          </p>
          {validation.problems.map((problem) => (
            <p key={problem} className="fine error">
              {problem}
            </p>
          ))}
          <p className="fine">Activating is your call; a failed validation only warns.</p>
        </div>
      )}
      {error && (
        <p className="fine error" role="alert">
          {error}
        </p>
      )}
    </aside>
  );
}

const RUN_STATUS: Record<EvalRun['status'], string> = {
  queued: 'Queued',
  running: 'Running',
  done: 'Finished',
  stopped: 'Stopped',
  over_budget: 'Over budget',
  failed: 'Failed',
  interrupted: 'Interrupted',
};
export const isRunActive = (run: Pick<EvalRun, 'status'>) =>
  run.status === 'queued' || run.status === 'running';
const tokensOf = (run: Pick<EvalRun, 'inputTokens' | 'outputTokens'>) =>
  run.inputTokens + run.outputTokens;
export const formatTokens = (count: number) =>
  count >= 1_000_000
    ? `${(count / 1_000_000).toFixed(1)}M`
    : count >= 1000
      ? `${(count / 1000).toFixed(1)}k`
      : String(count);
export const formatDuration = (ms: number) => {
  const seconds = Math.round(ms / 1000);
  return seconds >= 60
    ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
    : `${seconds}s`;
};
const summaryOf = (run: EvalRun) => run.summary as unknown as EvalSummary | null;
/** "capability pass@k 3 of 5 · regression pass^k 4 of 4", the verdict line of a run. */
export function summaryLine(run: EvalRun): string {
  const summary = summaryOf(run);
  if (!summary?.capability) return '';
  const parts: string[] = [];
  if (summary.capability.cases)
    parts.push(`capability pass@k ${summary.capability.passAtK} of ${summary.capability.cases}`);
  if (summary.regression.cases)
    parts.push(`regression pass^k ${summary.regression.passPowK} of ${summary.regression.cases}`);
  if (summary.modelGraded.cases) parts.push(`${summary.modelGraded.cases} model-graded only`);
  return parts.join(' · ');
}

/** The estimate for a run and the budget fields; Start is disabled unless the permission is Auto. */
export function RunSuiteForm({
  plan,
  values,
  disabledReason,
  busy,
  error,
  onChange,
  onStart,
  onClose,
}: {
  plan: EvalPlan | null;
  values: EvalRunInput;
  disabledReason: string | null;
  busy: boolean;
  error: string;
  onChange: (values: EvalRunInput) => void;
  onStart: () => void;
  onClose: () => void;
}) {
  const number = (key: 'k' | 'maxCases' | 'maxTrials' | 'parallel', label: string, max: number) => (
    <label className="pt-eval-field">
      {label}
      <input
        type="number"
        min={1}
        max={max}
        value={values[key] ?? ''}
        onChange={(event) =>
          onChange({
            ...values,
            [key]: event.target.value ? Number(event.target.value) : undefined,
          })
        }
      />
    </label>
  );
  const estimate = plan?.estimate;
  return (
    <div className="pt-eval-run-form">
      <p>
        <strong>Estimate: </strong>
        {estimate
          ? `${estimate.cases} cases × ${plan?.k} trials = ${estimate.trials} trials, `
          : 'Loading the estimate… '}
        {estimate &&
          (estimate.tokens === null
            ? 'tokens unknown (the source tasks have no recorded usage).'
            : `about ${formatTokens(estimate.tokens)} tokens${estimate.unknownCases ? ` (${estimate.unknownCases} cases have no recorded usage and are not counted)` : ''}.`)}
      </p>
      <p className="fine">
        An estimate from the source tasks' recorded tokens times k. Each trial is a full agent
        session plus a reviewer, so real use can differ.
      </p>
      {number('k', 'Trials per case (k)', EVAL_RUN_LIMITS.maxK)}
      {number('maxCases', 'Most cases', 50)}
      {number('maxTrials', 'Most trials', EVAL_RUN_LIMITS.maxTrialsCeiling)}
      <label className="pt-eval-field">
        Token cap (soft, optional)
        <input
          type="number"
          min={1}
          value={values.maxTokens ?? ''}
          onChange={(event) =>
            onChange({
              ...values,
              maxTokens: event.target.value ? Number(event.target.value) : null,
            })
          }
        />
      </label>
      <p className="fine">
        The cap is soft: a trial under way is never cut, but no new trial starts once it is reached,
        and the run ends over budget.
      </p>
      {number('parallel', 'Trials at once', EVAL_RUN_LIMITS.maxParallel)}
      {disabledReason && (
        <p className="fine" role="note">
          {disabledReason}
        </p>
      )}
      {error && (
        <p className="fine error" role="alert">
          {error}
        </p>
      )}
      <div className="pt-memory-actions">
        <Button disabled={busy || !!disabledReason || !plan} onClick={onStart}>
          Start run
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** The project's runs: status, tokens and verdicts; a row opens the run view. */
export function EvalRunsView({
  runs,
  selectedId,
  onSelect,
  now = Date.now(),
}: {
  runs: EvalRun[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  now?: number;
}) {
  if (runs.length === 0) return <p className="fine">No runs yet.</p>;
  return (
    <div className="pt-outcomes-scroll">
      <table>
        <caption className="fine">Eval runs, newest first</caption>
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">Status</th>
            <th scope="col">Tokens</th>
            <th scope="col">Results</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run.id} aria-selected={run.id === selectedId}>
              <th scope="row">
                <button
                  type="button"
                  className="pt-eval-open"
                  aria-expanded={run.id === selectedId}
                  onClick={() => onSelect(run.id)}
                >
                  {run.role === 'manual' ? 'Manual run' : `Gate ${run.role}`}
                </button>{' '}
                <span className="fine">
                  <time dateTime={run.createdAt}>{relativeTime(run.createdAt, now)}</time>
                </span>
              </th>
              <td>{RUN_STATUS[run.status]}</td>
              <td>{formatTokens(tokensOf(run))}</td>
              <td>{summaryLine(run) || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TRIAL_LABEL = (trial: EvalTrialSummary | undefined) => {
  if (!trial) return 'not run';
  if (trial.status === 'tainted') return 'tainted';
  if (trial.status === 'error') return 'error';
  if (trial.status === 'skipped') return 'skipped';
  if (trial.status === 'stopped') return 'stopped';
  if (trial.status === 'queued' || trial.status === 'running') return 'running';
  return trial.passed === null ? 'ungraded' : trial.passed ? 'pass' : 'fail';
};
/** A session's transcript, in the app's own session view. */
export const transcriptHref = (projectId: string, sessionId: string) =>
  `/project/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;

/** The cases by trials grid, the totals line and the run's controls. */
export function EvalRunGrid({
  view,
  selected,
  onOpen,
  now = Date.now(),
}: {
  view: RunView;
  selected: string | null;
  onOpen: (trial: EvalTrialSummary) => void;
  now?: number;
}) {
  const { run } = view;
  const k = run.k;
  const finished = view.trials.filter((t) => !isUnfinishedTrial(t));
  return (
    <div className="pt-eval-run">
      <p>
        <strong>{RUN_STATUS[run.status]}</strong>{' '}
        <span className="fine">
          {run.startedAt ? (
            <time dateTime={run.startedAt}>{relativeTime(run.startedAt, now)}</time>
          ) : (
            'not started'
          )}
        </span>
      </p>
      <div className="pt-outcomes-scroll">
        <table className="pt-eval-grid">
          <caption className="fine">Cases by trials</caption>
          <thead>
            <tr>
              <th scope="col">Case</th>
              {Array.from({ length: k }, (_, index) => (
                <th key={`n${index + 1}`} scope="col">
                  Trial {index + 1}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.cases.map((item) => (
              <tr key={item.id}>
                <th scope="row">
                  {item.title} <span className="fine">{item.kind}</span>
                </th>
                {Array.from({ length: k }, (_, index) => {
                  const trial = view.trials.find((t) => t.caseId === item.id && t.n === index + 1);
                  const label = TRIAL_LABEL(trial);
                  return (
                    <td key={`n${index + 1}`}>
                      {trial && !['skipped', 'stopped'].includes(trial.status) ? (
                        <button
                          type="button"
                          className={`pt-eval-cell pt-eval-${label}`}
                          aria-expanded={selected === trial.id}
                          onClick={() => onOpen(trial)}
                        >
                          {label}
                        </button>
                      ) : (
                        <span className="fine">{label}</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="fine">
        {finished.length} of {run.caseIds.length * k} trials finished ·{' '}
        {formatTokens(tokensOf(run))} tokens · {formatDuration(run.wallMs)}
        {summaryLine(run) ? ` · ${summaryLine(run)}` : ''}
      </p>
      {summaryOf(run)?.error && (
        <p className="fine error" role="alert">
          {summaryOf(run)?.error}
        </p>
      )}
    </div>
  );
}

/** One trial: the transcript link, the diff, the check's tail and the reviewer's result. */
export function EvalTrialDrawer({
  trial,
  title,
  projectId,
  onClose,
}: {
  trial: EvalTrial;
  title: string;
  projectId: string;
  onClose: () => void;
}) {
  return (
    <aside className="pt-eval-editor" aria-label={`Trial ${trial.n}: ${title}`}>
      <header className="section-title">
        <h3>
          {title}, trial {trial.n}
        </h3>
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </header>
      <p className="fine">
        {TRIAL_LABEL(trial)} · {formatTokens(trial.inputTokens + trial.outputTokens)} tokens ·{' '}
        {formatDuration(trial.wallMs)} · {trial.approvalsDenied} approvals denied
      </p>
      {trial.sessionId ? (
        <p>
          <a href={transcriptHref(projectId, trial.sessionId)}>Read the transcript</a>
        </p>
      ) : (
        <p className="fine">The trial's session was deleted.</p>
      )}
      {trial.taint && (
        <p className="fine error" role="note">
          Tainted, left out of scoring: {trial.taint}
        </p>
      )}
      {trial.error && (
        <p className="fine error" role="alert">
          {trial.error}
        </p>
      )}
      <p className="fine">
        Check: {trial.checkPassed === null ? 'none' : trial.checkPassed ? 'passed' : 'failed'} ·
        scope:{' '}
        {trial.scopeOk === null
          ? 'unknown'
          : trial.scopeOk
            ? 'inside the case paths'
            : 'outside the case paths'}
      </p>
      <p className="fine">
        Reviewer:{' '}
        {trial.reviewer
          ? `${trial.reviewer}${trial.criteriaTotal !== null ? `, ${trial.criteriaMet} of ${trial.criteriaTotal} criteria met` : ''}`
          : 'did not run'}
      </p>
      {trial.checkOutput && (
        <>
          <h4>Check output (tail)</h4>
          <pre className="review-old">{trial.checkOutput}</pre>
        </>
      )}
      <h4>Diff</h4>
      <pre className="review-old">{trial.diff || '(no changes)'}</pre>
    </aside>
  );
}

/** One run: the grid, a trial drawer, and Stop, Resume and Delete as the run's state allows. */
export function EvalRunPanel({
  api,
  projectId,
  runId,
  onChanged,
}: {
  api: Api;
  projectId: string;
  runId: string;
  onChanged: () => void;
}) {
  const view = useQuery({
    queryKey: ['eval-run', projectId, runId],
    queryFn: ({ signal }) => api.evalRun(projectId, runId, signal),
    refetchInterval: (query) =>
      query.state.data && isRunActive(query.state.data.run) ? 2000 : false,
  });
  const [trialId, setTrialId] = useState<string | null>(null);
  const trial = useQuery({
    queryKey: ['eval-trial', projectId, runId, trialId],
    queryFn: ({ signal }) => api.evalTrial(projectId, runId, trialId as string, signal),
    enabled: !!trialId,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
      await view.refetch();
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  if (!view.data)
    return (
      <p className="fine" role={view.isError ? 'alert' : undefined}>
        {view.isError ? 'The run could not be loaded.' : 'Loading the run…'}
      </p>
    );
  const { run } = view.data;
  const titleOf = (id: string) => view.data?.cases.find((item) => item.id === id)?.title ?? id;
  return (
    <div>
      <EvalRunGrid view={view.data} selected={trialId} onOpen={(item) => setTrialId(item.id)} />
      <div className="pt-memory-actions">
        {isRunActive(run) && (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => void act(() => api.stopEvalRun(projectId, run.id))}
          >
            Stop
          </Button>
        )}
        {!isRunActive(run) &&
          !run.proposalId &&
          run.status !== 'done' &&
          run.status !== 'over_budget' && (
            <Button
              disabled={busy}
              onClick={() => void act(() => api.resumeEvalRun(projectId, run.id))}
            >
              Resume
            </Button>
          )}
        {!isRunActive(run) && (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => void act(() => api.deleteEvalRun(projectId, run.id))}
          >
            Delete run
          </Button>
        )}
      </div>
      {error && (
        <p className="fine error" role="alert">
          {error}
        </p>
      )}
      {trialId && trial.data && (
        <EvalTrialDrawer
          trial={trial.data.trial}
          title={titleOf(trial.data.trial.caseId)}
          projectId={projectId}
          onClose={() => setTrialId(null)}
        />
      )}
    </div>
  );
}

/** The Evals section of the Team page: cases, the run dialog, the run list and the run view. */
export function EvalsSection({
  api,
  projectId,
  permission = 'ask',
}: {
  api: Api;
  projectId: string;
  /** The team permission; a run needs Auto. */
  permission?: 'ask' | 'auto';
}) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['eval-cases', projectId],
    queryFn: ({ signal }) => api.evalCases(projectId, signal),
  });
  const runsQuery = useQuery({
    queryKey: ['eval-runs', projectId],
    queryFn: ({ signal }) => api.evalRuns(projectId, signal),
    refetchInterval: (q) => (q.state.data?.runs.some(isRunActive) ? 2000 : false),
  });
  const [selected, setSelected] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [dialog, setDialog] = useState(false);
  const [values, setValues] = useState<EvalRunInput>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cases = query.data?.cases ?? [];
  const runs = runsQuery.data?.runs ?? [];
  const current = cases.find((item) => item.id === selected) ?? null;
  const active = runs.some(isRunActive);
  const refreshRuns = () => client.invalidateQueries({ queryKey: ['eval-runs', projectId] });
  // The estimate is asked for once typing in the budget fields pauses.
  const valuesKey = JSON.stringify(values);
  const [settled, setSettled] = useState(valuesKey);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(valuesKey), 400);
    return () => clearTimeout(timer);
  }, [valuesKey]);
  const plan = useQuery({
    queryKey: ['eval-plan', projectId, dialog, settled],
    queryFn: () => api.estimateEvalRun(projectId, JSON.parse(settled) as EvalRunInput),
    enabled: dialog,
    staleTime: 30_000,
    retry: false,
  });
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
      await client.invalidateQueries({ queryKey: ['eval-cases', projectId] });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const latest: Record<string, { passed: number; k: number; passAtK: boolean; passPowK: boolean }> =
    {};
  // Newest finished run that read the current files, by case.
  for (const run of [...runs].reverse()) {
    const summary = summaryOf(run);
    if (run.status !== 'done' || !summary?.cases || run.subject?.newText != null) continue;
    for (const metric of summary.cases)
      latest[metric.caseId] = {
        passed: metric.passed,
        k: summary.k,
        passAtK: metric.passAtK,
        passPowK: metric.passPowK,
      };
  }
  const disabledReason =
    permission !== 'auto'
      ? 'Runs and checks execute without asking, so the team permission must be Auto first.'
      : active
        ? 'Another eval run is already running for this project.'
        : null;
  const activeCount = cases.filter((item) => item.status === 'active').length;
  return (
    <section className="pt-memory pt-outcomes pt-evals" aria-labelledby="pt-evals-heading">
      <header className="section-title">
        <h2 id="pt-evals-heading">Evals</h2>
        <span className="fine">{activeCount} active</span>
      </header>
      <p className="fine">
        Cases are tasks from this project's own history, frozen so an agent can be tested on them in
        a clean copy. A run uses model quota, so it starts only when you start it.
      </p>
      {query.data ? (
        <EvalCasesView
          cases={cases}
          selectedId={selected}
          onSelect={setSelected}
          latest={latest}
          suggested={runsQuery.data?.graduations ?? []}
          onGraduate={(id) =>
            void act(() => api.updateEvalCase(projectId, id, { kind: 'regression' }))
          }
        />
      ) : (
        <p className="fine" role={query.isError ? 'alert' : undefined}>
          {query.isError ? 'Eval cases could not be loaded.' : 'Loading eval cases…'}
        </p>
      )}
      {current && (
        <EvalCaseEditor
          key={`${current.id}:${current.updatedAt}`}
          evalCase={current}
          busy={busy}
          error={error}
          onClose={() => setSelected(null)}
          onSave={(edit) => void act(() => api.updateEvalCase(projectId, current.id, edit))}
          onValidate={() => void act(() => api.validateEvalCase(projectId, current.id))}
          onStatus={(status) =>
            void act(() => api.setEvalCaseStatus(projectId, current.id, status))
          }
        />
      )}
      {!current && error && (
        <p className="fine error" role="alert">
          {error}
        </p>
      )}
      <div className="pt-memory-actions">
        <Button
          disabled={activeCount === 0 || permission !== 'auto' || active}
          onClick={() => {
            setError('');
            setDialog(true);
          }}
        >
          Run suite
        </Button>
        {activeCount === 0 && <span className="fine">Activate at least one case first.</span>}
        {activeCount > 0 && disabledReason && <span className="fine">{disabledReason}</span>}
      </div>
      <Modal
        title="Run suite"
        id="pt-run-suite"
        open={dialog}
        pending={busy}
        onClose={() => setDialog(false)}
      >
        <RunSuiteForm
          plan={plan.data ?? null}
          values={values}
          disabledReason={disabledReason}
          busy={busy}
          error={plan.isError ? errorText(plan.error) : error}
          onChange={setValues}
          onClose={() => setDialog(false)}
          onStart={() =>
            void (async () => {
              setBusy(true);
              setError('');
              try {
                const { run } = await api.startEvalRun(projectId, values);
                setDialog(false);
                setRunId(run.id);
                await refreshRuns();
              } catch (cause) {
                setError(errorText(cause));
              } finally {
                setBusy(false);
              }
            })()
          }
        />
      </Modal>
      <h3>Runs</h3>
      {runsQuery.data ? (
        <EvalRunsView runs={runs} selectedId={runId} onSelect={setRunId} />
      ) : (
        <p className="fine" role={runsQuery.isError ? 'alert' : undefined}>
          {runsQuery.isError ? 'Eval runs could not be loaded.' : 'Loading runs…'}
        </p>
      )}
      {runId && (
        <EvalRunPanel
          key={runId}
          api={api}
          projectId={projectId}
          runId={runId}
          onChanged={() => void refreshRuns()}
        />
      )}
    </section>
  );
}
