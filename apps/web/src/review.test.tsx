import type {
  AgentListing,
  NeedsYouItem,
  ProjectMemory,
  ReviewPass,
  ReviewProposal,
} from '@ai-workspace/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EvalGateState } from './api';
import {
  acceptProposal,
  acceptWarning,
  GateComparisonView,
  GateEstimateView,
  GateProgressView,
  ProposalCard,
  ReviewControlsView,
  ReviewItemView,
  reviewChoice,
} from './review';

const pass = (values: Partial<ReviewPass> = {}): ReviewPass => ({
  id: 'pass1',
  projectId: 'p1',
  sessionId: 'r1',
  runtime: 'claude',
  model: 'claude-sonnet-5-5',
  effort: 'high',
  status: 'done',
  origin: 'manual',
  since: null,
  summary: 'One note was wrong',
  error: null,
  startedAt: '2026-11-21T10:00:00.000Z',
  endedAt: '2026-11-21T10:05:00.000Z',
  ...values,
});
const proposal = (values: Partial<ReviewProposal>): ReviewProposal => ({
  id: 'pr1',
  projectId: 'p1',
  reviewPassId: 'pass1',
  kind: 'memory_revise',
  targetId: 'n1',
  oldText: 'The changelog lives in docs/CHANGELOG.md',
  newText: 'The changelog lives at the repository root',
  reason: 'The session wrote CHANGELOG.md at the root',
  evidence: ['1234567890abcdef'],
  status: 'pending',
  createdAt: '2026-11-21T10:04:00.000Z',
  decidedAt: null,
  gateBaselineRunId: null,
  gateCandidateRunId: null,
  gateVerdict: null,
  ...values,
});
const memory = (values: Partial<ProjectMemory> = {}): ProjectMemory => ({
  id: 'm1',
  projectId: 'p1',
  body: 'Tasks with evidence pass review first time',
  status: 'pending',
  sessionId: 'r1',
  reviewPassId: 'pass1',
  evidence: ['abcdef1234567890'],
  createdAt: '2026-11-21T10:04:00.000Z',
  updatedAt: '2026-11-21T10:04:00.000Z',
  ...values,
});
const item = (values: Partial<Extract<NeedsYouItem, { kind: 'review' }>> = {}) =>
  ({
    kind: 'review',
    sessionId: 'r1',
    sessionTitle: 'Review pass',
    pass: pass(),
    proposals: [proposal({})],
    memories: [memory()],
    ...values,
  }) as Extract<NeedsYouItem, { kind: 'review' }>;
const render = (value: Extract<NeedsYouItem, { kind: 'review' }>) =>
  renderToStaticMarkup(
    <ReviewItemView
      item={value}
      memoryCard={(note) => <p>NEW NOTE: {note.body}</p>}
      onAccept={async () => {}}
      onReject={async () => {}}
    />,
  );

describe('the review Needs you item', () => {
  it('groups a pass: old to new text, the reason, evidence IDs and the pending additions', () => {
    const html = render(item());
    expect(html).toContain('proposes 2 changes');
    expect(html).toContain('One note was wrong');
    expect(html).toContain('Change a project memory note');
    expect(html).toContain('The changelog lives in docs/CHANGELOG.md');
    expect(html).toContain('The changelog lives at the repository root');
    expect(html).toContain('The session wrote CHANGELOG.md at the root');
    // Evidence is shown short, with the full ID on hover.
    expect(html).toContain('12345678');
    expect(html).toContain('title="1234567890abcdef"');
    expect(html).toContain('NEW NOTE: Tasks with evidence pass review first time');
    expect(html).toContain('Nothing is applied until you approve it');
    expect(html.match(/>Approve</g)).toHaveLength(1);
    expect(html.match(/>Reject</g)).toHaveLength(1);
  });

  it('shows a retirement without a replacement box, and agent and playbook edits by kind', () => {
    const html = render(
      item({
        proposals: [
          proposal({ kind: 'memory_retire', newText: null }),
          proposal({ id: 'pr2', kind: 'playbook', targetId: 'team:t1' }),
          proposal({ id: 'pr3', kind: 'agent', targetId: 'builder' }),
        ],
        memories: [],
      }),
    );
    expect(html).toContain('Remove a project memory note');
    expect(html).toContain('Remove note');
    expect(html).toContain('Edit the team playbook');
    expect(html).toContain('Edit an agent prompt');
    expect(html).toContain('Agent builder');
    // Only the two edits carry a replacement the person can change.
    expect(html.match(/<textarea/g)).toHaveLength(2);
  });

  it('says a failed pass failed, and keeps what it proposed', () => {
    const html = render(
      item({
        pass: pass({
          status: 'failed',
          error: 'It ended without calling review_done',
          summary: '',
        }),
        proposals: [],
      }),
    );
    expect(html).toContain('Failed');
    expect(html).toContain('ended without calling review_done');
    expect(html).toContain('proposes 1 change');
  });
});

