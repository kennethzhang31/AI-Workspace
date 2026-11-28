import type { WritingProposal } from '@ai-workspace/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createApi } from './api';
import { LibrarySetup } from './writing';
import { AiPanel, type WritingAi } from './writing-ai';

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
    const html = renderToStaticMarkup(<AiPanel ai={ai({ proposal })} config={undefined} />);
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
      />,
    );
    expect(html).toContain('Try another backend');
    expect(html).toContain('Run again');
    expect(html).not.toContain('Accept');
  });
});
