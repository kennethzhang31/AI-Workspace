import type { AgentListing } from '@ai-workspace/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createApi } from './api';
import { AgentLibrary, CoordinatorGuidanceForm } from './orchestration';

const guidance = (body: string, problem: string | null = null) => ({
  body,
  problem,
  exists: body !== '',
  limit: 8192,
});
const library = (agents: AgentListing[], state = guidance('')) => {
  const client = new QueryClient();
  client.setQueryData(['coordinator-guidance'], state);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AgentLibrary api={createApi()} agents={agents} onChange={() => {}} />
    </QueryClientProvider>,
  );
};

describe('the coordinator card in the agent library', () => {
  it('is a card you can edit, with an empty state that says it adds to the built-in rules', () => {
    const html = library([]);
    expect(html).toContain('aria-label="Edit coordinator guidance"');
    expect(html).toContain('coordinator-card');
    expect(html).toContain('added to the built-in coordinator rules');
    expect(html).toContain('coordinator.md');
    expect(html).toContain('0 of 8,192 bytes');
    // Only the agent count, not the coordinator, is in the heading.
    expect(html).toContain('<span class="count">0</span>');
  });

  it('shows the first line of what is saved and its size', () => {
    const html = library([], guidance('Prefer small tasks.\nAnd tests.'));
    expect(html).toContain('Prefer small tasks.');
    expect(html).not.toContain('No standing guidance yet');
    expect(html).toContain('30 of 8,192 bytes');
  });

  it('shows a problem with the file on the card, not the empty state', () => {
    const html = library([], guidance('', 'coordinator.md is not a text file'));
    expect(html).toContain('coordinator.md is not a text file');
  });

  it('cannot be opened before the saved text has loaded, so a save cannot blank it', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <AgentLibrary api={createApi()} agents={[]} onChange={() => {}} />
      </QueryClientProvider>,
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Edit coordinator guidance"/);
    expect(html).toContain('Loading…');
    expect(html).not.toContain('No standing guidance yet');
  });

  it('has no delete action, runtime or model on the card', () => {
    const html = library([]);
    expect(html).not.toMatch(/delete|Delete|Remove/);
    expect(html).not.toMatch(/Claude|Codex|model/i);
  });
});

describe('the coordinator guidance form', () => {
  const form = (state = guidance('Short.')) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <CoordinatorGuidanceForm api={createApi()} current={state} onDone={() => {}} />
      </QueryClientProvider>,
    );

  it('surfaces the size limit and what the guidance can and cannot do', () => {
    const html = form();
    expect(html).toContain('6 of 8,192 bytes');
    expect(html).toContain('adds to the built-in coordinator rules');
    expect(html).toContain('cannot change them or');
    expect(html).toContain('chosen per session');
    expect(html).not.toContain('<select');
    expect(html).not.toMatch(/delete|Delete/);
  });

  it('shows a problem with the file on disk, and refuses to save past the limit', () => {
    expect(form(guidance('x', 'coordinator.md is longer than 8 KB'))).toContain(
      'coordinator.md is longer than 8 KB',
    );
    const long = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <CoordinatorGuidanceForm
          api={createApi()}
          current={guidance('x'.repeat(9000))}
          onDone={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(long).toContain('too long to save');
    expect(long).toContain('808 over the 8,192 byte limit');
    const exact = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <CoordinatorGuidanceForm
          api={createApi()}
          current={guidance('x'.repeat(8192))}
          onDone={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(exact).toContain('8,192 of 8,192 bytes (at the limit)');
    expect(exact).not.toContain('too long');
    expect(long).toMatch(/<button[^>]*disabled/);
  });
});
