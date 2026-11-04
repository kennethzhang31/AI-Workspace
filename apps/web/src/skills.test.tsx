import type { SkillDetail, SkillMetadata } from '@ai-workspace/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SkillsPanel } from './skills';

const hash = 'd'.repeat(64);
const base = {
  projectId: '',
  projects: [{ id: 'p1', name: 'Lab' }],
  runtime: 'all' as const,
  search: '',
  selectedId: null,
  detail: null,
  detailLoading: false,
  detailError: null,
  loading: false,
  error: null,
};
const row = (overrides: Partial<SkillMetadata> & { id: string; name: string }): SkillMetadata => ({
  description: `Does ${overrides.name}.`,
  runtime: 'codex',
  scope: 'personal',
  path: `/home/u/.agents/skills/${overrides.name}/SKILL.md`,
  contentHash: hash,
  status: 'ok',
  error: null,
  ambiguous: false,
  ...overrides,
});
const render = (props: Partial<Parameters<typeof SkillsPanel>[0]>) =>
  renderToStaticMarkup(<SkillsPanel {...base} skills={[]} {...props} />);

describe('skills page', () => {
  it('groups personal and project skills and shows invalid and ambiguous reasons', () => {
    const html = render({
      skills: [
        row({ id: 'a', name: 'deploy' }),
        row({ id: 'b', name: 'local', scope: 'project', runtime: 'claude' }),
        row({
          id: 'c',
          name: 'broken',
          status: 'invalid',
          error: 'Missing description in the frontmatter',
        }),
        row({ id: 'd', name: 'twin', runtime: 'claude', ambiguous: true }),
      ],
    });
    expect(html.indexOf('<h2>Personal</h2>')).toBeLessThan(html.indexOf('<h2>Project</h2>'));
    expect(html).toContain('Missing description in the frontmatter');
    expect(html).toContain('Claude Code sees two skills with this name');
    expect(html).toContain('Invalid');
    expect(html).toContain('<legend class="visually-hidden">Runtime</legend>');
  });

  it('says what to do when there are no skills, and what a filter hides', () => {
    expect(render({ skills: [] })).toContain('No skills found yet.');
    expect(render({ skills: [] })).toContain('~/.claude/skills');
    expect(render({ skills: [row({ id: 'a', name: 'deploy' })], search: 'zzz' })).toContain(
      'No skills match this filter.',
    );
  });

  it('shows loading and error states, and a placeholder until a skill is chosen', () => {
    expect(render({ loading: true })).toContain('Loading skills…');
    expect(render({ error: 'Engine unreachable' })).toContain('role="alert"');
    expect(render({ skills: [] })).toContain('Choose a skill to read its SKILL.md.');
  });

  it('shows SKILL.md as plain text: markup in it is escaped, never rendered', () => {
    const detail: SkillDetail = {
      ...row({ id: 'a', name: 'deploy' }),
      body: '# Deploy\n<img src="https://example.com/x.png" onerror="alert(1)"><script>x</script>',
    };
    const html = render({
      skills: [row({ id: 'a', name: 'deploy' })],
      selectedId: 'a',
      detail,
    });
    expect(html).toContain('<pre class="skill-body">');
    expect(html).toContain('&lt;img src=&quot;https://example.com/x.png&quot;');
    expect(html).not.toContain('<img ');
    expect(html).not.toContain('<script>');
  });

  it('has no install, edit or delete controls', () => {
    const html = render({
      skills: [row({ id: 'a', name: 'deploy' })],
      selectedId: 'a',
      detail: { ...row({ id: 'a', name: 'deploy' }), body: 'x' },
    });
    expect(html).not.toMatch(/Install|Remove|Delete|Save|Edit/);
  });
});
