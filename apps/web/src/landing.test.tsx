import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Landing } from './landing';

describe('workspace welcome', () => {
  it('offers workspace destinations and an honest empty project state', () => {
    const html = renderToStaticMarkup(<Landing projects={[]} />);
    expect(html).toContain('<h1>Workspace</h1>');
    expect(html).toMatch(/href="\/project"[^>]*><strong>Open projects/);
    for (const path of ['/agents', '/approvals', '/activity']) {
      expect(html).toContain(`href="${path}"`);
    }
    expect(html).toContain('No projects yet.');
  });

  it('lists real projects newest first without mutating workspace data', () => {
    const projects = [
      { id: 'old', name: 'Older project', path: null, instructions: '', createdAt: '2026-01-01' },
      {
        id: 'new',
        name: 'Newer project',
        path: '/repo',
        instructions: '',
        createdAt: '2026-02-01',
      },
    ];
    const html = renderToStaticMarkup(<Landing projects={projects} />);
    expect(html.indexOf('Newer project')).toBeLessThan(html.indexOf('Older project'));
    expect(html).toContain('href="/project/new"');
    expect(projects[0]?.id).toBe('old');
  });

  it('shows the figures from live state, with waiting approvals flagged', () => {
    const html = renderToStaticMarkup(<Landing projects={[]} sessions={3} approvals={2} />);
    expect(html).toMatch(/data-attention="true"[^>]*><dt>Approvals waiting<\/dt><dd>2<\/dd>/);
    expect(html).toContain('<dt>Sessions</dt><dd>3</dd>');
    expect(html).toContain('<dt>Projects</dt><dd>0</dd>');
  });
});
