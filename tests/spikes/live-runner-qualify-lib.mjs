// Pure helpers for live-runner-qualify.mjs: argument parsing and Markdown evidence. No I/O here,
// so tests/live-runner-qualify.test.ts can cover them without a workstation.

export const PHASES = [
  'hosting',
  'restart-approval',
  'kill-unit',
  'idempotence',
  'stop',
  'idle-exit',
];
/** Run when no `--phase` is given; `idle-exit` waits 15+ minutes, so it needs `--idle-exit`. */
export const DEFAULT_PHASES = PHASES.filter((phase) => phase !== 'idle-exit');
export const RUNTIMES = ['claude', 'codex'];
export const DEFAULT_EVIDENCE = 'docs/evidence/live-runner-qualification.md';

const flags = new Set([
  '--run',
  '--yes',
  '--allow-restart',
  '--allow-kill',
  '--with-tests',
  '--idle-exit',
]);

/**
 * Returns the options, every problem found (the caller prints them and exits 2) and warnings
 * (deprecated spellings).
 */
export function parseArgs(argv) {
  const options = {
    run: false,
    yes: false,
    runtime: 'claude',
    phase: null,
    evidence: DEFAULT_EVIDENCE,
    allowRestart: false,
    allowKill: false,
    withTests: false,
    idleExit: false,
    maxScenarios: 5,
    engineUrl: 'http://127.0.0.1:3001',
  };
  const errors = [];
  const warnings = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (flags.has(arg)) {
      const key = arg.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase());
      options[key] = true;
      continue;
    }
    const value = argv[i + 1];
    const needsValue = [
      '--runtime',
      '--phase',
      '--evidence',
      '--max-scenarios',
      '--max-turns',
      '--engine-url',
    ];
    if (!needsValue.includes(arg ?? '')) {
      errors.push(`Unknown argument: ${arg}`);
      continue;
    }
    if (value === undefined || value.startsWith('--')) {
      errors.push(`${arg} needs a value`);
      continue;
    }
    i++;
    if (arg === '--runtime') {
      if ([...RUNTIMES, 'both'].includes(value)) options.runtime = value;
      else errors.push(`--runtime must be claude, codex or both, not ${value}`);
    } else if (arg === '--phase') {
      const bad = value.split(',').filter((name) => !PHASES.includes(name));
      if (bad.length)
        errors.push(`--phase must be one of ${PHASES.join(', ')}, not ${bad.join(',')}`);
      else options.phase = value;
    } else if (arg === '--evidence') options.evidence = value;
    else if (arg === '--engine-url') options.engineUrl = value;
    else if (/^[1-9]\d{0,2}$/.test(value)) {
      options.maxScenarios = Number(value);
      if (arg === '--max-turns') warnings.push('--max-turns is deprecated; use --max-scenarios');
    } else errors.push(`${arg} must be a positive integer, not ${value}`);
  }
  return { options, errors, warnings };
}

export const runtimesOf = (options) => (options.runtime === 'both' ? RUNTIMES : [options.runtime]);

export function phasesOf(options) {
  if (options.phase) return options.phase.split(',');
  return options.idleExit ? PHASES : DEFAULT_PHASES;
}

/** The first `KEY=value` line's value in a systemd/dotenv env file; single or double quotes undone. */
export function envValue(text, key) {
  let found = null;
  for (const line of text.split('\n')) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match?.[1] !== key) continue;
    found = match[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return found;
}

/**
 * The exact unit of one session: `rows` are `{ sessionId, unitName }` from the engine's live_runs
 * table, `units` the runner units new since the scenario began (`{ name, active }`). A unit counts
 * only if its name is in the session's rows AND among the new units, so another session's unit,
 * an older one, or an owner's own session is never picked. `{ unit }` or `{ error }`.
 */
export function identifyUnit({ rows, sessionId, units, activeOnly = false }) {
  const owned = new Set(rows.filter((r) => r.sessionId === sessionId).map((r) => r.unitName));
  const matches = units.filter((u) => owned.has(u.name) && (!activeOnly || u.active === 'active'));
  if (matches.length === 1) return { unit: matches[0].name };
  return {
    error: matches.length
      ? `Session ${sessionId} has ${matches.length} candidate units (${matches.map((u) => u.name).join(', ')}); refusing to guess`
      : `No ${activeOnly ? 'active ' : ''}new runner unit belongs to session ${sessionId}`,
  };
}

