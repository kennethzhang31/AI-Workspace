import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createApi } from './api';
import { LibrarySetup } from './writing';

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
