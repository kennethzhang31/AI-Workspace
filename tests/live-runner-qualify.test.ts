import { describe, expect, it } from 'vitest';
import {
  cgroupProblems,
  DEFAULT_PHASES,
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
} from './spikes/live-runner-qualify-lib.mjs';

describe('live-runner-qualify helpers', () => {
  it('parses flags and values', () => {
    const { options, errors } = parseArgs([
      '--run',
      '--runtime',
      'both',
      '--phase',
      'kill-unit',
      '--max-scenarios',
      '3',
      '--yes',
      '--allow-kill',
      '--with-tests',
    ]);
    expect(errors).toEqual([]);
    expect(options).toMatchObject({
      run: true,
      runtime: 'both',
      phase: 'kill-unit',
      maxScenarios: 3,
      yes: true,
      allowKill: true,
      allowRestart: false,
      withTests: true,
    });
    expect(runtimesOf(options)).toEqual(['claude', 'codex']);
    expect(phasesOf(options)).toEqual(['kill-unit']);
  });

  it('defaults to not running, and reports bad input', () => {
    expect(parseArgs([]).options.run).toBe(false);
    expect(phasesOf(parseArgs([]).options)).toEqual(DEFAULT_PHASES);
    expect(phasesOf(parseArgs(['--idle-exit']).options)).toContain('idle-exit');
    const { errors } = parseArgs([
      '--runtime',
      'gpt',
      '--phase',
      'x',
      '--max-scenarios',
      '0',
      '--bogus',
    ]);
    expect(errors).toHaveLength(4);
    expect(phasesOf(parseArgs(['--phase', 'hosting,stop']).options)).toEqual(['hosting', 'stop']);
    expect(parseArgs(['--phase']).errors).toEqual(['--phase needs a value']);
  });

  it('has no app-closed phase and accepts --max-turns as a deprecated alias', () => {
    expect(DEFAULT_PHASES).not.toContain('app-closed');
    expect(parseArgs(['--phase', 'app-closed']).errors).toHaveLength(1);
    const alias = parseArgs(['--max-turns', '2']);
    expect(alias.options.maxScenarios).toBe(2);
    expect(alias.warnings).toEqual(['--max-turns is deprecated; use --max-scenarios']);
    expect(parseArgs(['--max-scenarios', '2']).warnings).toEqual([]);
  });

  it('reads env file values', () => {
    const text = 'A=1\nAI_WORKSPACE_DB=\'/x/y.sqlite\'\nB="two"\n#C=3\nA=9';
    expect(envValue(text, 'AI_WORKSPACE_DB')).toBe('/x/y.sqlite');
    expect(envValue(text, 'B')).toBe('two');
    expect(envValue(text, 'A')).toBe('9');
    expect(envValue(text, 'C')).toBeNull();
  });

  it('identifies a unit only from its own session among the new units', () => {
    const rows = [
      { sessionId: 'coord', unitName: 'u-coord' },
      { sessionId: 'worker', unitName: 'u-worker' },
      { sessionId: 'worker', unitName: 'u-worker-old' },
      { sessionId: 'other', unitName: 'u-other' },
    ];
    const units = [
      { name: 'u-other', active: 'active' },
      { name: 'u-coord', active: 'active' },
      { name: 'u-worker', active: 'active' },
    ];
    expect(identifyUnit({ rows, sessionId: 'worker', units })).toEqual({ unit: 'u-worker' });
    expect(identifyUnit({ rows, sessionId: 'coord', units })).toEqual({ unit: 'u-coord' });
    // old unit is not new; an unknown session or a dead unit is refused, never guessed
    expect(identifyUnit({ rows, sessionId: 'nobody', units }).error).toMatch(/No new runner unit/);
    expect(
      identifyUnit({
        rows,
        sessionId: 'worker',
        units: [{ name: 'u-worker', active: 'failed' }],
        activeOnly: true,
      }).error,
    ).toMatch(/No active new runner unit/);
    expect(
      identifyUnit({
        rows,
        sessionId: 'worker',
        units: [
          { name: 'u-worker', active: 'active' },
          { name: 'u-worker-old', active: 'active' },
        ],
      }).error,
    ).toMatch(/2 candidate/);
  });

  it('auto-approves only the NOTES.md edit', () => {
    expect(isFixtureApproval('Edit NOTES.md')).toBe(true);
    expect(isFixtureApproval('Bash: echo "qualify ab12" >> NOTES.md')).toBe(true);
    expect(isFixtureApproval('Bash: rm -rf ~ # NOTES.md')).toBe(false);
    expect(isFixtureApproval('Write ../secrets NOTES.md')).toBe(false);
    expect(isFixtureApproval('Edit README.md')).toBe(false);
    expect(isFixtureApproval(undefined)).toBe(false);
  });

  it('accepts only the engine refusals of a spent approval', () => {
    const http = (status: number, message: string) => Object.assign(new Error(message), { status });
    expect(isApprovalRefusal(http(409, 'x: HTTP 409 This request is no longer pending'))).toBe(
      true,
    );
    expect(isApprovalRefusal(http(404, 'x: HTTP 404 Approval not found'))).toBe(true);
    expect(isApprovalRefusal(http(500, 'boom'))).toBe(false);
    expect(isApprovalRefusal(http(409, 'something else'))).toBe(false);
    expect(isApprovalRefusal(null)).toBe(false);
  });

  it('checks where processes live', () => {
    const proc = (comm: string, argv0 = comm, cmd = comm) => ({ pid: '1', comm, argv0, cmd });
    const node = proc('node', '/usr/bin/node', 'node /r/packages/runner/src/main.ts');
    expect(cgroupProblems({ worker: [node, proc('claude')], engine: [proc('node')] })).toEqual([]);
    expect(cgroupProblems({ worker: [proc('bash')], engine: [proc('node')] })).toHaveLength(1);
    expect(cgroupProblems({ worker: [node], engine: [proc('node'), proc('codex')] })).toHaveLength(
      1,
    );
  });

  it('requires an idle exit to follow about 15 minutes with units seen', () => {
    expect(idleExitProblem({ unitsSeen: [], minutes: 15 })).toMatch(/ever seen/);
    expect(idleExitProblem({ unitsSeen: ['u'], minutes: 3 })).toMatch(/earlier/);
    expect(idleExitProblem({ unitsSeen: ['u'], minutes: 14.5 })).toBeNull();
  });

  it('keeps only runner units', () => {
    const units = parseUnits(
      [
        'ai-workspace-engine.service loaded active running AI Workspace engine',
        'ai-workspace-runner-a-b.service loaded active running AI Workspace runner a b',
        'ai-workspace-runner-c-d.service loaded failed failed AI Workspace runner c d',
      ].join('\n'),
    );
    expect(units.map((unit) => [unit.name, unit.active])).toEqual([
      ['ai-workspace-runner-a-b.service', 'active'],
      ['ai-workspace-runner-c-d.service', 'failed'],
    ]);
  });

  it('formats a dated evidence section', () => {
    const text = formatEvidence({
      date: '2026-11-21',
      host: 'box',
      options: parseArgs([]).options,
      results: [
        {
          runtime: 'claude',
          phase: 'hosting',
          status: 'pass',
          startedAt: '2026-11-21T00:00:00Z',
          durationMs: 12_345,
          summary: 'a | b',
          evidence: { unit: 'ai-workspace-runner-x.service', n: 2 },
        },
      ],
    });
    expect(text).toContain('## Live-runner qualification 2026-11-21');
    expect(text).toContain('| claude | hosting | PASS | 12.3 | a \\| b |');
    expect(text).toContain('- unit: `ai-workspace-runner-x.service`');
    expect(text).toContain('no phase failed');
  });
});
