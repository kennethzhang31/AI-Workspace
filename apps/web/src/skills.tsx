import type { AgentRuntime, Project, SkillDetail, SkillMetadata } from '@ai-workspace/shared';
import { runtimeName } from '@ai-workspace/shared';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import type { createApi } from './api';
import './skills.css';

type Api = ReturnType<typeof createApi>;
type RuntimeFilter = 'all' | AgentRuntime;

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : 'The skills could not be loaded.';

/** Where each runtime looks, in plain words, for the empty state. */
const folders = (
  <>
    Claude Code reads <code>~/.claude/skills</code> and <code>.claude/skills</code> in a project.
    Codex reads <code>~/.agents/skills</code>, <code>~/.codex/skills</code>, and{' '}
    <code>.agents/skills</code> or <code>.codex/skills</code> in a project. OpenCode reads{' '}
    <code>~/.agents/skills</code>, <code>~/.config/opencode/skills</code>, and{' '}
    <code>.agents/skills</code> or <code>.opencode/skills</code> in a project.
  </>
);

/** Skills your runtimes can run: a read-only list, grouped, with the SKILL.md text on request. */
export function SkillsView({ api, projects }: { api: Api; projects: Project[] }) {
  const [projectId, setProjectId] = useState('');
  const [runtime, setRuntime] = useState<RuntimeFilter>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['skills', projectId || null],
    queryFn: ({ signal }) => api.skills(projectId || undefined, signal),
  });
  const detail = useQuery({
    queryKey: ['skill', selectedId, projectId || null],
    queryFn: ({ signal }) => api.skill(selectedId ?? '', projectId || undefined, signal),
    enabled: !!selectedId,
  });
  return (
    <SkillsPanel
      projects={projects}
      projectId={projectId}
      onProject={(next) => {
        setProjectId(next);
        setSelectedId(null);
      }}
      runtime={runtime}
      onRuntime={setRuntime}
      search={search}
      onSearch={setSearch}
      skills={list.data}
      loading={list.isPending}
      error={list.isError ? errorText(list.error) : null}
      selectedId={selectedId}
      onSelect={setSelectedId}
      detail={detail.data ?? null}
      detailLoading={!!selectedId && detail.isPending}
      detailError={detail.isError ? errorText(detail.error) : null}
    />
  );
}

