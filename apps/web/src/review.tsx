import type {
  AgentListing,
  AgentRuntime,
  NeedsYouItem,
  ProjectAgentSettings,
  ProjectMemory,
  ReviewPass,
  ReviewProposal,
} from '@ai-workspace/shared';
import { type EvalSummary, isUnfinishedTrial, ORCHESTRATION_LIMITS } from '@ai-workspace/shared';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { AgentGlyph, runtimeLabel } from './agent';
import type { createApi, EvalGatePlan, EvalGateState } from './api';
import { Button } from './button';
import { formatDuration, formatTokens, transcriptHref } from './evals';
import { type ModelChoice, savedCoordinator } from './orchestration';
import { relativeTime } from './project';

type Api = ReturnType<typeof createApi>;
type ReviewItem = Extract<NeedsYouItem, { kind: 'review' }>;
const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : 'Request failed.');

/** Runs one request at a time for a card: pending while it runs, its failure kept as text. */
function useAction() {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const act = async (action: () => Promise<unknown>) => {
    setPending(true);
    setError('');
    try {
      await action();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  };
  return { error, pending, act };
}

/** A note a coordinator or a review pass proposed for project memory: approve as is or edited, or reject. */
export function MemoryProposal({
  api,
  memory,
  onDone,
  title = 'The coordinator proposes a project memory note',
}: {
  api: Api;
  memory: ProjectMemory;
  onDone: () => Promise<void>;
  title?: string;
}) {
  const [draft, setDraft] = useState(memory.body);
  const { error, pending, act: run } = useAction();
  const act = (action: () => Promise<unknown>) =>
    run(async () => {
      await action();
      await onDone();
    });
  return (
    <div className="needs-question">
      <AgentGlyph name="alert" />
      <div>
        <strong>{title}</strong>
        {memory.evidence.length > 0 && <Evidence ids={memory.evidence} />}
        <label className="fine">
          New coordinators on this project will read it. Edit before approving if needed.
          <textarea
            value={draft}
            rows={3}
            maxLength={ORCHESTRATION_LIMITS.memoryNoteChars}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        <div className="approval-actions">
          <Button
            disabled={pending || !draft.trim()}
            onClick={() => void act(() => api.saveMemory(memory.projectId, memory.id, draft))}
          >
            Approve
          </Button>
          <Button
            variant="secondary"
            disabled={pending}
            onClick={() => void act(() => api.rejectMemory(memory.projectId, memory.id))}
          >
            Reject
          </Button>
        </div>
        {error && (
          <p className="fine error" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

const KIND_TITLE: Record<ReviewProposal['kind'], string> = {
  memory_revise: 'Change a project memory note',
  memory_retire: 'Remove a project memory note',
  playbook: 'Edit the team playbook',
  agent: 'Edit an agent prompt',
};

/** Session or task IDs a proposal cites, shortened for reading. */
function Evidence({ ids }: { ids: string[] }) {
  return (
    <p className="fine">
      Evidence:{' '}
      {ids.map((id) => (
        <span key={id} className="mono" title={id}>
          {id.slice(0, 8)}{' '}
        </span>
      ))}
    </p>
  );
}

/**
 * What to confirm before accepting an agent proposal: a `worse` or `inconclusive` gate verdict,
 * or none at all. Other kinds are accepted as before. Null means no confirmation is needed.
 */
export function acceptWarning(
  proposal: Pick<ReviewProposal, 'kind' | 'gateVerdict'>,
  /** The replacement as edited, and the one the gate evaluated; a verdict for other text is absent. */
  edit?: { draft: string; evaluated: string | null },
): string | null {
  if (proposal.kind !== 'agent') return null;
  const stale = !!edit && edit.evaluated !== null && edit.evaluated !== edit.draft;
  switch (stale ? null : proposal.gateVerdict) {
    case 'worse':
      return 'The evaluation found this change worse than the current prompt. Accept it anyway?';
    case 'inconclusive':
      return 'The evaluation was inconclusive, so there is no evidence this change helps. Accept it anyway?';
    case 'better':
    case 'same':
      return null;
    default:
      return 'This change has not been evaluated. Accept it anyway?';
  }
}

/**
 * One change a review pass proposes, as old text then new. Accepting writes it (the replacement
 * may be edited first); rejecting changes nothing. A target that moved since goes stale.
 */
export function ProposalCard({
  proposal,
  onAccept,
  onReject,
  gate,
}: {
  proposal: ReviewProposal;
  onAccept: (newText: string | undefined) => Promise<void>;
  onReject: () => Promise<void>;
  /** The eval gate for an agent proposal; it gets the replacement text as it is being edited. */
  gate?: (draft: string, evaluated: (replacement: string | null) => void) => ReactNode;
}) {
  const [draft, setDraft] = useState(proposal.newText ?? '');
  const [confirming, setConfirming] = useState(false);
  const { error, pending, act } = useAction();
  const retire = proposal.newText === null;
  const [evaluated, setEvaluated] = useState<string | null>(null);
  const warning = acceptWarning(proposal, { draft, evaluated });
  const accept = () =>
    act(() => onAccept(retire || draft === proposal.newText ? undefined : draft));
  return (
    <div className="review-proposal">
      <strong>{KIND_TITLE[proposal.kind]}</strong>
      {proposal.kind === 'agent' && <p className="fine">Agent {proposal.targetId}</p>}
      <p className="fine">{proposal.reason}</p>
      <div className="review-diff">
        <p className="fine">{retire ? 'Remove' : 'Replace'}</p>
        <pre className="review-old">{proposal.oldText}</pre>
        {!retire && (
          <label className="fine">
            With (edit before approving if needed)
            <textarea
              value={draft}
              rows={3}
              maxLength={ORCHESTRATION_LIMITS.improvementTextChars}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
        )}
      </div>
      <Evidence ids={proposal.evidence} />
      {proposal.kind === 'playbook' && (
        <p className="fine">Not gated: playbook proposals are not evaluated yet.</p>
      )}
      {gate?.(draft, setEvaluated)}
      {confirming && warning && (
        <div role="alert" className="review-confirm">
          <p>{warning}</p>
          <p className="fine">Accepting is your call; nothing blocks it.</p>
          <div className="approval-actions">
            <Button
              disabled={pending}
              onClick={() =>
                void accept().then(() => {
                  setConfirming(false);
                })
              }
            >
              Accept anyway
            </Button>
            <Button variant="secondary" disabled={pending} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {!confirming && (
        <div className="approval-actions">
          <Button
            disabled={pending || (!retire && !draft.trim())}
            onClick={() => (warning ? setConfirming(true) : void accept())}
          >
            {retire ? 'Remove note' : 'Approve'}
          </Button>
          <Button variant="secondary" disabled={pending} onClick={() => void act(onReject)}>
            Reject
          </Button>
        </div>
      )}
      {error && (
        <p className="fine error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// The eval gate on an agent proposal.

const VERDICT_TEXT: Record<NonNullable<EvalGateState['verdict']>, string> = {
  better: 'Better than the current prompt',
  same: 'About the same as the current prompt',
  worse: 'Worse than the current prompt',
  inconclusive: 'Inconclusive',
};
const summaryOf = (run: EvalGateState['baseline']) => run.summary as unknown as EvalSummary | null;
const finishedOf = (trials: EvalGateState['baselineTrials']) =>
  trials.filter((trial) => !isUnfinishedTrial(trial)).length;

/** What Evaluate would cost, shown before anything runs. */
export function GateEstimateView({
  plan,
  busy,
  onStart,
  onCancel,
}: {
  plan: EvalGatePlan;
  busy: boolean;
  onStart: () => void;
  onCancel: () => void;
}) {
  const { estimate } = plan;
  const arms = plan.baselineReused ? 1 : 2;
  return (
    <div className="review-gate">
      <p>
        <strong>Estimate: </strong>
        {estimate.cases} cases × {plan.k} trials per arm = {estimate.trials * arms} trials
        {estimate.tokens === null
          ? ', tokens unknown (the source tasks have no recorded usage).'
          : `, about ${formatTokens(estimate.tokens * arms)} tokens.`}
      </p>
      <p className="fine">
        {plan.baselineReused
          ? 'An earlier baseline run on the same cases, text and k is reused, so only the candidate runs.'
          : 'The current prompt runs first as the baseline, then the candidate.'}{' '}
        Each trial is a full agent session plus a reviewer.
        {!!plan.unscoredCases?.length &&
          ` ${plan.unscoredCases.length} cases have no check command and are not scored: ${plan.unscoredCases.map((item) => item.title).join(', ')}.`}
        {plan.evidenceCases.length > 0 &&
          ` ${plan.evidenceCases.length} cases the proposal cites as evidence are left out of the verdict: ${plan.evidenceCases.map((item) => item.title).join(', ')}.`}
      </p>
      <div className="approval-actions">
        <Button disabled={busy} onClick={onStart}>
          Start evaluation
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Progress of a running gate, with Stop. */
export function GateProgressView({
  gate,
  busy,
  onStop,
}: {
  gate: EvalGateState;
  busy: boolean;
  onStop: () => void;
}) {
  const planned = gate.candidate.caseIds.length * gate.candidate.k;
  return (
    <div className="review-gate">
      <output>
        Evaluating: baseline{' '}
        {gate.baselineReused ? 'reused' : `${finishedOf(gate.baselineTrials)} of ${planned} trials`}{' '}
        · candidate {finishedOf(gate.candidateTrials)} of {planned} trials
      </output>
      <div className="approval-actions">
        <Button variant="secondary" disabled={busy} onClick={onStop}>
          Stop
        </Button>
      </div>
    </div>
  );
}

/** Baseline against candidate: the numbers behind the verdict. */
export function GateComparisonView({ gate }: { gate: EvalGateState }) {
  const b = summaryOf(gate.baseline);
  const c = summaryOf(gate.candidate);
  const { decision } = gate;
  const projectId = gate.baseline.projectId;
  const title = (id: string) => gate.cases.find((item) => item.id === id)?.title ?? id;
  const passed = (summary: EvalSummary | null, id: string) =>
    summary?.cases.find((item) => item.caseId === id)?.passed ?? 0;
  const links = (trials: EvalGateState['baselineTrials'], id: string, label: string) =>
    trials
      .filter((trial) => trial.caseId === id && trial.sessionId)
      .map((trial) => (
        <a key={trial.id} href={transcriptHref(projectId, trial.sessionId as string)}>
          {label} trial {trial.n}
        </a>
      ));
  const flipped = (ids: string[]) =>
    ids.map((id) => (
      <li key={id}>
        {title(id)}: {passed(b, id)} → {passed(c, id)} of {gate.candidate.k} passed ·{' '}
        {links(gate.baselineTrials, id, 'baseline').map((link, index) => (
          <span key={link.key}>
            {index > 0 && ', '}
            {link}
          </span>
        ))}
        {' · '}
        {links(gate.candidateTrials, id, 'candidate').map((link, index) => (
          <span key={link.key}>
            {index > 0 && ', '}
            {link}
          </span>
        ))}
      </li>
    ));
  const row = (label: string, left: string, right: string) => (
    <tr>
      <th scope="row">{label}</th>
      <td>{left}</td>
      <td>{right}</td>
    </tr>
  );
  const group = (s: EvalSummary | null, key: 'capability' | 'regression') => {
    const value = s?.[key];
    return value ? { ...value } : null;
  };
  const cap = (s: EvalSummary | null) => group(s, 'capability');
  const reg = (s: EvalSummary | null) => group(s, 'regression');
  const modelGraded = Math.max(b?.modelGraded.cases ?? 0, c?.modelGraded.cases ?? 0);
  return (
    <div className="review-gate">
      <p>
        <strong>
          {gate.verdict ? VERDICT_TEXT[gate.verdict] : 'Evaluation ended without a verdict'}
        </strong>
      </p>
      {decision?.reasons.map((reason) => (
        <p key={reason} className="fine">
          {reason}
        </p>
      ))}
      <p className="fine">
        A directional signal, not a statistical test: a small suite and few trials per case are
        noisy.
        {gate.baselineReused ? ' The baseline run was reused.' : ''}
      </p>
      <table className="pt-eval-compare">
        <caption className="fine">Baseline against candidate, {gate.cases.length} cases</caption>
        <thead>
          <tr>
            <th scope="col">Measure</th>
            <th scope="col">Baseline</th>
            <th scope="col">Candidate</th>
          </tr>
        </thead>
        <tbody>
          {row(
            'Capability pass@k',
            `${cap(b)?.passAtK ?? 0} of ${cap(b)?.cases ?? 0} cases`,
            `${cap(c)?.passAtK ?? 0} of ${cap(c)?.cases ?? 0} cases`,
          )}
          {row(
            'Capability passed trials',
            `${cap(b)?.passedTrials ?? 0} of ${cap(b)?.scoredTrials ?? 0}`,
            `${cap(c)?.passedTrials ?? 0} of ${cap(c)?.scoredTrials ?? 0}`,
          )}
          {row(
            'Regression pass^k',
            `${reg(b)?.passPowK ?? 0} of ${reg(b)?.cases ?? 0} cases`,
            `${reg(c)?.passPowK ?? 0} of ${reg(c)?.cases ?? 0} cases`,
          )}
          {row(
            'Regression passed trials',
            `${reg(b)?.passedTrials ?? 0} of ${reg(b)?.scoredTrials ?? 0}`,
            `${reg(c)?.passedTrials ?? 0} of ${reg(c)?.scoredTrials ?? 0}`,
          )}
          {row(
            'Tokens',
            formatTokens(gate.baseline.inputTokens + gate.baseline.outputTokens),
            formatTokens(gate.candidate.inputTokens + gate.candidate.outputTokens),
          )}
          {row(
            'Wall time',
            formatDuration(gate.baseline.wallMs),
            formatDuration(gate.candidate.wallMs),
          )}
        </tbody>
      </table>
      {gate.costNote && <p className="fine">{gate.costNote}</p>}
      {decision && decision.improved.length > 0 && (
        <>
          <p className="fine">Cases that improved</p>
          <ul>{flipped(decision.improved)}</ul>
        </>
      )}
      {decision && decision.worsened.length > 0 && (
        <>
          <p className="fine">Cases that got worse</p>
          <ul>{flipped(decision.worsened)}</ul>
        </>
      )}
      {modelGraded > 0 && (
        <p className="fine">
          {modelGraded} model-graded only cases ran but do not count toward the verdict.
        </p>
      )}
      {gate.evidenceCases.length > 0 && (
        <p className="fine">
          Evidence cases, left out of the verdict because the proposal was written from them:{' '}
          {gate.evidenceCases.map((item) => item.title).join(', ')}.
        </p>
      )}
    </div>
  );
}

/** Evaluate on an agent proposal: estimate, progress, Stop and the comparison. */
export function ProposalGate({
  api,
  proposal,
  draft,
  onChanged,
  onEvaluated,
}: {
  api: Api;
  proposal: ReviewProposal;
  draft: string;
  onChanged: () => Promise<void>;
  /** The replacement the shown verdict was computed for, or null when there is none. */
  onEvaluated?: (replacement: string | null) => void;
}) {
  const query = useQuery({
    queryKey: ['proposal-gate', proposal.id],
    queryFn: ({ signal }) => api.proposalGate(proposal.projectId, proposal.id, signal),
    refetchInterval: (q) => (q.state.data?.gate?.active ? 2000 : false),
  });
  const [plan, setPlan] = useState<EvalGatePlan | null>(null);
  const { error, pending, act } = useAction();
  const gate = query.data?.gate ?? null;
  // When a running gate ends, the verdict is on the proposal: refresh the list it came from.
  const wasActive = useRef(false);
  useEffect(() => {
    if (wasActive.current && gate && !gate.active) void onChanged();
    wasActive.current = !!gate?.active;
  }, [gate, onChanged]);
  const evaluatedText = gate?.replacement ?? null;
  useEffect(() => onEvaluated?.(evaluatedText), [evaluatedText, onEvaluated]);
  const edit = draft !== proposal.newText ? { newText: draft } : {};
  if (gate?.active)
    return (
      <GateProgressView
        gate={gate}
        busy={pending}
        onStop={() =>
          void act(async () => {
            await api.stopEvalRun(
              proposal.projectId,
              gate.baseline.status === 'queued' || gate.baseline.status === 'running'
                ? gate.baseline.id
                : gate.candidate.id,
            );
            await query.refetch();
          })
        }
      />
    );
  return (
    <div>
      {gate && <GateComparisonView gate={gate} />}
      {gate?.replacement != null && gate.replacement !== draft && (
        <p className="fine" role="note">
          You edited the replacement after it was evaluated; the result above is for the earlier
          text.
        </p>
      )}
      {plan ? (
        <GateEstimateView
          plan={plan}
          busy={pending}
          onCancel={() => setPlan(null)}
          onStart={() =>
            void act(async () => {
              await api.startGate(proposal.projectId, proposal.id, edit);
              setPlan(null);
              await query.refetch();
            })
          }
        />
      ) : (
        <div className="approval-actions">
          <Button
            variant="secondary"
            disabled={pending || !draft.trim()}
            onClick={() =>
              void act(async () =>
                setPlan(await api.estimateGate(proposal.projectId, proposal.id, edit)),
              )
            }
          >
            {gate ? 'Evaluate again' : 'Evaluate'}
          </Button>
        </div>
      )}
      {!gate && !plan && (
        <p className="fine">
          Not evaluated. Evaluate replays this agent's own cases with and without the change; it
          uses model quota and the team permission must be Auto.
        </p>
      )}
      {error && (
        <p className="fine error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

const PASS_STATUS: Record<ReviewPass['status'], string> = {
  running: 'Running',
  done: 'Finished',
  failed: 'Failed',
  cancelled: 'Stopped',
};

/** What one review pass left for the person, each change decided on its own. */
export function ReviewItemView({
  item,
  memoryCard,
  onAccept,
  onReject,
  gateFor,
}: {
  item: ReviewItem;
  /** The gate widget of an agent proposal; it gets the replacement as the person has edited it. */
  gateFor?: (
    proposal: ReviewProposal,
    draft: string,
    evaluated: (replacement: string | null) => void,
  ) => ReactNode;
  /** Renders one pending memory addition, which the ordinary memory routes decide. */
  memoryCard: (memory: ProjectMemory) => React.ReactNode;
  onAccept: (proposal: ReviewProposal, newText: string | undefined) => Promise<void>;
  onReject: (proposal: ReviewProposal) => Promise<void>;
}) {
  const { pass } = item;
  return (
    <div className="needs-question review-item">
      <AgentGlyph name="alert" />
      <div>
        <strong>
          A review of recent sessions proposes {item.proposals.length + item.memories.length}{' '}
          {item.proposals.length + item.memories.length === 1 ? 'change' : 'changes'}
        </strong>
        <p className="fine">
          {PASS_STATUS[pass.status]} · {runtimeLabel(pass.runtime)}
          {pass.model ? ` · ${pass.model}` : ''}
          {pass.error ? ` · ${pass.error}` : ''}
        </p>
        {pass.summary && <p>{pass.summary}</p>}
        <p className="fine">Nothing is applied until you approve it. Each change stands alone.</p>
        {item.proposals.map((proposal) => (
          <ProposalCard
            key={proposal.id}
            proposal={proposal}
            onAccept={(newText) => onAccept(proposal, newText)}
            onReject={() => onReject(proposal)}
            gate={gateFor && ((draft, evaluated) => gateFor(proposal, draft, evaluated))}
          />
        ))}
        {item.memories.map((memory) => (
          <div key={memory.id} className="review-proposal">
            {memoryCard(memory)}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Accepts a proposal, then refreshes the list. A refusal (a stale target is a 409) is thrown to
 * the card without a refresh, so its message stays on screen instead of vanishing with the card.
 */
export async function acceptProposal(
  api: Pick<Api, 'acceptProposal'>,
  proposal: ReviewProposal,
  newText: string | undefined,
  onDone: () => Promise<void>,
) {
  await api.acceptProposal(proposal.projectId, proposal.id, newText);
  await onDone();
}

/** The Needs you item for a review pass, wired to the engine. */
export function ReviewNeeds({
  api,
  item,
  onDone,
}: {
  api: Api;
  item: ReviewItem;
  onDone: () => Promise<void>;
}) {
  return (
    <ReviewItemView
      item={item}
      memoryCard={(memory) => (
        <MemoryProposal
          api={api}
          memory={memory}
          onDone={onDone}
          title="A review proposes a new project memory note"
        />
      )}
      gateFor={(proposal, draft, evaluated) =>
        proposal.kind === 'agent' ? (
          <ProposalGate
            api={api}
            proposal={proposal}
            draft={draft}
            onChanged={onDone}
            onEvaluated={evaluated}
          />
        ) : null
      }
      onAccept={(proposal, newText) => acceptProposal(api, proposal, newText, onDone)}
      onReject={async (proposal) => {
        await api.rejectProposal(proposal.projectId, proposal.id);
        await onDone();
      }}
    />
  );
}

/** The runtime, model and effort a pass starts with: the composer's last pick, else the team's. */
export function reviewChoice(
  settings: Pick<
    ProjectAgentSettings,
    'defaultWorkerConfigId' | 'reviewRuntime' | 'reviewModel' | 'reviewEffort'
  >,
  agents: AgentListing[],
): ModelChoice {
  const saved = savedCoordinator();
  if (saved) return saved;
  const team = agents.find((agent) => agent.id === settings.defaultWorkerConfigId);
  if (team) return { runtime: team.runtime, model: team.model, effort: team.effort };
  return { runtime: 'claude', model: '', effort: '' };
}

/** The Review recent sessions button, the latest pass's status and the nightly toggle. */
export function ReviewControlsView({
  choice,
  latest,
  schedule,
  scheduledOn,
  busy,
  error,
  now,
  onStart,
  onCancel,
  onSchedule,
}: {
  choice: ModelChoice;
  latest: ReviewPass | null;
  schedule: 'off' | 'nightly';
  scheduledOn: ModelChoice | null;
  busy: boolean;
  error: string;
  now: number;
  onStart: () => void;
  onCancel: () => void;
  onSchedule: (on: boolean) => void;
}) {
  const running = latest?.status === 'running';
  return (
    <div className="pt-review">
      <h3>Review recent sessions</h3>
      <p className="fine">
        An agent reads the outcomes and transcripts since the last review and proposes changes to
        these notes, the playbook and the agents. You approve each one in Needs you.{' '}
        {choice.runtime === 'codex'
          ? 'Codex keeps a read-only shell it cannot give up, so this agent can read files on this computer; it has no network, MCP servers or web search and cannot write.'
          : `On ${runtimeLabel(choice.runtime)} it has only the review tools: no repository, files, shell or MCP servers.`}
      </p>
      <div className="pt-memory-actions">
        <Button disabled={busy || running} onClick={onStart}>
          Review recent sessions
        </Button>
        {running && (
          <Button variant="secondary" disabled={busy} onClick={onCancel}>
            Stop
          </Button>
        )}
      </div>
      <p className="fine">
        Runs on {runtimeLabel(choice.runtime)} · {choice.model || 'default model'}
        {choice.effort ? ` · ${choice.effort}` : ''}
      </p>
      {latest && (
        <output className="fine">
          Latest pass: {PASS_STATUS[latest.status].toLowerCase()}{' '}
          {relativeTime(latest.endedAt ?? latest.startedAt, now)}
          {latest.origin === 'scheduled' ? ' (scheduled)' : ''}
          {latest.status === 'failed' && latest.error ? `: ${latest.error}` : ''}
          {latest.status === 'done' && latest.summary ? `: ${latest.summary}` : ''}
        </output>
      )}
      <label className="pt-review-schedule">
        <input
          type="checkbox"
          checked={schedule === 'nightly'}
          disabled={busy}
          onChange={(event) => onSchedule(event.target.checked)}
        />{' '}
        Review automatically each night when there is something new
      </label>
      {schedule === 'nightly' && scheduledOn && (
        <p className="fine">
          Nightly passes run on {runtimeLabel(scheduledOn.runtime)} ·{' '}
          {scheduledOn.model || 'default model'}
          {scheduledOn.effort ? ` · ${scheduledOn.effort}` : ''}. They only propose; nothing applies
          without you.
        </p>
      )}
      {error && (
        <p className="fine error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** Review controls for a project, wired to the engine. */
export function ReviewControls({
  api,
  projectId,
  settings,
  agents,
  onChange,
}: {
  api: Api;
  projectId: string;
  settings: ProjectAgentSettings;
  agents: AgentListing[];
  onChange: () => void;
}) {
  const passes = useQuery({
    queryKey: ['review-passes', projectId],
    queryFn: ({ signal }) => api.reviewPasses(projectId, signal),
    refetchInterval: (query) => (query.state.data?.passes[0]?.status === 'running' ? 2000 : false),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const choice = reviewChoice(settings, agents);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
      await passes.refetch();
      onChange();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const { projectId: _, updatedAt: __, ...current } = settings;
  return (
    <ReviewControlsView
      choice={choice}
      latest={passes.data?.passes[0] ?? null}
      schedule={settings.reviewSchedule}
      scheduledOn={
        settings.reviewRuntime
          ? {
              runtime: settings.reviewRuntime,
              model: settings.reviewModel,
              effort: settings.reviewEffort,
            }
          : null
      }
      busy={busy}
      error={error}
      now={Date.now()}
      onStart={() => void run(() => api.startReview(projectId, choice))}
      onCancel={() => {
        const running = passes.data?.passes[0];
        if (running) void run(() => api.cancelReview(projectId, running.id));
      }}
      onSchedule={(on) =>
        void run(() =>
          api.saveAgentSettings(
            projectId,
            on
              ? {
                  ...current,
                  reviewSchedule: 'nightly',
                  reviewRuntime: choice.runtime as AgentRuntime,
                  reviewModel: choice.model,
                  reviewEffort: choice.effort,
                }
              : { ...current, reviewSchedule: 'off' },
          ),
        )
      }
    />
  );
}
