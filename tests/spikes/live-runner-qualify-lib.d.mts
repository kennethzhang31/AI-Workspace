export const PHASES: string[];
export const DEFAULT_PHASES: string[];
export const RUNTIMES: string[];
export const DEFAULT_EVIDENCE: string;
export interface QualifyOptions {
  run: boolean;
  yes: boolean;
  runtime: string;
  phase: string | null;
  evidence: string;
  allowRestart: boolean;
  allowKill: boolean;
  withTests: boolean;
  idleExit: boolean;
  maxScenarios: number;
  engineUrl: string;
}
export function parseArgs(argv: string[]): {
  options: QualifyOptions;
  errors: string[];
  warnings: string[];
};
export function envValue(text: string, key: string): string | null;
export function identifyUnit(input: {
  rows: { sessionId: string; unitName: string }[];
  sessionId: string;
  units: { name: string; active: string }[];
  activeOnly?: boolean;
}): { unit?: string; error?: string };
export function isFixtureApproval(text: unknown): boolean;
export function isApprovalRefusal(error: unknown): boolean;
export interface ProcessInfo {
  pid: string;
  comm: string;
  argv0: string;
  cmd: string;
}
export function cgroupProblems(input: { worker: ProcessInfo[]; engine: ProcessInfo[] }): string[];
export function idleExitProblem(input: { unitsSeen: string[]; minutes: number }): string | null;
export function runtimesOf(options: QualifyOptions): string[];
export function phasesOf(options: QualifyOptions): string[];
export function parseUnits(
  output: string,
): { name: string; load: string; active: string; sub: string }[];
export interface PhaseResult {
  runtime: string;
  phase: string;
  status: 'pass' | 'fail' | 'skipped' | 'info';
  startedAt: string;
  durationMs: number;
  summary: string;
  evidence?: Record<string, unknown>;
}
export function formatEvidence(input: {
  date: string;
  host: string;
  options: QualifyOptions;
  results: PhaseResult[];
}): string;