/** Whether an approval's text is about the scripted NOTES.md edit and nothing riskier. */
export function isFixtureApproval(text) {
  const value = String(text ?? '');
  return (
    /\bNOTES\.md\b/.test(value) && !/\.\.\/|\b(rm|sudo|curl|wget|ssh|scp)\b|git\s+push/.test(value)
  );
}

/** The engine's own refusal of a decision on an approval that is no longer usable. */
export function isApprovalRefusal(error) {
  const text = String(error?.message ?? '');
  return (
    (error?.status === 409 && /no longer pending/.test(text)) ||
    (error?.status === 404 && /Approval not found/.test(text))
  );
}

/**
 * Problems with where processes live. Each process is `{ pid, comm, argv0, cmd }`. The worker
 * unit must hold the runner or runtime; the engine unit must hold no claude or codex process.
 */
export function cgroupProblems({ worker, engine }) {
  const problems = [];
  const runtime = /^(claude|codex)$/;
  const base = (p) => p.argv0.split('/').pop();
  if (
    !worker.some(
      (p) =>
        runtime.test(p.comm) ||
        runtime.test(base(p)) ||
        /packages\/runner|\b(claude|codex)\b/.test(p.cmd),
    )
  )
    problems.push('worker unit cgroup holds no runner or runtime process');
  const stray = engine.filter((p) => runtime.test(p.comm) || runtime.test(base(p)));
  if (stray.length)
    problems.push(
      `engine cgroup holds runtime process(es): ${stray.map((p) => `${p.pid}:${p.comm}`).join(', ')}`,
    );
  return problems;
}

/** An idle exit needs units that were seen, and went away close to the 15 minute mark. */
export function idleExitProblem({ unitsSeen, minutes }) {
  if (!unitsSeen.length) return 'No runner unit was ever seen, so there was nothing to exit';
  if (minutes < 14)
    return `Units went away after ${minutes.toFixed(1)} minutes, earlier than the ~15 minute idle exit`;
  return null;
}

/** Runner units from `systemctl --user list-units --all --plain --no-legend` output. */
export function parseUnits(output) {
  const units = [];
  for (const line of output.split('\n')) {
    const [name, load, active, sub] = line.trim().split(/\s+/);
    if (name?.startsWith('ai-workspace-runner-') && name.endsWith('.service'))
      units.push({ name, load, active, sub });
  }
  return units;
}

const cell = (value) => String(value).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const show = (value) =>
  typeof value === 'string' ? value : (JSON.stringify(value, null, 0) ?? String(value));

/**
 * One dated Markdown section. A result is
 * `{ runtime, phase, status: pass|fail|skipped|info, startedAt, durationMs, summary, evidence }`.
 */
export function formatEvidence({ date, host, options, results }) {
  const lines = [
    `## Live-runner qualification ${date}`,
    '',
    `Host: ${host}. Runtime: ${options.runtime}. Engine: ${options.engineUrl}.`,
    `Restart: ${options.allowRestart ? 'script' : 'operator'}. Kill: ${options.allowKill ? 'script' : 'operator'}. Scenario budget: ${options.maxScenarios} per runtime (each is several real turns).`,
    '',
    '| Runtime | Phase | Result | Seconds | Summary |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const r of results)
    lines.push(
      `| ${r.runtime} | ${r.phase} | ${r.status.toUpperCase()} | ${(r.durationMs / 1000).toFixed(1)} | ${cell(r.summary)} |`,
    );
  for (const r of results) {
    lines.push('', `### ${r.runtime} / ${r.phase}: ${r.status.toUpperCase()}`, '');
    lines.push(`Started ${r.startedAt}. ${r.summary}`, '');
    for (const [key, value] of Object.entries(r.evidence ?? {}))
      lines.push(`- ${key}: \`${show(value).replace(/`/g, "'")}\``);
  }
  const failed = results.filter((r) => r.status === 'fail').length;
  lines.push('', `Outcome: ${failed ? `${failed} phase(s) failed` : 'no phase failed'}.`, '');
  return lines.join('\n');
}
