import { describe, expect, it } from 'vitest';
import {
  type EvalKind,
  type EvalRunStatus,
  type EvalSummary,
  type EvalTrialStatus,
  evalCostNote,
  evalGateDecision,
  evalRunInput,
  evalSummary,
  graduationCandidates,
} from '../src/index.js';

/** A run's trials from a compact script: per case, one `P` (pass), `F` (fail), `E` (error) or `T` (tainted) per trial. */
function summary(
  cases: Record<string, { kind: EvalKind; trials: string; checked?: boolean }>,
  k = 3,
): EvalSummary {
  const status = (letter: string): EvalTrialStatus =>
    letter === 'E' ? 'error' : letter === 'T' ? 'tainted' : letter === '-' ? 'skipped' : 'done';
  return evalSummary(
    Object.entries(cases).map(([id, item]) => ({
      id,
      kind: item.kind,
      checked: item.checked ?? true,
    })),
    Object.entries(cases).flatMap(([caseId, item]) =>
      [...item.trials].map((letter) => ({
        caseId,
        status: status(letter),
        passed: letter === 'P' ? true : letter === 'F' ? false : null,
      })),
    ),
    k,
  );
}
const arm = (value: EvalSummary, status: EvalRunStatus = 'done') => ({ status, summary: value });

describe('evalSummary', () => {
  it('reports pass@k, pass^k and the passed count per case, split by kind', () => {
    const value = summary({
      a: { kind: 'capability', trials: 'PFP' },
      b: { kind: 'capability', trials: 'FFF' },
      c: { kind: 'regression', trials: 'PPP' },
      d: { kind: 'regression', trials: 'PPF' },
    });
    expect(
      value.cases.map((item) => [item.caseId, item.passed, item.passAtK, item.passPowK]),
    ).toEqual([
      ['a', 2, true, false],
      ['b', 0, false, false],
      ['c', 3, true, true],
      ['d', 2, true, false],
    ]);
    expect(value.capability).toEqual({
      cases: 2,
      passAtK: 1,
      passPowK: 0,
      passedTrials: 2,
      scoredTrials: 6,
    });
    expect(value.regression).toMatchObject({ cases: 2, passPowK: 1, passedTrials: 5 });
    expect(value.trials).toMatchObject({ planned: 12, finished: 12, passed: 7 });
  });

  it('leaves errored and tainted trials out of the score, and does not count a missing trial as pass^k', () => {
    const value = summary({
      a: { kind: 'capability', trials: 'PET' },
      b: { kind: 'regression', trials: 'PP-' },
    });
    expect(value.cases[0]).toMatchObject({
      scored: 1,
      passed: 1,
      errored: 1,
      tainted: 1,
      passPowK: false,
    });
    expect(value.cases[1]).toMatchObject({ scored: 2, passed: 2, passPowK: false, unfinished: 1 });
    expect(value.trials).toMatchObject({ planned: 6, finished: 5, errored: 1, tainted: 1 });
  });

  it('keeps model-graded cases out of the capability and regression groups', () => {
    const value = summary({
      a: { kind: 'capability', trials: 'PPP', checked: false },
      b: { kind: 'capability', trials: 'FFF' },
    });
    expect(value.capability.cases).toBe(1);
    expect(value.modelGraded).toMatchObject({ cases: 1, passedTrials: 3 });
  });
});

describe('graduationCandidates', () => {
  const cases = [
    { id: 'a', kind: 'capability' as const, status: 'active' as const },
    { id: 'b', kind: 'capability' as const, status: 'active' as const },
    { id: 'r', kind: 'regression' as const, status: 'active' as const },
  ];
  const run = (trials: string) => ({
    status: 'done' as const,
    summary: summary({
      a: { kind: 'capability', trials },
      b: { kind: 'capability', trials: 'PPF' },
      r: { kind: 'regression', trials: 'PPP' },
    }),
  });
  it('offers a capability case after three runs with pass^k = 1, and only then', () => {
    expect(graduationCandidates(cases, [run('PPP'), run('PPP')])).toEqual([]);
    expect(graduationCandidates(cases, [run('PPP'), run('PPP'), run('PPP')])).toEqual(['a']);
    expect(graduationCandidates(cases, [run('PPP'), run('PFP'), run('PPP')])).toEqual([]);
    // Runs that did not finish do not count.
    expect(
      graduationCandidates(cases, [{ ...run('PPP'), status: 'stopped' }, run('PPP'), run('PPP')]),
    ).toEqual([]);
  });
  it('counts only runs that included the case', () => {
    const other = {
      status: 'done' as const,
      summary: summary({ z: { kind: 'capability', trials: 'PPP' } }),
    };
    // Two runs with `a` and two without: only two count for `a`.
    expect(graduationCandidates(cases, [run('PPP'), other, run('PPP'), other]).includes('a')).toBe(
      false,
    );
    expect(
      graduationCandidates(cases, [run('PPP'), other, run('PPP'), run('PPP')]).includes('a'),
    ).toBe(true);
  });
});