const controls = (values: Partial<Parameters<typeof ReviewControlsView>[0]> = {}) =>
  renderToStaticMarkup(
    <ReviewControlsView
      choice={{ runtime: 'codex', model: 'gpt-x', effort: 'low' }}
      latest={null}
      schedule="off"
      scheduledOn={null}
      busy={false}
      error=""
      now={Date.parse('2026-11-21T11:00:00.000Z')}
      onStart={() => {}}
      onCancel={() => {}}
      onSchedule={() => {}}
      {...values}
    />,
  );

describe('the Team page review controls', () => {
  it('offers the button with the runtime a coordinator would use, and the schedule off', () => {
    const html = controls();
    expect(html).toContain('Review recent sessions');
    expect(html).toContain('Codex');
    expect(html).toContain('gpt-x');
    expect(html).toContain('Review automatically each night');
    expect(html).not.toContain('checked=""');
    expect(html).not.toContain('Stop');
    expect(html).not.toContain('Latest pass');
  });

  it('says what each runtime lets the review agent reach', () => {
    expect(controls()).toContain('can read files on this computer');
    expect(controls({ choice: { runtime: 'claude', model: '', effort: '' } })).toContain(
      'only the review tools',
    );
  });

  it('shows the latest pass, disables the button and offers Stop while one runs', () => {
    const html = controls({ latest: pass({ status: 'running', endedAt: null }) });
    expect(html).toContain('Latest pass: running');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Review recent sessions/);
    expect(html).toContain('Stop');
  });

  it('shows what failed and when, and the schedule with its runtime when on', () => {
    const html = controls({
      latest: pass({ status: 'failed', error: 'Codex is unavailable', origin: 'scheduled' }),
      schedule: 'nightly',
      scheduledOn: { runtime: 'claude', model: '', effort: '' },
    });
    expect(html).toContain('Latest pass: failed');
    expect(html).toContain('(scheduled)');
    expect(html).toContain('Codex is unavailable');
    expect(html).toContain('checked=""');
    expect(html).toContain('Nightly passes run on');
    expect(html).toContain('default model');
  });
});

describe('the pass runtime', () => {
  const agents = [
    { id: 'builder', runtime: 'codex', model: 'gpt-5', effort: 'medium' },
  ] as AgentListing[];
  const settings = {
    defaultWorkerConfigId: 'builder',
    reviewRuntime: null,
    reviewModel: '',
    reviewEffort: '',
  } as const;
  afterEach(() => vi.unstubAllGlobals());

  it("uses the composer's last pick in this browser", () => {
    vi.stubGlobal('localStorage', {
      getItem: () => JSON.stringify({ runtime: 'claude', model: 'opus', effort: 'max' }),
    });
    expect(reviewChoice(settings, agents)).toEqual({
      runtime: 'claude',
      model: 'opus',
      effort: 'max',
    });
  });

  it("falls back to the team's default agent, then to Claude Code", () => {
    vi.stubGlobal('localStorage', { getItem: () => null });
    expect(reviewChoice(settings, agents)).toEqual({
      runtime: 'codex',
      model: 'gpt-5',
      effort: 'medium',
    });
    expect(reviewChoice({ ...settings, defaultWorkerConfigId: null }, agents)).toEqual({
      runtime: 'claude',
      model: '',
      effort: '',
    });
  });
});

describe('accepting a proposal', () => {
  it('refreshes the list on success and leaves a refusal visible without refreshing', async () => {
    const done = vi.fn(async () => {});
    await acceptProposal({ acceptProposal: async () => ({}) as never }, proposal({}), 'x', done);
    expect(done).toHaveBeenCalledTimes(1);
    done.mockClear();
    const stale = async () => {
      throw new Error('The target changed after this was proposed');
    };
    await expect(
      acceptProposal({ acceptProposal: stale }, proposal({}), undefined, done),
    ).rejects.toThrow('target changed');
    expect(done).not.toHaveBeenCalled();
  });
});

