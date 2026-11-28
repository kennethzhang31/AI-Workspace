import type { WritingProposal } from '@ai-workspace/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createApi } from './api';
import { LibrarySetup } from './writing';
import { AiBar, AiPanel, type WritingAi } from './writing-ai';

describe('Writing view', () => {
  it('asks for a Library folder before anything else', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <LibrarySetup api={createApi()} root={null} />
      </QueryClientProvider>,
    );
    expect(html).toContain('Choose your Library folder');
    expect(html).toContain('Use this folder');
  });
});

describe('AI bar', () => {
  it('shows the model used for drafting and opens the settings', () => {
    const choice = (backend: 'chat' | 'codex', model: string | null) => ({ backend, model });
    const config = {
      settings: {
        actions: {
          draft: choice('chat', 'pro6000/qwen38-flash-next'),
          improve: choice('codex', null),
          check: choice('chat', 'm'),
          extract: choice('chat', 'm'),
        },
      },
      backends: [],
    };
    const html = renderToStaticMarkup(
      <AiBar
        ai={{ running: false, accepting: false } as WritingAi}
        config={config}
        onSettings={() => {}}
      />,
    );
    expect(html).toContain('Draft: Chat · pro6000/qwen38-flash-next');
    expect(html).toContain('Improve and Rewrite: Codex · runtime default');
  });
});

describe('AI panel', () => {
  const ai = (overrides: Partial<WritingAi>): WritingAi => ({
    proposal: null,
    running: false,
    accepting: false,
    error: '',
    run: async () => {},
    stop: () => {},
    discard: () => {},
    accept: async () => {},
    last: { current: null },
    checked: null,
    bible: null,
    bibleResult: null,
    info: '',
    applyOps: async () => {},
    dismissChecked: () => {},
    dismissBible: () => {},
    reveal: () => true,
    rewriteIssue: () => {},
    ...overrides,
  });
  const proposal: WritingProposal = {
    id: '00000000-0000-4000-8000-000000000000',
    action: 'improve',
    mode: null,
    path: 'F/Fics/T/Chapters/01 A.md',
    baseVersion: 'v',
    range: { from: 0, to: 10 },
    original: 'One old.\n\nTwo.',
    lead: '',
    trail: '',
    output: 'One new.\n\nTwo.',
    backend: 'chat',
    model: 'm',
    status: 'ready',
    error: null,
    context: [{ label: 'Scene card', chars: 12, sources: ['F/Fics/T/Chapters/01 A.md'] }],
    tools: [],
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  it('shows each changed paragraph with a choice, and what the AI saw', () => {
    const html = renderToStaticMarkup(
      <AiPanel ai={ai({ proposal })} config={undefined} onOpen={() => {}} />,
    );
    expect(html).toContain('Accept selected');
    expect(html).toContain('<del>old.</del>');
    expect(html).toContain('<ins>new.</ins>');
    expect(html).toContain('What the AI sees');
    expect(html).toContain('Scene card');
  });
  it('offers another backend after a refusal', () => {
    const html = renderToStaticMarkup(
      <AiPanel
        ai={ai({ proposal: { ...proposal, status: 'refused', output: '' } })}
        config={undefined}
        onOpen={() => {}}
      />,
    );
    expect(html).toContain('Try another backend');
    expect(html).toContain('Run again');
    expect(html).not.toContain('Accept');
  });
  it('lists continuity issues with their notes, and says when there are none', () => {
    const checked: WritingProposal = {
      ...proposal,
      action: 'check',
      report: {
        issues: [
          {
            quote: 'left arm',
            problem: 'Canon says it was lost.',
            notes: ['N/Canon/Characters/Sasuke.md'],
            severity: 'error',
            suggestion: 'Use the right arm.',
          },
          { quote: 'gone', problem: 'Odd.', notes: [], severity: 'warning', unlocated: true },
        ],
      },
    };
    const html = renderToStaticMarkup(
      <AiPanel ai={ai({ checked })} config={undefined} onOpen={() => {}} />,
    );
    expect(html).toContain('Continuity');
    expect(html).toContain('Canon says it was lost.');
    expect(html).toContain('Sasuke');
    expect(html).toContain('Rewrite with this fix');
    expect(html).toContain('not found in the passage');
    expect(html.match(/Rewrite with this fix/g)).toHaveLength(1);
    const none = renderToStaticMarkup(
      <AiPanel
        ai={ai({ checked: { ...checked, report: { issues: [] } } })}
        config={undefined}
        onOpen={() => {}}
      />,
    );
    expect(none).toContain('No issues found.');
  });
  it('shows each proposed bible change with a checkbox', () => {
    const bible: WritingProposal = {
      ...proposal,
      action: 'extract',
      report: {
        rejected: ['Change 2: no note named X'],
        ops: [
          {
            kind: 'alias',
            note: 'Sasuke',
            alias: 'Avenger',
            target: 'N/Fics/T/Characters/Sasuke.md',
            creates: true,
            baseVersion: null,
            preview: 'Sasuke › alias: Avenger (a fic note is created)',
          },
        ],
      },
    };
    const html = renderToStaticMarkup(
      <AiPanel ai={ai({ bible })} config={undefined} onOpen={() => {}} />,
    );
    expect(html).toContain('Update bible');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('Apply selected');
    expect(html).toContain('alias: Avenger');
    expect(html).toContain('1 suggested change skipped');
    expect(html).toContain('canon is not edited');
  });
  it('shows a plain progress line while a check runs', () => {
    const html = renderToStaticMarkup(
      <AiPanel
        ai={ai({
          proposal: { ...proposal, action: 'check', status: 'streaming', output: '{"issues":' },
        })}
        config={undefined}
        onOpen={() => {}}
      />,
    );
    expect(html).toContain('Checking…');
    expect(html).not.toContain('{&quot;issues');
  });
});