describe('evalGateDecision', () => {
  const caps = (baseline: string, candidate: string, n = 4) => {
    const cases = (trials: string) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`c${i}`, { kind: 'capability' as const, trials }]),
      );
    return { baseline: cases(baseline), candidate: cases(candidate) };
  };

  it('is better when capability cases gain enough and more cases improved than worsened', () => {
    const { baseline, candidate } = caps('FFF', 'PPF');
    const result = evalGateDecision(arm(summary(baseline)), arm(summary(candidate)));
    expect(result.verdict).toBe('better');
    expect(result.capabilityGain).toBe(8);
    expect(result.improved).toHaveLength(4);
  });

  it('needs max(2, 10%) of the capability trials: a gain of one is the same', () => {
    const one = evalGateDecision(
      arm(
        summary({
          a: { kind: 'capability', trials: 'FFF' },
          b: { kind: 'capability', trials: 'PPP' },
        }),
      ),
      arm(
        summary({
          a: { kind: 'capability', trials: 'PFF' },
          b: { kind: 'capability', trials: 'PPP' },
        }),
      ),
    );
    expect(one.verdict).toBe('same');
    // Ten cases at k 3 are 30 trials: 10% is 3, so a gain of 2 is not enough.
    const ten = caps('FFF', 'FFF', 10);
    const base = summary(ten.baseline);
    const two = summary({
      ...ten.candidate,
      c0: { kind: 'capability', trials: 'PPF' },
    });
    expect(evalGateDecision(arm(base), arm(two)).verdict).toBe('same');
    const three = summary({ ...ten.candidate, c0: { kind: 'capability', trials: 'PPP' } });
    expect(evalGateDecision(arm(base), arm(three)).verdict).toBe('better');
  });

  it('is worse when a regression case loses two trials, even if capability improves', () => {
    const baseline = summary({
      reg: { kind: 'regression', trials: 'PPP' },
      cap: { kind: 'capability', trials: 'FFF' },
    });
    const candidate = summary({
      reg: { kind: 'regression', trials: 'PFF' },
      cap: { kind: 'capability', trials: 'PPP' },
    });
    const result = evalGateDecision(arm(baseline), arm(candidate));
    expect(result.verdict).toBe('worse');
    expect(result.regressionDrops).toEqual(['reg']);
    // One lost trial on a regression case is not enough.
    expect(
      evalGateDecision(
        arm(baseline),
        arm(
          summary({
            reg: { kind: 'regression', trials: 'PPF' },
            cap: { kind: 'capability', trials: 'FFF' },
          }),
        ),
      ).verdict,
    ).toBe('same');
  });

  it('is worse on a net loss of two capability trials', () => {
    const { baseline, candidate } = caps('PPF', 'PFF', 2);
    expect(evalGateDecision(arm(summary(baseline)), arm(summary(candidate))).verdict).toBe('worse');
  });

  it('is inconclusive when a run did not finish or too many trials errored or were tainted', () => {
    const { baseline, candidate } = caps('FFF', 'PPP');
    for (const status of ['over_budget', 'stopped', 'failed', 'interrupted'] as const)
      expect(
        evalGateDecision(arm(summary(baseline)), arm(summary(candidate), status)).verdict,
      ).toBe('inconclusive');
    const noisy = caps('FFF', 'PEE');
    expect(evalGateDecision(arm(summary(baseline)), arm(summary(noisy.candidate))).verdict).toBe(
      'inconclusive',
    );
    // Exactly 20% is allowed.
    const five = summary(
      Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [
          `c${i}`,
          { kind: 'capability' as const, trials: i === 0 ? 'PPE' : 'PPP' },
        ]),
      ),
    );
    expect(five.trials.errored / five.trials.planned).toBeLessThan(0.2);
  });

  it('is inconclusive from fewer than 80% finished trials when nothing else decides', () => {
    const { baseline } = caps('PPP', 'PPP');
    const partial = caps('PPP', 'PP-');
    expect(evalGateDecision(arm(summary(baseline)), arm(summary(partial.candidate))).verdict).toBe(
      'inconclusive',
    );
  });

  it('ignores model-graded cases', () => {
    const baseline = summary({ a: { kind: 'capability', trials: 'FFF', checked: false } });
    const candidate = summary({ a: { kind: 'capability', trials: 'PPP', checked: false } });
    expect(evalGateDecision(arm(baseline), arm(candidate)).verdict).toBe('same');
  });
});

describe('evalCostNote', () => {
  it('notes more than 50% extra tokens without a gain', () => {
    expect(evalCostNote(1000, 1600, 'same')).toContain('60% more tokens');
    expect(evalCostNote(1000, 1500, 'same')).toBeNull();
    expect(evalCostNote(1000, 3000, 'better')).toBeNull();
    expect(evalCostNote(0, 3000, 'same')).toBeNull();
  });
});

describe('evalRunInput', () => {
  it('caps parallel at 3 and refuses unknown fields', () => {
    expect(evalRunInput.safeParse({ parallel: 3 }).success).toBe(true);
    expect(evalRunInput.safeParse({ parallel: 4 }).success).toBe(false);
    expect(evalRunInput.safeParse({ k: 0 }).success).toBe(false);
    expect(evalRunInput.safeParse({ extra: 1 }).success).toBe(false);
  });
});