describe('the eval gate on an agent proposal', () => {
  const summary = (capPassed: number, regPassed: number) => ({
    k: 2,
    cases: [
      {
        caseId: 'cap',
        kind: 'capability',
        checked: true,
        scored: 2,
        passed: capPassed,
        errored: 0,
        tainted: 0,
        unfinished: 0,
        passAtK: capPassed > 0,
        passPowK: capPassed === 2,
      },
      {
        caseId: 'reg',
        kind: 'regression',
        checked: true,
        scored: 2,
        passed: regPassed,
        errored: 0,
        tainted: 0,
        unfinished: 0,
        passAtK: regPassed > 0,
        passPowK: regPassed === 2,
      },
    ],
    capability: {
      cases: 1,
      passAtK: capPassed > 0 ? 1 : 0,
      passPowK: 0,
      passedTrials: capPassed,
      scoredTrials: 2,
    },
    regression: {
      cases: 1,
      passAtK: 1,
      passPowK: regPassed === 2 ? 1 : 0,
      passedTrials: regPassed,
      scoredTrials: 2,
    },
    modelGraded: { cases: 0, passAtK: 0, passPowK: 0, passedTrials: 0, scoredTrials: 0 },
    trials: { planned: 4, finished: 4, errored: 0, tainted: 0, passed: capPassed + regPassed },
  });
  const runOf = (
    id: string,
    role: 'baseline' | 'candidate',
    tokens: number,
    capPassed: number,
    regPassed: number,
  ) => ({
    id,
    projectId: 'p1',
    coordinatorSessionId: null,
    role,
    proposalId: 'pr1',
    subject: null,
    caseIds: ['cap', 'reg'],
    k: 2,
    budget: { maxCases: 20, maxTrials: 60, maxTokens: null, parallel: 1 },
    estimate: null,
    status: 'done' as const,
    inputTokens: tokens,
    outputTokens: 0,
    wallMs: 61_000,
    summary: summary(capPassed, regPassed) as unknown as Record<string, unknown>,
    startedAt: null,
    endedAt: null,
    createdAt: '2026-11-21T10:00:00.000Z',
  });
  const trials = (runId: string) =>
    ['cap', 'reg'].flatMap((caseId) =>
      [1, 2].map((n) => ({
        id: `${runId}-${caseId}-${n}`,
        runId,
        caseId,
        n,
        sessionId: `${runId}-${caseId}-${n}-session`,
        status: 'done' as const,
        checkPassed: true,
        scopeOk: true,
        criteriaMet: null,
        criteriaTotal: null,
        reviewer: null,
        passed: true,
        approvalsDenied: 0,
        taint: null,
        inputTokens: 0,
        outputTokens: 0,
        wallMs: 0,
        error: null,
      })),
    );
  const gate = (values: Partial<EvalGateState> = {}): EvalGateState => ({
    verdict: 'worse',
    baseline: runOf('b1', 'baseline', 1000, 0, 2),
    candidate: runOf('c1', 'candidate', 1800, 2, 0),
    baselineReused: false,
    baselineTrials: trials('b1'),
    candidateTrials: trials('c1'),
    cases: [
      { id: 'cap', title: 'Capability one', kind: 'capability', checked: true },
      { id: 'reg', title: 'Regression one', kind: 'regression', checked: true },
    ],
    evidenceCases: [{ id: 'ev', title: 'The cited case' }],
    replacement: 'New text',
    decision: {
      verdict: 'worse',
      reasons: ['1 regression case(s) lost two or more passed trials.'],
      capabilityGain: 2,
      gainNeeded: 2,
      regressionDrops: ['reg'],
      improved: ['cap'],
      worsened: ['reg'],
      finishedShare: 1,
    },
    costNote: 'The candidate used 80% more tokens than the baseline without a clear gain.',
    active: false,
    ...values,
  });
  const text = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, '');

  it('shows the verdict, both arms, flipped cases with transcript links and the caveats', () => {
    const html = text(<GateComparisonView gate={gate()} />);
    expect(html).toContain('Worse than the current prompt');
    expect(html).toContain('lost two or more passed trials');
    expect(html).toContain('directional signal, not a statistical test');
    for (const label of [
      'Capability pass@k',
      'Capability passed trials',
      'Regression pass^k',
      'Regression passed trials',
      'Tokens',
      'Wall time',
    ])
      expect(html).toContain(label);
    expect(html).toContain('1.0k');
    expect(html).toContain('1.8k');
    expect(html).toContain('1m 01s');
    // Each flipped case links the trials of both arms.
    expect(html).toContain('Capability one: 0 → 2 of 2 passed');
    expect(html).toContain('Regression one: 2 → 0 of 2 passed');
    expect(html).toContain('href="/project/p1/sessions/b1-cap-1-session"');
    expect(html).toContain('href="/project/p1/sessions/c1-reg-2-session"');
    expect(html).toContain('without a clear gain');
    expect(html).toContain('Evidence cases, left out of the verdict');
    expect(html).toContain('The cited case');
  });

  it('shows the estimate before it starts, and progress with Stop while it runs', () => {
    const estimate = text(
      <GateEstimateView
        plan={{
          estimate: { cases: 8, trials: 16, tokens: 100_000, unknownCases: 0 },
          k: 2,
          budget: gate().candidate.budget,
          cases: [],
          baselineReused: false,
          evidenceCases: [{ id: 'ev', title: 'The cited case' }],
        }}
        busy={false}
        onStart={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(estimate).toContain('8 cases × 2 trials per arm = 32 trials');
    expect(estimate).toContain('about 200.0k tokens');
    expect(estimate).toContain('baseline');
    expect(estimate).toContain('The cited case');
    expect(estimate).toContain('>Start evaluation<');
    const reused = text(
      <GateEstimateView
        plan={{
          estimate: { cases: 8, trials: 16, tokens: null, unknownCases: 8 },
          k: 2,
          budget: gate().candidate.budget,
          cases: [],
          baselineReused: true,
          evidenceCases: [],
        }}
        busy={false}
        onStart={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(reused).toContain('tokens unknown');
    expect(reused).toContain('is reused');
    const progress = text(
      <GateProgressView
        gate={gate({ active: true, baselineTrials: trials('b1').slice(0, 3) })}
        busy={false}
        onStop={() => {}}
      />,
    );
    expect(progress).toContain('baseline 3 of 4 trials');
    expect(progress).toContain('candidate 4 of 4 trials');
    expect(progress).toContain('>Stop<');
  });

  it('asks for confirmation to accept a worse, inconclusive or unevaluated agent proposal, never for the rest', () => {
    const agent = (gateVerdict: ReviewProposal['gateVerdict']) =>
      proposal({ kind: 'agent', gateVerdict });
    expect(acceptWarning(agent('worse'))).toContain('worse');
    expect(acceptWarning(agent('inconclusive'))).toContain('inconclusive');
    expect(acceptWarning(agent(null))).toContain('not been evaluated');
    expect(acceptWarning(agent('better'))).toBeNull();
    expect(acceptWarning(agent('same'))).toBeNull();
    // Playbook and memory proposals are not gated and are accepted as before.
    expect(acceptWarning(proposal({ kind: 'playbook' }))).toBeNull();
    expect(acceptWarning(proposal({ kind: 'memory_revise' }))).toBeNull();
  });

  it('treats a verdict for other text than the draft as absent', () => {
    const better = proposal({ kind: 'agent', gateVerdict: 'better' });
    expect(acceptWarning(better, { draft: 'a', evaluated: 'a' })).toBeNull();
    expect(acceptWarning(better, { draft: 'b', evaluated: 'a' })).toContain('not been evaluated');
    expect(acceptWarning(better, { draft: 'b', evaluated: null })).toBeNull();
  });

  it('marks a playbook proposal as not gated and renders the gate slot for an agent proposal', () => {
    const playbook = text(
      <ProposalCard
        proposal={proposal({ kind: 'playbook' })}
        onAccept={async () => {}}
        onReject={async () => {}}
      />,
    );
    expect(playbook).toContain('Not gated');
    const agent = text(
      <ProposalCard
        proposal={proposal({ kind: 'agent', targetId: 'builder' })}
        onAccept={async () => {}}
        onReject={async () => {}}
        gate={(draft) => <p>GATE for {draft}</p>}
      />,
    );
    expect(agent).toContain('GATE for The changelog lives at the repository root');
    expect(agent).not.toContain('Not gated');
    // The confirmation appears only after Approve is pressed, so it is not in the first render.
    expect(agent).not.toContain('Accept anyway');
  });
});
