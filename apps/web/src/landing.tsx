import type { Project } from '@ai-workspace/shared';
import type { MouseEvent } from 'react';
import type { WorkspaceView } from './app';
import { HomeStage } from './stage';
import './landing.css';

const destinations = [
  ['build', '/project', 'Open projects', 'Create a project or continue a session'],
  ['chat', '/chat', 'Chat', 'Your saved conversations'],
  ['agents', '/agents', 'Agents', 'Reusable agent definitions'],
  ['inbox', '/approvals', 'Approvals', 'Requests that need your decision'],
  ['activity', '/activity', 'Activity', 'Changes across your workspace'],
] as const;

export function Landing({
  projects,
  sessions,
  approvals,
  navigate,
}: {
  projects?: Project[];
  sessions?: number;
  approvals?: number;
  navigate?: (view: WorkspaceView, projectId?: string) => void;
}) {
  const follow = (event: MouseEvent<HTMLAnchorElement>, view: WorkspaceView, id?: string) => {
    if (navigate && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      navigate(view, id);
    }
  };
  return (
    <div className="home-dashboard">
      <header className="page-title">
        <div>
          <h1>Workspace</h1>
          <p className="muted">
            Your projects, agent sessions and pending approvals on this machine
          </p>
        </div>
      </header>
      {projects && (
        <dl className="home-readout" aria-label="Workspace status">
          <div data-attention={approvals ? 'true' : undefined}>
            <dt>Approvals waiting</dt>
            <dd>{approvals ?? 0}</dd>
          </div>
          <div>
            <dt>Sessions</dt>
            <dd>{sessions ?? 0}</dd>
          </div>
          <div>
            <dt>Projects</dt>
            <dd>{projects.length}</dd>
          </div>
        </dl>
      )}
      <div className="home-columns">
        <section aria-labelledby="home-links-title">
          <h2 id="home-links-title">Quick links</h2>
          <div className="home-links">
            {destinations.map(([view, path, title, description]) => (
              <a
                className="home-link"
                key={view}
                href={path}
                onClick={(event) => follow(event, view)}
              >
                <strong>{title}</strong>
                <span className="muted">{description}</span>
              </a>
            ))}
          </div>
        </section>
        {projects && (
          <section className="home-projects" aria-labelledby="home-projects-title">
            <h2 id="home-projects-title">Recent projects</h2>
            {projects.length ? (
              <ul className="home-project-list">
                {[...projects]
                  .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                  .slice(0, 5)
                  .map((project) => (
                    <li key={project.id}>
                      <a
                        href={`/project/${encodeURIComponent(project.id)}`}
                        onClick={(event) => follow(event, 'build', project.id)}
                      >
                        {project.name}
                      </a>
                      <span className="mono">{project.path ?? 'Private scratch folder'}</span>
                    </li>
                  ))}
              </ul>
            ) : (
              <>
                <p className="muted home-empty">
                  No projects yet. Open projects to create your first project.
                </p>
                <HomeStage />
              </>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
