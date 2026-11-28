import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentComposer } from './agent';
import { createApi } from './api';
import type { PickedSkill } from './skill-picker';

const picked: PickedSkill = {
  id: 'e'.repeat(64),
  name: 'deploy',
  runtime: 'codex',
  contentHash: 'f'.repeat(64),
  configId: null,
};

function composer(props: Partial<Parameters<typeof AgentComposer>[0]> = {}) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AgentComposer
        id="composer-test"
        label="Message"
        value=""
        onChange={() => {}}
        onSubmit={() => {}}
        running={false}
        disabled={false}
        runtime="codex"
        onRuntime={() => {}}
        runtimeLocked={false}
        permission="ask"
        onPermission={() => {}}
        runtimes={undefined}
        placeholder="Message Codex"
        api={createApi()}
        skillScope={{ sessionId: 'session-1', restricted: false }}
        picked={null}
        onPicked={() => {}}
        {...props}
      />
    </QueryClientProvider>,
  );
}

describe('message composer with the skill picker', () => {
  it('is a combobox that starts closed, so it does not claim a listbox yet', () => {
    const html = composer();
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('role="listbox"');
    expect(html).not.toContain('skill-chip');
  });

  it('shows the picked skill as a removable chip above the textarea', () => {
    const html = composer({ picked });
    expect(html).toContain('class="skill-chip"');
    expect(html).toContain('/deploy');
    expect(html).toContain('aria-label="Remove skill deploy"');
    expect(html.indexOf('skill-chip')).toBeLessThan(html.indexOf('<textarea'));
  });

  it('stays a plain textarea without a picker, as the new-session composer does', () => {
    const html = composer({ api: undefined, onPicked: undefined, picked: null });
    expect(html).not.toContain('role="combobox"');
    expect(html).toContain('<textarea');
  });
});
