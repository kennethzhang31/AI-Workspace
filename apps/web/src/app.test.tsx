import type { Approval, Run, WorkspaceState } from '@ai-workspace/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App, ApprovalCard, ManagedTaskForm, RunHistory, WorkspaceShell } from './app';

const run: Run = {
  id: 'run-1',
  sessionId: 'session-1',
  runtime: 'claude',
  status: 'running',
  incarnationId: 'inc-1',
  createdAt: '2026-10-24T11:00:00Z',
};
const approval: Approval = {
  id: 'approval-1',
  runId: run.id,
  incarnationId: 'inc-1',
  requestId: 'request-1',
  fingerprint: 'full-fingerprint-0123456789',
  operation: { command: 'git status', scope: { path: '/srv/project', destructive: false } },
  status: 'pending',
  consumedAt: null,
  expiresAt: '2026-10-24T13:00:00Z',
  createdAt: run.createdAt,
};
const state: WorkspaceState = {
  projects: [],
  sessions: [],
  runs: [run],
  approvals: [approval],
  activity: [],
};

describe('dashboard rendering', () => {
  it('connects automatically with loading status and an honest execution boundary', () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain('Runtime execution unavailable');
    expect(html).toContain('Adapters and recovery validation pending');
    expect(html).not.toContain('type="password"');
    expect(html).toContain('Connecting…');
    expect(html).not.toContain('localStorage');
    expect(html).toContain('<h1>Projects</h1>');
    expect(html).not.toMatch(/>Build<|>Inbox</);
  });

  it('shows the full exact approval payload and escaped untrusted content', () => {
    const html = renderToStaticMarkup(
      <ApprovalCard
        approval={{
          ...approval,
          operation: { ...approval.operation, note: '<script>untrusted</script>' },
        }}
        state={state}
        now={Date.parse('2026-10-24T12:00:00Z')}
        disabled={false}
        execute={async () => {}}
      />,
    );
    for (const value of [
      approval.id,
      approval.runId,
      approval.incarnationId,
      approval.requestId,
      approval.fingerprint,
      approval.expiresAt,
      '/srv/project',
      'git status',
    ])
      expect(html).toContain(value);
    expect(html).toContain('Request ID');
    expect(html).toContain('&lt;script&gt;untrusted&lt;/script&gt;');
    expect(html).not.toContain('disabled=""');
    expect(html).toContain('Approve exact request');
  });

  it.each<[string, WorkspaceState, number, boolean]>([
    [
      'stale',
      { ...state, runs: [{ ...run, incarnationId: 'new-incarnation' }] },
      Date.parse('2026-10-24T12:00:00Z'),
      false,
    ],
    ['expired', state, Date.parse(approval.expiresAt), false],
    [
      'nonactive',
      { ...state, runs: [{ ...run, status: 'completed' as const }] },
      Date.parse('2026-10-24T12:00:00Z'),
      false,
    ],
    ['disconnected', state, Date.parse('2026-10-24T12:00:00Z'), true],
  ])('disables both decision buttons when %s', (_name, current, now, disabled) => {
    const html = renderToStaticMarkup(
      <ApprovalCard
        approval={approval}
        state={current}
        now={now}
        disabled={disabled}
        execute={async () => {}}
      />,
    );
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });

  it('does not describe a created attempt as running', () => {
    const html = renderToStaticMarkup(
      <RunHistory
        state={{ ...state, runs: [{ ...run, status: 'created', incarnationId: null }] }}
        sessionId="session-1"
      />,
    );
    expect(html).toContain('Created ≠ launched. No runtime started.');
    expect(html).toContain('None — not launched');
    expect(html).not.toContain('Engine-reported status: running');
  });

  it('shows an unavailable attempt as terminal without implying runtime execution', () => {
    const html = renderToStaticMarkup(
      <RunHistory
        state={{ ...state, runs: [{ ...run, status: 'runtimeUnavailable', incarnationId: null }] }}
        sessionId="session-1"
      />,
    );
    expect(html).toContain('runtimeUnavailable');
    expect(html).toContain('Runtime unavailable');
    expect(html).toContain('Terminal outcome: runtime unavailable. No process started.');
    expect(html).toContain('None — not launched');
  });

  it('keeps attempt history scoped to the selected session', () => {
    const html = renderToStaticMarkup(<RunHistory state={state} sessionId="another-session" />);
    expect(html).toContain('No attempts in this session.');
    expect(html).not.toContain(run.id);
    expect(html).not.toContain('Engine-reported status');
  });
  it('shows a bounded, labelled text task form and its capability scope', () => {
    const html = renderToStaticMarkup(
      <ManagedTaskForm
        sessionId="session-1"
        draft="Explain the plan"
        onDraft={() => {}}
        execute={async () => {}}
        disabled={false}
      />,
    );
    expect(html).toContain('Start Codex text task');
    expect(html).toContain('for="managed-task-prompt"');
    expect(html).toContain('maxLength="8000"');
    expect(html).toContain('required=""');
    expect(html).toContain('saved project instructions');
    expect(html).toContain('no repository reads, edits, shell, or web access');
    expect(html).toContain('Explain the plan');
  });
  it('shows repository scope, runtime choice and exact write policy without native tools', () => {
    const html = renderToStaticMarkup(
      <ManagedTaskForm
        sessionId="session-1"
        draft="Read and edit"
        onDraft={() => {}}
        execute={async () => {}}
        disabled={false}
        repositoryEnabled
        repositoryPath="/srv/projects/sample"
        mode="repository"
        runtime="claude"
        onChoice={() => {}}
      />,
    );
    for (const value of [
      'Start repository task',
      'Task mode',
      'Agent runtime',
      '/srv/projects/sample',
      'approval in Approvals',
      'No shell',
      '8 KiB',
      '64 KiB',
      'separate checkout',
    ])
      expect(html).toContain(value);
    expect(html).toContain('value="claude" selected=""');
    expect(html).toContain('Repository task instructions');
  });
  it('keeps unavailable repository mode disabled instead of silently submitting text', () => {
    const html = renderToStaticMarkup(
      <ManagedTaskForm
        sessionId="session-1"
        draft="Read and edit"
        onDraft={() => {}}
        execute={async () => {}}
        disabled={false}
        repositoryPath={null}
        mode="repository"
        onChoice={() => {}}
      />,
    );
    expect(html).toContain('This task mode is unavailable');
    expect(html).toContain('Start repository task');
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('Start Codex text task');
  });
  it('shows exact repository write content escaped with its path and hashes', () => {
    const html = renderToStaticMarkup(
      <ApprovalCard
        approval={{
          ...approval,
          operation: {
            kind: 'repo.write',
            path: 'src/page.ts',
            expectedSha256: 'a'.repeat(64),
            newSha256: 'b'.repeat(64),
            content: '<script>untrusted()</script>',
          },
        }}
        state={state}
        now={Date.parse('2026-10-24T12:00:00Z')}
        disabled={false}
        execute={async () => {}}
      />,
    );
    for (const value of [
      'Repository write approval',
      'src/page.ts',
      'Previous SHA-256',
      'Exact proposed content',
      'a'.repeat(64),
      'b'.repeat(64),
      '&lt;script&gt;untrusted()&lt;/script&gt;',
    ])
      expect(html).toContain(value);
    expect(html).not.toContain('<script>');
  });
  it('renders only tool audit metadata and highlights uncertain writes for Claude', () => {
    const html = renderToStaticMarkup(
      <RunHistory
        state={{
          ...state,
          runs: [{ ...run, status: 'failed' }],
          activity: [
            {
              id: 1,
              runId: run.id,
              type: 'run.managedQueued',
              data: { mode: 'repository' },
              createdAt: run.createdAt,
            },
            {
              id: 2,
              runId: run.id,
              type: 'runner.progress',
              data: {
                data: {
                  tool: 'repo_read',
                  path: 'src/main.ts',
                  status: 'read',
                  content: 'private-read-result',
                  text: 'private-read-result',
                },
              },
              createdAt: run.createdAt,
            },
            {
              id: 3,
              runId: run.id,
              type: 'runner.progress',
              data: { data: { text: 'Safe summary' } },
              createdAt: run.createdAt,
            },
            {
              id: 4,
              runId: run.id,
              type: 'runner.failed',
              data: { data: { outcome: 'unknown' } },
              createdAt: run.createdAt,
            },
          ],
        }}
        sessionId="session-1"
      />,
    );
    expect(html).toContain('repo_read');
    expect(html).toContain('src/main.ts');
    expect(html).not.toContain('private-read-result');
    expect(html).toContain('aria-label="Claude output"');
    expect(html).toContain('Inspect the file before starting another task');
  });
  it('renders managed output as plain text and shows uncertain interruption explicitly', () => {
    const html = renderToStaticMarkup(
      <RunHistory
        state={{
          ...state,
          runs: [{ ...run, runtime: 'codex', status: 'failed' }],
          activity: [
            { id: 1, runId: run.id, type: 'run.managedQueued', data: {}, createdAt: run.createdAt },
            {
              id: 2,
              runId: run.id,
              type: 'runner.progress',
              data: { data: { text: '<script>alert(1)</script>' } },
              createdAt: run.createdAt,
            },
            {
              id: 3,
              runId: run.id,
              type: 'run.interrupted',
              data: { outcome: 'unknown' },
              createdAt: run.createdAt,
            },
          ],
        }}
        sessionId="session-1"
        execute={async () => {}}
      />,
    );
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('Interrupted · outcome unknown.');
    expect(html).not.toContain('Stop task');
  });
  it.each(['created', 'running', 'cancelPending'] as const)(
    'offers honest managed %s controls',
    (status) => {
      const html = renderToStaticMarkup(
        <RunHistory
          state={{
            ...state,
            runs: [{ ...run, runtime: 'codex', status }],
            activity: [
              {
                id: 1,
                runId: run.id,
                type: 'run.managedQueued',
                data: {},
                createdAt: run.createdAt,
              },
            ],
          }}
          sessionId="session-1"
          execute={async () => {}}
        />,
      );
      if (status === 'cancelPending') {
        expect(html).toContain('Waiting for stop confirmation…');
        expect(html).toContain('disabled=""');
      } else {
        expect(html).toContain('Stop task');
        expect(html).not.toContain('disabled=""');
      }
      if (status === 'created') expect(html).toContain('Model has not started.');
    },
  );
  it('bounds rendered output even if the received activity exceeds normal runtime limits', () => {
    const html = renderToStaticMarkup(
      <RunHistory
        state={{
          ...state,
          activity: [
            {
              id: 1,
              runId: run.id,
              type: 'runner.progress',
              data: { data: { text: 'x'.repeat(70000) } },
              createdAt: run.createdAt,
            },
          ],
        }}
        sessionId="session-1"
      />,
    );
    expect(html).toContain('x'.repeat(65536));
    expect(html).not.toContain('x'.repeat(65537));
  });

  it.each(['inbox', 'activity'] as const)(
    'supports a distinct automatically connecting %s destination',
    (view) => {
      const html = renderToStaticMarkup(<App view={view} />);
      expect(html).toContain(
        `href="/${view === 'inbox' ? 'approvals' : view}" aria-current="page"`,
      );
      expect(html).toContain('Loading workspace state…');
      expect(html).not.toContain('Runtime execution unavailable');
      expect(html).not.toContain('aria-label="New project"');
      expect(html).not.toContain('projects-nav-container selected');
    },
  );

  it('uses plain sidebar labels and places Activity behind More', () => {
    const html = renderToStaticMarkup(
      <WorkspaceShell view="build">
        <main>Projects</main>
      </WorkspaceShell>,
    );
    expect(html).toContain('</svg>Approvals</a>');
    expect(html).toContain(
      'aria-label="Collapse sidebar" aria-expanded="true" aria-controls="workspace-navigation"',
    );
    expect(html).not.toContain('aria-label="Approvals,');
    expect(html).not.toContain('class="count"');
    expect(html).toContain('<details><summary>More</summary><a href="/activity"');
    expect(html).not.toMatch(/>Build<|>Inbox</);
  });

  it.each([false, true])(
    'shares a selected container between sibling Projects and New project controls (disabled: %s)',
    (disabled) => {
      const html = renderToStaticMarkup(
        <WorkspaceShell view="build" newProject={() => {}} newProjectDisabled={disabled}>
          <main />
        </WorkspaceShell>,
      );
      expect(html.match(/>Projects</g)).toHaveLength(1);
      expect(html).toContain(
        '<div class="projects-nav-container selected"><a href="/project" aria-current="page"',
      );
      expect(html).toContain(
        '</a><button type="button" class="icon-button" aria-label="New project"',
      );
      expect(html.includes('disabled=""')).toBe(disabled);
      expect(html).not.toContain('class="count"');
    },
  );

  it.each(['approved', 'denied', 'invalidated'] as const)(
    'keeps %s requests read-only',
    (status) => {
      const html = renderToStaticMarkup(
        <ApprovalCard
          approval={{ ...approval, status }}
          state={state}
          now={Date.parse('2026-10-24T12:00:00Z')}
          disabled={false}
          execute={async () => {}}
        />,
      );
      expect(html.match(/disabled=""/g)).toHaveLength(2);
      expect(html).toContain(`Request ${status}`);
    },
  );
});
