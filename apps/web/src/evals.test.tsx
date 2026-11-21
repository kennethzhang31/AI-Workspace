import type { EvalCase, EvalRun, EvalSummary, EvalTrial } from '@ai-workspace/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { EvalPlan, EvalRunView } from './api';
import {
  EvalCaseEditor,
  EvalCasesView,
  EvalRunGrid,
  EvalRunsView,
  EvalTrialDrawer,
  RunSuiteForm,
} from './evals';

const now = Date.parse('2026-11-21T11:00:00.000Z');
const evalCase = (values: Partial<EvalCase> = {}): EvalCase => ({
  id: 'case1',
  projectId: 'p1',
  level: 'task',
  kind: 'capability',
  status: 'draft',
  title: 'Wire the CLI',
  notes: '',
  sourceTaskId: 't1',
  sourceSessionId: 'c1',
  sourceOutcome: 'revision_limit',
  baseRevision: 'a'.repeat(40),
  baseRef: 'refs/ai-workspace/evals/case1',
  baseSubdir: '',
  baseSource: 'first_attempt',
  prompt: 'Add a --json flag',
  criteria: ['The flag prints JSON', 'Tests cover it'],
  checkCommand: 'pnpm test',
  paths: ['src/cli.ts'],
  setupCommand: 'pnpm install',
  agent: null,
  referenceRevision: null,
  validatedAt: null,
  validation: null,
  createdAt: '2026-11-21T10:00:00.000Z',
  updatedAt: '2026-11-21T10:00:00.000Z',
  ...values,
});
const editor = (item: EvalCase) =>
  renderToStaticMarkup(
    <EvalCaseEditor
      evalCase={item}
      busy={false}
      error=""
      onSave={() => {}}
      onValidate={() => {}}
      onStatus={() => {}}
      onClose={() => {}}
    />,
  );

describe('the Evals section', () => {
  it('explains where cases come from when there are none', () => {
    const html = renderToStaticMarkup(
      <EvalCasesView cases={[]} selectedId={null} onSelect={() => {}} now={now} />,
    );
    expect(html).toContain('Add to eval suite');
    expect(html).not.toContain('<table');
  });

  it('lists each case with its status, kind, source and validation', () => {
    const html = renderToStaticMarkup(
      <EvalCasesView
        cases={[
          evalCase(),
          evalCase({
            id: 'case2',
            title: 'Docs only',
            kind: 'regression',
            status: 'active',
            sourceOutcome: 'accepted',
            checkCommand: null,
            validation: {
              at: '2026-11-21T10:30:00.000Z',
              baseFailed: null,
              baseOutput: '',
              referencePassed: null,
              referenceOutput: '',
              setupFailed: false,
              problems: [],
              ok: true,
            },
          }),
        ]}
        selectedId="case1"
        onSelect={() => {}}
        now={now}
      />,
    );
    expect(html).toContain('Wire the CLI');
    expect(html).toContain('Escalated');
    expect(html).toContain('Not validated');
    expect(html).toContain('Docs only');
    expect(html).toContain('regression');
    expect(html).toContain('Accepted task');
    expect(html).toContain('Validated · model-graded only');
    expect(html).toContain('aria-expanded="true"');
  });

  it('opens a side panel with the editable fields, Validate and Activate', () => {
    const html = editor(evalCase());
    expect(html).toContain('Eval case: Wire the CLI');
    expect(html).toContain('Add a --json flag');
    expect(html).toContain('The flag prints JSON\nTests cover it');
    expect(html).toContain('value="pnpm test"');
    expect(html).toContain('>Save<');
    expect(html).toContain('>Validate<');
    expect(html).toContain('>Activate<');
    expect(html).not.toContain('>Retire<');
    expect(html).not.toContain('original base was not recorded');
    expect(html).toContain('needs the team permission Auto');
  });

  it('offers Retire for an active case, warns about a fallback base and a missing check, and shows what Validate found', () => {
    const html = editor(
      evalCase({
        status: 'active',
        baseSource: 'worker_session',
        checkCommand: null,
        validation: {
          at: '2026-11-21T10:30:00.000Z',
          baseFailed: false,
          baseOutput: '',
          referencePassed: false,
          referenceOutput: '',
          setupFailed: false,
          problems: ['The check passes on the base, so this case proves nothing.'],
          ok: false,
        },
      }),
    );
    expect(html).toContain('>Retire<');
    expect(html).not.toContain('>Activate<');
    expect(html).toContain('original base was not recorded');
    expect(html).toContain('graded by the reviewer only');
    expect(html).toContain('Validation found problems');
    expect(html).toContain('proves nothing');
    expect(html).toContain('fails on the reference revision');
    expect(html).toContain('only warns');
  });
});