/** The page without its data: filters, the grouped list and the selected skill's detail. */
export function SkillsPanel({
  projects,
  projectId,
  onProject,
  runtime,
  onRuntime,
  search,
  onSearch,
  skills,
  loading,
  error,
  selectedId,
  onSelect,
  detail,
  detailLoading,
  detailError,
}: {
  projects: Pick<Project, 'id' | 'name'>[];
  projectId: string;
  onProject?: (projectId: string) => void;
  runtime: RuntimeFilter;
  onRuntime?: (runtime: RuntimeFilter) => void;
  search: string;
  onSearch?: (search: string) => void;
  skills: SkillMetadata[] | undefined;
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  onSelect?: (id: string) => void;
  detail: SkillDetail | null;
  detailLoading: boolean;
  detailError: string | null;
}) {
  const needle = search.trim().toLowerCase();
  const visible = (skills ?? []).filter(
    (skill) =>
      (runtime === 'all' || skill.runtime === runtime) &&
      (!needle ||
        skill.name.toLowerCase().includes(needle) ||
        skill.description.toLowerCase().includes(needle)),
  );
  const groups: [string, SkillMetadata[]][] = [
    ['Personal', visible.filter((skill) => skill.scope === 'personal')],
    ['Project', visible.filter((skill) => skill.scope === 'project')],
  ];
  return (
    <div className="skills-page">
      <div className="skills-toolbar">
        <label className="skills-field">
          <span>Project</span>
          <select value={projectId} onChange={(event) => onProject?.(event.target.value)}>
            <option value="">Personal skills only</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
        <label className="skills-field skills-search">
          <span>Search</span>
          <input
            type="search"
            value={search}
            placeholder="Name or description"
            onChange={(event) => onSearch?.(event.target.value)}
          />
        </label>
        <fieldset className="skills-runtimes">
          <legend className="visually-hidden">Runtime</legend>
          {(['all', 'claude', 'codex', 'opencode'] as const).map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={runtime === item}
              onClick={() => onRuntime?.(item)}
            >
              {item === 'all' ? 'All' : runtimeName(item)}
            </button>
          ))}
        </fieldset>
      </div>
      <div className="skills-layout">
        <section className="skills-list" aria-label="Skills">
          {error ? (
            <p role="alert" className="error">
              {error}
            </p>
          ) : loading ? (
            <p className="muted">Loading skills…</p>
          ) : !skills?.length ? (
            <div className="skills-empty">
              <p>No skills found yet.</p>
              <p className="muted">{folders}</p>
            </div>
          ) : !visible.length ? (
            <p className="muted">No skills match this filter.</p>
          ) : (
            groups
              .filter(([, items]) => items.length)
              .map(([title, items]) => (
                <div key={title} className="skills-group">
                  <h2>{title}</h2>
                  <ul>
                    {items.map((skill) => (
                      <li key={skill.id}>
                        <button
                          type="button"
                          className="skill-row"
                          aria-pressed={selectedId === skill.id}
                          onClick={() => onSelect?.(skill.id)}
                        >
                          <span className="skill-row-head">
                            <span className="skill-name">{skill.name}</span>
                            <span
                              className="runtime-mark"
                              data-runtime={skill.runtime}
                              aria-hidden="true"
                            />
                            <span className="skill-runtime">{runtimeName(skill.runtime)}</span>
                            {skill.status === 'invalid' && (
                              <span className="skill-tag">Invalid</span>
                            )}
                            {skill.ambiguous && <span className="skill-tag">Ambiguous</span>}
                          </span>
                          {skill.description && (
                            <span className="skill-description">{skill.description}</span>
                          )}
                          {skill.error && <span className="skill-issue">{skill.error}</span>}
                          {skill.ambiguous && (
                            <span className="skill-issue">
                              Claude Code sees two skills with this name, so neither can be picked.
                            </span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))
          )}
        </section>
        <section className="skill-detail" aria-label="Skill detail">
          <SkillDetailView
            detail={detail}
            loading={detailLoading}
            error={detailError}
            hasSelection={!!selectedId}
          />
        </section>
      </div>
    </div>
  );
}

function SkillDetailView({
  detail,
  loading,
  error,
  hasSelection,
}: {
  detail: SkillDetail | null;
  loading: boolean;
  error: string | null;
  hasSelection: boolean;
}): ReactNode {
  if (!hasSelection) return <p className="muted">Choose a skill to read its SKILL.md.</p>;
  if (error)
    return (
      <p role="alert" className="error">
        {error}
      </p>
    );
  if (loading || !detail) return <p className="muted">Loading skill…</p>;
  return (
    <>
      <h2>{detail.name}</h2>
      {detail.description && <p>{detail.description}</p>}
      <dl className="skill-facts">
        <dt>Runtime</dt>
        <dd>{runtimeName(detail.runtime)}</dd>
        <dt>Scope</dt>
        <dd>{detail.scope === 'personal' ? 'Personal' : 'Project'}</dd>
        <dt>Status</dt>
        <dd>
          {detail.status === 'ok' ? 'Ready to pick' : `Invalid: ${detail.error ?? 'unreadable'}`}
          {detail.ambiguous && ' · Ambiguous, so it cannot be picked'}
        </dd>
        <dt>Location</dt>
        <dd className="mono">{detail.path}</dd>
      </dl>
      {/* Plain text on purpose: the file is shown as written, never rendered as HTML. */}
      <pre className="skill-body">{detail.body}</pre>
    </>
  );
}
