import type {
  AgentOutcomeSummary,
  ProjectOutcomes,
  TaskCheckResult,
  TaskOutcome,
  TaskOutcomeKind,
} from '@ai-workspace/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { createApi } from './api';
import { Button } from './button';
import { relativeTime } from './project';

type Api = ReturnType<typeof createApi>;

const OUTCOME_LABEL: Record<TaskOutcomeKind, string> = {
  accepted: 'Accepted',
  reported_failed: 'Reported failed',
  unreported: 'Ended without a report',
  revision_limit: 'Escalated: revision limit',
  error: 'Failed',
  cancelled: 'Cancelled',
};
const CHECK_LABEL: Record<TaskCheckResult, string> = {
  passed: 'Check passed',
  failed: 'Check failed',
  not_run: 'Check not run',
  none: 'No check',
};

function tokens(value: number) {
  if (value < 1000) return String(value);
  return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
}
const percent = (rate: number | null) => (rate === null ? '—' : `${Math.round(rate * 100)}%`);

function AgentRow({ agent }: { agent: AgentOutcomeSummary }) {
  return (
    <tr>
      <th scope="row">{agent.name}</th>
      <td>{agent.tasks}</td>
      <td>{agent.accepted}</td>
      <td>{agent.escalated}</td>
      <td>{percent(agent.acceptanceRate)}</td>
    </tr>
  );
}

/** What a task row offers for the eval suite: add it, or say it is already in. */
interface SuiteControl {
  inSuite: boolean;
  busy: boolean;
  onAdd: () => void;
}

function TaskRow({ task, now, suite }: { task: TaskOutcome; now: number; suite?: SuiteControl }) {
  const detail = [
    task.check ? CHECK_LABEL[task.check] : null,
    task.revisions ? `${task.revisions} ${task.revisions === 1 ? 'revision' : 'revisions'}` : null,
    task.reviewPassed !== null && task.reviewFailed !== null
      ? `review ${task.reviewPassed} met, ${task.reviewFailed} not met`
      : null,
    task.approvalsAsked
      ? `${task.approvalsAsked} approval${task.approvalsAsked === 1 ? '' : 's'}${task.approvalsDenied ? ` (${task.approvalsDenied} denied)` : ''}`
      : null,
    `${tokens(task.inputTokens + task.outputTokens)} tokens`,
  ].filter(Boolean);
  return (
    <li>
      <p>
        <strong>{task.title || 'Task'}</strong>
      </p>
      <p className="fine">
        {task.agentName ?? 'Unknown agent'} · {OUTCOME_LABEL[task.outcome]} ·{' '}
        <time dateTime={task.endedAt}>{relativeTime(task.endedAt, now)}</time>
      </p>
      <p className="fine">{detail.join(' · ')}</p>
      {suite && task.outcome !== 'cancelled' && (
        <div className="pt-memory-actions">
          {suite.inSuite ? (
            <span className="fine">In the eval suite</span>
          ) : (
            <Button variant="secondary" disabled={suite.busy} onClick={suite.onAdd}>
              Add to eval suite
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

/** What the project's agents achieved: per-agent acceptance and the latest tasks. Read-only. */
export function OutcomesView({
  outcomes,
  now = Date.now(),
  suite,
}: {
  outcomes: ProjectOutcomes;
  now?: number;
  /** Which tasks are already cases, and how to add one; leave out for a read-only list. */
  suite?: { taskIds: Set<string>; busy: boolean; onAdd: (taskId: string) => void };
}) {
  const merged = outcomes.sessions.filter((session) => session.merged).length;
  return (
    <>
      {outcomes.tasks.length === 0 ? (
        <p className="fine">
          No outcomes yet. Each task a coordinator delegates is recorded here once it ends.
        </p>
      ) : (
        <>
          <div className="pt-outcomes-scroll">
            <table>
              <caption className="fine">Acceptance by agent</caption>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Tasks</th>
                  <th scope="col">Accepted</th>
                  <th scope="col">Escalated</th>
                  <th scope="col">Rate</th>
                </tr>
              </thead>
              <tbody>
                {outcomes.agents.map((agent) => (
                  <AgentRow key={agent.agentId} agent={agent} />
                ))}
              </tbody>
            </table>
          </div>
          {outcomes.sessions.length > 0 && (
            <p className="fine">
              {outcomes.sessions.length} recent coordinated{' '}
              {outcomes.sessions.length === 1 ? 'session' : 'sessions'}, {merged} with the
              integration branch merged.
            </p>
          )}
          <ul>
            {outcomes.tasks.map((task) => (
              <TaskRow
                key={task.taskId}
                task={task}
                now={now}
                suite={
                  suite && {
                    inSuite: suite.taskIds.has(task.taskId),
                    busy: suite.busy,
                    onAdd: () => suite.onAdd(task.taskId),
                  }
                }
              />
            ))}
          </ul>
        </>
      )}
    </>
  );
}

export function OutcomesSection({ api, projectId }: { api: Api; projectId: string }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['project-outcomes', projectId],
    queryFn: ({ signal }) => api.outcomes(projectId, signal),
  });
  const cases = useQuery({
    queryKey: ['eval-cases', projectId],
    queryFn: ({ signal }) => api.evalCases(projectId, signal),
  });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const add = async (taskId: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await api.captureEvalCase(projectId, taskId);
      await client.invalidateQueries({ queryKey: ['eval-cases', projectId] });
      setMessage({ text: 'Added as a draft case. Edit it under Evals below.', error: false });
    } catch (cause) {
      setMessage({
        text: cause instanceof Error ? cause.message : 'The task could not be added.',
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="pt-memory pt-outcomes" aria-labelledby="pt-outcomes-heading">
      <header className="section-title">
        <h2 id="pt-outcomes-heading">Outcomes</h2>
      </header>
      {message && (
        <p className="fine" role={message.error ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {query.data ? (
        <OutcomesView
          outcomes={query.data}
          suite={{
            taskIds: new Set(
              (cases.data?.cases ?? [])
                .filter((item) => item.status !== 'retired')
                .flatMap((item) => (item.sourceTaskId ? [item.sourceTaskId] : [])),
            ),
            busy,
            onAdd: (taskId) => void add(taskId),
          }}
        />
      ) : (
        <p className="fine" role={query.isError ? 'alert' : undefined}>
          {query.isError ? 'Outcomes could not be loaded.' : 'Loading outcomes…'}
        </p>
      )}
    </section>
  );
}
