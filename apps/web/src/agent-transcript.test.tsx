import type { AgentItem, AgentListing, AgentSession, AgentTask } from '@ai-workspace/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { groupSummary, Turn, WorkGroup } from './agent';
import { AgentActivity } from './orchestration';

const item = (id: string, overrides: Partial<AgentItem> & { data?: AgentItem['data'] }) =>
  ({
    id,
    kind: 'tool',
    status: 'completed',
    text: '',
    detail: '',
    data: {},
    ...overrides,
  }) as unknown as AgentItem;
const session = { runtime: 'claude', model: '' } as unknown as AgentSession;
const turn = (items: AgentItem[], live = false) =>
  renderToStaticMarkup(<Turn items={items} session={session} live={live} root={null} />);
const tool = (id: string, name: string, workspace = true) =>
  item(id, { text: name, data: { tool: name, workspace } });

describe('delegation plumbing in the transcript', () => {
  it('collapses engine and coordinator messages instead of showing a user bubble', () => {
    const engine = turn([
      item('1', { kind: 'user', text: 'Update:\n  a', data: { origin: 'engine' } }),
    ]);
    expect(engine).toContain('<details class="delegation-note">');
    expect(engine).toContain('Task update');
    expect(engine).toContain('Update:\n  a');
    expect(engine).not.toContain('user-message');
    expect(engine).not.toContain('Copy');
    const brief = turn([
      item('2', { kind: 'user', text: 'Do it', data: { origin: 'coordinator' } }),
    ]);
    expect(brief).toContain('Task from coordinator');
    expect(brief).not.toContain('user-message');
  });

  it('keeps ordinary user messages as bubbles', () => {
    for (const data of [{}, { origin: 'human' }] as AgentItem['data'][]) {
      const html = turn([item('1', { kind: 'user', text: 'Hello', data })]);
      expect(html).toContain('user-message');
      expect(html).not.toContain('delegation-note');
    }
  });

  it('counts delegations apart from tool calls', () => {
    const items = [tool('1', 'task_delegate'), tool('2', 'task_delegate'), tool('3', 'task_wait')];
    expect(groupSummary(items)).toBe('Delegated 2 tasks · Used 1 tool call');
    expect(groupSummary([tool('1', 'task_delegate')])).toBe('Delegated 1 task');
    expect(groupSummary([tool('1', 'Read', false)])).toBe('Used 1 tool call');
    const failed = item('4', {
      text: 'task_delegate',
      status: 'failed',
      data: { tool: 'task_delegate', workspace: true },
    });
    expect(groupSummary([tool('1', 'task_delegate'), failed])).toBe(
      'Delegated 1 task · Used 1 tool call',
    );
  });

  it('opens a live group unless every item is a workspace tool', () => {
    const open = (items: AgentItem[]) =>
      renderToStaticMarkup(<WorkGroup items={items} live root={null} />).includes('open=""');
    expect(open([tool('1', 'task_delegate'), tool('2', 'task_wait')])).toBe(false);
    expect(open([tool('1', 'task_delegate'), tool('2', 'Read', false)])).toBe(false);
    expect(
      open([
        tool('1', 'task_delegate'),
        item('2', { kind: 'reasoning', text: 'hm', detail: 'hm' }),
      ]),
    ).toBe(false);
    expect(open([tool('1', 'Read', false), tool('2', 'task_wait')])).toBe(true);
  });
});

describe('AgentActivity', () => {
  const task = (overrides: Partial<AgentTask>) =>
    ({
      id: 't1',
      workerSessionId: 'w1',
      configId: 'c1',
      title: 'Map the engine',
      status: 'running',
      blockedBy: null,
      createdAt: '2026-11-04T10:00:00.000Z',
      ...overrides,
    }) as AgentTask;
  const configs = [{ id: 'c1', name: 'Explorer' }] as AgentListing[];
  const now = Date.parse('2026-11-04T10:01:12.000Z');
  const render = (tasks: AgentTask[]) =>
    renderToStaticMarkup(
      <AgentActivity tasks={tasks} configs={configs} openSession={() => {}} now={now} />,
    );

  it('shows agent, task, status, elapsed time and an open button', () => {
    const html = render([task({})]);
    expect(html).toContain('Explorer');
    expect(html).toContain('Map the engine');
    expect(html).toContain('Working');
    expect(html).toContain('1m 12s');
    expect(html).toContain('aria-label="Open worker session for Map the engine"');
  });

  it('shows elapsed time only for running and awaiting tasks', () => {
    expect(render([task({ status: 'awaiting' })])).toContain('1m 12s');
    for (const status of ['queued', 'reported', 'interrupted'] as const)
      expect(render([task({ status })])).not.toContain('1m 12s');
  });

  it('shows the latest step, or says honestly that nothing new has appeared', () => {
    const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
    const step = (kind: string, text: string, secondsAgo: number) =>
      task({ latestActivity: { kind, text, at: at(secondsAgo) } });
    const fresh = render([step('command', '/bin/bash -lc "sed -n 1,80p schema.ts"', 3)]);
    expect(fresh).toContain('Working · sed -n 1,80p schema.ts · 1m 12s');
    const paths = renderToStaticMarkup(
      <AgentActivity
        tasks={[step('fileChange', '/repo/src/a.ts, /repo/src/b.ts', 3)]}
        configs={configs}
        root="/repo"
        openSession={() => {}}
        now={now}
      />,
    );
    expect(paths).toContain('src/a.ts, src/b.ts');
    const quiet = render([step('command', 'ls', 40)]);
    expect(quiet).toContain('Working · No new steps for 40s · 1m 12s');
    expect(quiet).not.toContain('>ls<');
    expect(render([task({})])).toContain('Working · 1m 12s');
    // Only a running task reports steps; a long line is clipped to a short phrase.
    expect(render([{ ...step('command', 'ls', 3), status: 'queued' }])).not.toContain('ls ·');
    expect(render([step('command', `echo ${'x'.repeat(200)}`, 3)])).toContain('…');
    // The row keeps its title and button on a phone: the meta text is one shrinkable span.
    expect(fresh).toContain('class="activity-meta"');
    expect(fresh).toContain('class="activity-title"');
  });

  it('labels reported tasks as in review, blocked tasks by their blocker, and falls back to the config id', () => {
    const blocker = task({ id: 't0', title: 'Contract' });
    const html = render([
      task({ status: 'reported', configId: 'gone' }),
      task({ id: 't2', title: 'Later', blockedBy: 't0' }),
      blocker,
    ]);
    expect(html).toContain('In review');
    expect(html).toContain('gone');
    expect(html).toContain('Waiting for Contract');
  });
});
