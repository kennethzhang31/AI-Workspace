import type { Approval, Run, Session, WorkspaceState } from '@ai-workspace/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import {
  App,
  ApprovalCard,
  ManagedTaskForm,
  RunHistory,
  SessionLinks,
  WorkspaceShell,
} from './app';
import { ChatLinks, ChatReply } from './chat';
import { chatDeleteMessage, deleteChatWithConfirm, deleteSessionWithConfirm } from './delete';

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

  it('shares a selected container between Projects and its group toggle', () => {
    const html = renderToStaticMarkup(
      <WorkspaceShell view="build">
        <main />
      </WorkspaceShell>,
    );
    expect(html.match(/>Projects</g)).toHaveLength(1);
    expect(html).toContain(
      '<div class="projects-nav-container selected"><a href="/project" aria-current="page"',
    );
    expect(html).toContain(
      '</a><button type="button" class="icon-button group-toggle" aria-label="Hide projects" aria-expanded="true"',
    );
    expect(html).not.toContain('aria-label="New project"');
    expect(html).not.toContain('class="count"');
  });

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

describe('sidebar deletion', () => {
  const session = (id: string, title: string, parentSessionId: string | null = null): Session => ({
    id,
    projectId: 'project-1',
    title,
    createdAt: '2026-10-24T11:00:00Z',
    parentSessionId,
  });
  const coordinator = session('coord', 'Ship it');
  const worker = session('worker', 'Write code', 'coord');
  const chat = {
    id: 'chat-1',
    projectId: null,
    title: 'Notes',
    modelId: 'model',
    activeResponseId: null,
    createdAt: '2026-10-24T11:00:00Z',
    updatedAt: '2026-10-24T11:00:00Z',
  };
  /** A fake of the two delete calls, recording each request in order. */
  function fakeApi(calls: string[], dirtyFirst = false) {
    let dirty = dirtyFirst;
    return {
      deleteSession: async (id: string, force = false) => {
        calls.push(force ? `session:${id}:force` : `session:${id}`);
        if (dirty && !force) {
          dirty = false;
          throw new ApiError(409, 'The worktree has uncommitted changes.', 'worktree_dirty');
        }
        // The engine reports the whole tree it removed; the client takes that, not a guess.
        return { deleted: true as const, sessionIds: [id, 'worker'] };
      },
      deleteChat: async (id: string) => {
        calls.push(`chat:${id}`);
        return { deleted: true as const };
      },
    };
  }

  it('puts a delete button beside top-level session rows only, never inside the row button', () => {
    const html = renderToStaticMarkup(
      <SessionLinks
        rows={[
          { session: coordinator, depth: 0 },
          { session: worker, depth: 1 },
        ]}
        selectedId="worker"
        states={new Map()}
        open={() => {}}
        remove={() => {}}
      />,
    );
    expect(html.match(/aria-label="Delete session Ship it"/g)).toHaveLength(1);
    expect(html).not.toContain('Delete session Write code');
    expect(html).toMatch(
      /<div class="session-row"><button type="button" class="session-option[^"]*"[^>]*>(?:(?!<\/button>)[\s\S])*<\/button><button type="button" class="icon-button session-delete" aria-label="Delete session Ship it"/,
    );
    // The row button itself contains no delete control.
    expect(html).not.toMatch(/<button[^>]*session-option[^>]*>(?:(?!<\/button>)[\s\S])*Delete/);
  });

  it('shows thinking collapsed above the answer, labelled by stream state, and hides it when empty', () => {
    const reply = {
      id: 'reply-1',
      conversationId: 'chat-1',
      sequence: 2,
      role: 'assistant' as const,
      status: 'streaming' as const,
      content: '',
      thinking: 'Weigh the options\n\nThen answer',
      tools: [],
      modelId: 'fake-model',
      errorCode: null,
      createdAt: '',
      updatedAt: '',
    };
    const streaming = renderToStaticMarkup(<ChatReply message={reply} />);
    expect(streaming).toContain('<details class="chat-thinking">');
    expect(streaming).not.toContain(' open');
    expect(streaming).toContain('<summary>Thinking…</summary>');
    expect(streaming).toContain('Weigh the options\n\nThen answer');
    expect(streaming).not.toContain('Waiting for reply…');
    const answered = renderToStaticMarkup(
      <ChatReply message={{ ...reply, status: 'complete', content: '\n\nFinal answer' }} />,
    );
    expect(answered).toContain('<summary>Thought process</summary>');
    expect(answered).toContain('<p>Final answer</p>');
    const failed = renderToStaticMarkup(
      <ChatReply message={{ ...reply, status: 'failed', content: '' }} />,
    );
    expect(failed).toContain('<summary>Thought process</summary>');
    expect(failed).toContain('No reply content');
    const bare = renderToStaticMarkup(
      <ChatReply message={{ ...reply, status: 'streaming', thinking: '' }} />,
    );
    expect(bare).not.toContain('chat-thinking');
    expect(bare).toContain('Waiting for reply…');
    expect(
      renderToStaticMarkup(<ChatReply message={{ ...reply, status: 'complete', thinking: '' }} />),
    ).not.toContain('chat-thinking');
  });
  it('shows tool calls as collapsed rows with escaped arguments and results', () => {
    const reply = {
      id: 'reply-2',
      conversationId: 'chat-1',
      sequence: 2,
      role: 'assistant' as const,
      status: 'streaming' as const,
      content: 'Done',
      thinking: '',
      tools: [
        {
          id: 'call_1',
          name: 'web_fetch',
          arguments: '{"url":"https://example.com"}',
          status: 'ok' as const,
          result: '<script>alert(1)</script>',
        },
        {
          id: 'call_2',
          name: 'get_current_time',
          arguments: '{}',
          status: 'running' as const,
          result: '',
        },
      ],
      modelId: 'fake-model',
      errorCode: null,
      createdAt: '',
      updatedAt: '',
    };
    const html = renderToStaticMarkup(<ChatReply message={reply} />);
    expect(html).toContain('<details class="chat-tool">');
    expect(html).not.toContain('<details class="chat-tool" open');
    expect(html).toContain('web_fetch');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('Running…');
    expect(renderToStaticMarkup(<ChatReply message={{ ...reply, tools: [] }} />)).not.toContain(
      'chat-tool',
    );
  });
  it('renders assistant replies as Markdown and keeps user messages literal', () => {
    const base = {
      id: 'message',
      conversationId: 'conversation',
      sequence: 1,
      status: 'complete' as const,
      thinking: '',
      tools: [],
      modelId: 'fake-model',
      errorCode: null,
      createdAt: '',
      updatedAt: '',
    };
    const content = '**bold** [link](https://example.com) <script>alert(1)</script>\n\n- item';
    const assistant = renderToStaticMarkup(
      <ChatReply message={{ ...base, role: 'assistant', content }} />,
    );
    expect(assistant).toContain('<strong>bold</strong>');
    expect(assistant).toContain('target="_blank"');
    expect(assistant).toContain('<li>item</li>');
    expect(assistant).not.toContain('<script');
    const user = renderToStaticMarkup(<ChatReply message={{ ...base, role: 'user', content }} />);
    expect(user).toContain('**bold**');
    expect(user).not.toContain('<strong>');
    expect(user).not.toContain('<script');
  });
  it('gives each chat row a delete button labelled with its title, outside the row button', () => {
    const html = renderToStaticMarkup(
      <ChatLinks chats={[chat]} open={() => {}} remove={() => {}} />,
    );
    expect(html).toContain('aria-label="Delete chat Notes"');
    expect(html).not.toMatch(/<button[^>]*session-option[^>]*>(?:(?!<\/button>)[\s\S])*Delete/);
  });

  it('makes no request when the confirm is cancelled', async () => {
    const calls: string[] = [];
    const outcome = await deleteSessionWithConfirm(
      fakeApi(calls),
      { id: 'coord', title: 'Ship it', workers: 1, worktree: true },
      () => false,
    );
    expect(outcome).toEqual({ outcome: 'cancelled' });
    expect(calls).toEqual([]);
    expect(
      await deleteChatWithConfirm(fakeApi(calls), { id: 'chat-1', title: 'Notes' }, () => false),
    ).toEqual({ outcome: 'cancelled' });
    expect(calls).toEqual([]);
  });

  it('names the workers, the worktree and the lost work before deleting', async () => {
    const asked: string[] = [];
    const calls: string[] = [];
    const outcome = await deleteSessionWithConfirm(
      fakeApi(calls, true),
      { id: 'coord', title: 'Ship it', workers: 2, worktree: true },
      (text) => {
        asked.push(text);
        return true;
      },
    );
    expect(asked[0]).toContain('Its 2 workers are deleted too.');
    expect(asked[0]).toContain('Its worktree directory is removed. The branch is kept.');
    expect(asked[0]).toContain('cannot be undone');
    expect(asked[1]).toContain('uncommitted changes');
    // The dirty case asks again, then retries once with force.
    expect(calls).toEqual(['session:coord', 'session:coord:force']);
    expect(outcome).toEqual({ outcome: 'deleted', sessionIds: ['coord', 'worker'] });
  });

  it('keeps the uncommitted work when the second confirm is cancelled', async () => {
    const calls: string[] = [];
    const answers = [true, false];
    const outcome = await deleteSessionWithConfirm(
      fakeApi(calls, true),
      { id: 'coord', title: 'Ship it', workers: 0, worktree: true },
      () => answers.shift() ?? false,
    );
    expect(outcome).toEqual({ outcome: 'cancelled' });
    expect(calls).toEqual(['session:coord']);
  });

  it('describes the chat delete as permanent', () => {
    expect(chatDeleteMessage('Notes')).toContain('cannot be undone');
  });
});
