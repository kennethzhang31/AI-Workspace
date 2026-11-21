import type { ProjectOutcomes, TaskOutcome } from '@ai-workspace/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OutcomesView } from './outcomes';

const task = (values: Partial<TaskOutcome>): TaskOutcome => ({
  taskId: 't1',
  coordinatorSessionId: 'c1',
  projectId: 'p1',
  title: 'Add the parser',
  agentId: 'a1',
  agentName: 'Builder',
  role: 'implementer',
  runtime: 'codex',
  model: null,
  effort: null,
  status: 'completed',
  outcome: 'accepted',
  escalated: false,
  revisions: 0,
  reviewPassed: null,
  reviewFailed: null,
  check: 'passed',
  approvalsAsked: 0,
  approvalsDenied: 0,
  inputTokens: 1200,
  outputTokens: 300,
  startedAt: '2026-11-21T10:00:00.000Z',
  endedAt: '2026-11-21T10:05:00.000Z',
  wallMs: 300_000,
  createdAt: '2026-11-21T10:05:00.000Z',
  ...values,
});
const now = Date.parse('2026-11-21T11:00:00.000Z');

describe('the Outcomes section', () => {
  it('says so when nothing has been recorded', () => {
    const html = renderToStaticMarkup(
      <OutcomesView outcomes={{ tasks: [], sessions: [], agents: [] }} now={now} />,
    );
    expect(html).toContain('No outcomes yet');
    expect(html).not.toContain('<table');
  });

  it('lists acceptance per agent and the recent tasks', () => {
    const outcomes: ProjectOutcomes = {
      tasks: [
        task({}),
        task({
          taskId: 't2',
          title: 'Wire the CLI',
          outcome: 'revision_limit',
          status: 'failed',
          escalated: true,
          revisions: 2,
          check: 'failed',
          approvalsAsked: 2,
          approvalsDenied: 1,
          reviewPassed: 1,
          reviewFailed: 2,
        }),
      ],
      sessions: [
        {
          coordinatorSessionId: 'c1',
          projectId: 'p1',
          tasksTotal: 2,
          tasksAccepted: 1,
          tasksEscalated: 1,
          tasksCancelled: 0,
          finalReview: null,
          stalled: false,
          integrationHead: 'abc',
          merged: true,
          mergedCheckedAt: null,
          createdAt: 'x',
          updatedAt: 'x',
        },
      ],
      agents: [
        {
          agentId: 'a1',
          name: 'Builder',
          tasks: 2,
          accepted: 1,
          escalated: 1,
          cancelled: 0,
          acceptanceRate: 0.5,
        },
      ],
    };
    const html = renderToStaticMarkup(<OutcomesView outcomes={outcomes} now={now} />);
    expect(html).toContain('<th scope="row">Builder</th>');
    expect(html).toContain('50%');
    expect(html).toContain('Accepted');
    expect(html).toContain('Check passed');
    expect(html).toContain('1.5k tokens');
    expect(html).toContain('55m ago');
    expect(html).toContain('Escalated: revision limit');
    expect(html).toContain('2 revisions');
    expect(html).toContain('Check failed');
    expect(html).toContain('2 approvals (1 denied)');
    expect(html).toContain('review 1 met, 2 not met');
    expect(html).toContain('1 with the integration branch merged');
  });

  it('offers Add to eval suite on a task, says so when it is in, and never on a cancelled one', () => {
    const outcomes: ProjectOutcomes = {
      tasks: [
        task({ taskId: 't1', title: 'Escalated one', outcome: 'revision_limit' }),
        task({ taskId: 't2', title: 'Already in' }),
        task({ taskId: 't3', title: 'Stopped', outcome: 'cancelled', status: 'cancelled' }),
      ],
      sessions: [],
      agents: [],
    };
    const html = renderToStaticMarkup(
      <OutcomesView
        outcomes={outcomes}
        now={now}
        suite={{ taskIds: new Set(['t2']), busy: false, onAdd: () => {} }}
      />,
    );
    expect(html.match(/Add to eval suite/g)).toHaveLength(1);
    expect(html).toContain('In the eval suite');
    // The read-only view has no control.
    expect(renderToStaticMarkup(<OutcomesView outcomes={outcomes} now={now} />)).not.toContain(
      'Add to eval suite',
    );
  });
});
