import type {
  AgentSummary,
  AgentTask,
  ProjectAgentSettings,
  WorkspaceState,
} from '@ai-workspace/shared';
import { describe, expect, it } from 'vitest';
import { resolveMode } from './appearance';
import {
  describeSessions,
  groupSessions,
  multiAgentBlockReason,
  workerSummaryLabel,
} from './project';

const now = Date.parse('2026-10-26T12:00:00.000Z');
const project = {
  id: 'p1',
  name: 'Repo',
  path: '/srv/repo',
  instructions: '',
  createdAt: '2026-10-26T10:00:00.000Z',
};
const session = (id: string, parentSessionId: string | null = null) => ({
  id,
  projectId: 'p1',
  title: id,
  createdAt: '2026-10-26T11:00:00.000Z',
  parentSessionId,
});
const agent = (sessionId: string, extra: Partial<AgentSummary> = {}) =>
  ({
    sessionId,
    runtime: 'codex',
    status: 'idle',
    turns: 1,
    pendingApprovals: 0,
    ...extra,
  }) as AgentSummary;
const task = (workerSessionId: string, status: AgentTask['status']) =>
  ({ coordinatorSessionId: 'coord', workerSessionId, status }) as AgentTask;

function state(extra: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    projects: [project],
    sessions: [
      session('coord'),
      session('w1', 'coord'),
      session('w2', 'coord'),
      session('w3', 'coord'),
      session('solo'),
    ],
    runs: [],
    approvals: [],
    activity: [],
    agents: [
      agent('coord', { role: 'coordinator' } as Partial<AgentSummary>),
      agent('w1', { role: 'worker', pendingApprovals: 1 } as Partial<AgentSummary>),
      agent('w2', { role: 'worker', status: 'running' } as Partial<AgentSummary>),
      agent('w3', { role: 'worker' } as Partial<AgentSummary>),
      agent('solo'),
    ],
    tasks: [task('w1', 'awaiting'), task('w2', 'running'), task('w3', 'completed')],
    ...extra,
  };
}

describe('project overview sessions', () => {
  it('nests workers under their coordinator with a needs-you, working and done summary', () => {
    const s = state();
    const groups = groupSessions(s, describeSessions(s, s.sessions, now));
    expect(groups.map((group) => group.item.session.id).sort()).toEqual(['coord', 'solo']);
    const coord = groups.find((group) => group.item.session.id === 'coord');
    expect(coord?.workers.map((item) => item.session.id).sort()).toEqual(['w1', 'w2', 'w3']);
    expect(coord?.summary).toEqual({ workers: 3, needsYou: 1, active: 1, done: 1 });
    expect(workerSummaryLabel(coord!.summary!)).toBe(
      '3 workers · 1 needs you · 1 working · 1 done',
    );
    expect(groups.find((group) => group.item.session.id === 'solo')?.summary).toBeNull();
  });
});

describe('multi-agent availability', () => {
  const coordinator: ProjectAgentSettings = {
    projectId: 'p1',
    coordinator: { configId: 'claude-code', note: '' },
    workers: [],
    defaultWorkerConfigId: null,
    permission: 'ask',
    updatedAt: null,
  } as unknown as ProjectAgentSettings;
  it('needs a directory and a usable coordinator, falling back like the engine', () => {
    expect(multiAgentBlockReason({ ...project, path: null }, state())).toMatch(/Git repository/);
    expect(multiAgentBlockReason(project, state())).toMatch(/library/);
    const ok = [{ id: 'claude-code', status: 'ok', runtime: 'claude' }] as never;
    // No chosen coordinator: the first usable agent coordinates, as in the engine.
    expect(multiAgentBlockReason(project, state({ agentConfigs: ok }))).toBeNull();
    expect(
      multiAgentBlockReason(
        project,
        state({ agentConfigs: ok, projectAgentSettings: [coordinator] }),
      ),
    ).toBeNull();
    expect(
      multiAgentBlockReason(
        project,
        state({
          agentConfigs: [{ id: 'claude-code', status: 'invalid' }] as never,
          projectAgentSettings: [coordinator],
        }),
      ),
    ).toMatch(/missing or invalid/);
  });
});

describe('appearance', () => {
  it('follows the system for System, honours explicit modes and keeps Space dark', () => {
    expect(resolveMode({ theme: 'warm', mode: 'system' }, true)).toBe('light');
    expect(resolveMode({ theme: 'editorial', mode: 'system' }, false)).toBe('dark');
    expect(resolveMode({ theme: 'warm', mode: 'light' }, false)).toBe('light');
    expect(resolveMode({ theme: 'space', mode: 'light' }, true)).toBe('dark');
  });
});