const summary = (): EvalSummary => ({
  k: 2,
  cases: [
    {
      caseId: 'a',
      kind: 'capability',
      checked: true,
      scored: 2,
      passed: 1,
      errored: 0,
      tainted: 0,
      unfinished: 0,
      passAtK: true,
      passPowK: false,
    },
    {
      caseId: 'b',
      kind: 'regression',
      checked: true,
      scored: 2,
      passed: 2,
      errored: 0,
      tainted: 0,
      unfinished: 0,
      passAtK: true,
      passPowK: true,
    },
  ],
  capability: { cases: 1, passAtK: 1, passPowK: 0, passedTrials: 1, scoredTrials: 2 },
  regression: { cases: 1, passAtK: 1, passPowK: 1, passedTrials: 2, scoredTrials: 2 },
  modelGraded: { cases: 0, passAtK: 0, passPowK: 0, passedTrials: 0, scoredTrials: 0 },
  trials: { planned: 4, finished: 4, errored: 0, tainted: 0, passed: 3 },
});
const run = (values: Partial<EvalRun> = {}): EvalRun => ({
  id: 'run1',
  projectId: 'p1',
  coordinatorSessionId: 'co1',
  role: 'manual',
  proposalId: null,
  subject: null,
  caseIds: ['a', 'b'],
  k: 2,
  budget: { maxCases: 20, maxTrials: 60, maxTokens: null, parallel: 1 },
  estimate: null,
  status: 'done',
  inputTokens: 9000,
  outputTokens: 3000,
  wallMs: 125_000,
  summary: summary() as unknown as Record<string, unknown>,
  startedAt: '2026-11-21T10:00:00.000Z',
  endedAt: '2026-11-21T10:02:05.000Z',
  createdAt: '2026-11-21T10:00:00.000Z',
  ...values,
});
const trial = (values: Partial<EvalTrial>): EvalTrial => ({
  id: 't1',
  runId: 'run1',
  caseId: 'a',
  n: 1,
  sessionId: 's1',
  status: 'done',
  checkPassed: true,
  scopeOk: true,
  criteriaMet: 1,
  criteriaTotal: 2,
  reviewer: 'failed',
  passed: true,
  approvalsDenied: 0,
  taint: null,
  diff: '+++ b/DONE.md\n+done',
  checkOutput: 'ok 1 - exists',
  inputTokens: 1000,
  outputTokens: 200,
  wallMs: 5000,
  error: null,
  ...values,
});

describe('running the suite', () => {
  const plan: EvalPlan = {
    estimate: { cases: 5, trials: 15, tokens: 450_000, unknownCases: 1 },
    k: 3,
    budget: run().budget,
    cases: [],
  };
  const form = (values: Partial<Parameters<typeof RunSuiteForm>[0]> = {}) =>
    renderToStaticMarkup(
      <RunSuiteForm
        plan={plan}
        values={{}}
        disabledReason={null}
        busy={false}
        error=""
        onChange={() => {}}
        onStart={() => {}}
        onClose={() => {}}
        {...values}
      />,
    ).replace(/<!-- -->/g, '');

  it('shows the estimate and the budget fields, and says the token cap is soft', () => {
    const html = form();
    expect(html).toContain('5 cases × 3 trials = 15 trials');
    expect(html).toContain('about 450.0k tokens');
    expect(html).toContain('1 cases have no recorded usage');
    for (const label of [
      'Trials per case (k)',
      'Most cases',
      'Most trials',
      'Token cap (soft, optional)',
      'Trials at once',
    ])
      expect(html).toContain(label);
    expect(html).toContain('max="3"');
    expect(html).toContain('The cap is soft');
    expect(html).toContain('>Start run<');
  });

  it('says unknown when no case has recorded tokens, and disables Start with the reason', () => {
    const html = form({
      plan: { ...plan, estimate: { cases: 2, trials: 6, tokens: null, unknownCases: 2 } },
      disabledReason:
        'Runs and checks execute without asking, so the team permission must be Auto first.',
    });
    expect(html).toContain('tokens unknown');
    expect(html).toContain('permission must be Auto');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Start run</);
  });

  it('lists runs with status, tokens and verdict numbers', () => {
    const html = renderToStaticMarkup(
      <EvalRunsView
        runs={[run(), run({ id: 'run2', status: 'over_budget', summary: null, role: 'candidate' })]}
        selectedId={null}
        onSelect={() => {}}
        now={now}
      />,
    );
    expect(html).toContain('Finished');
    expect(html).toContain('Over budget');
    expect(html).toContain('12.0k');
    expect(html).toContain('capability pass@k 1 of 1');
    expect(html).toContain('regression pass^k 1 of 1');
    expect(html).toContain('Gate candidate');
  });

  it('shows the cases by trials grid with pass, fail, error and tainted, and the totals line', () => {
    const view: EvalRunView = {
      run: run(),
      cases: [
        { id: 'a', title: 'Wire the CLI', kind: 'capability', checked: true },
        { id: 'b', title: 'Docs only', kind: 'regression', checked: true },
      ],
      trials: [
        trial({ id: 'a1', caseId: 'a', n: 1, passed: true }),
        trial({ id: 'a2', caseId: 'a', n: 2, passed: false }),
        trial({ id: 'b1', caseId: 'b', n: 1, status: 'error', passed: null }),
        trial({ id: 'b2', caseId: 'b', n: 2, status: 'tainted' }),
      ].map(({ diff: _d, checkOutput: _c, ...rest }) => rest),
    };
    const html = renderToStaticMarkup(
      <EvalRunGrid view={view} selected={null} onOpen={() => {}} now={now} />,
    ).replace(/<!-- -->/g, '');
    for (const word of ['>pass<', '>fail<', '>error<', '>tainted<']) expect(html).toContain(word);
    expect(html).toContain('Trial 1');
    expect(html).toContain('Trial 2');
    expect(html).toContain('Wire the CLI');
    expect(html).toContain('4 of 4 trials finished');
    expect(html).toContain('12.0k tokens');
    expect(html).toContain('2m 05s');
  });

  it('shows a trial: transcript link, diff, check tail and the reviewer result', () => {
    const html = renderToStaticMarkup(
      <EvalTrialDrawer trial={trial({})} title="Wire the CLI" projectId="p1" onClose={() => {}} />,
    ).replace(/<!-- -->/g, '');
    expect(html).toContain('href="/project/p1/sessions/s1"');
    expect(html).toContain('Read the transcript');
    expect(html).toContain('+++ b/DONE.md');
    expect(html).toContain('ok 1 - exists');
    expect(html).toContain('failed, 1 of 2 criteria met');
    expect(html).toContain('Check: passed');
  });
});
