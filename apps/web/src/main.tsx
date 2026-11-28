import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
  useNavigate,
  useRouterState,
} from '@tanstack/react-router';
import { createRoot } from 'react-dom/client';
import { App, WorkspaceShell } from './app';
import { applyCachedAppearance } from './appearance';
import './styles.css';
import './chat.css';
import './workbench.css';
import './desk.css';

const rootRoute = createRootRoute({
  component: Workspace,
  notFoundComponent: () => (
    <WorkspaceShell>
      <main id="main" className="main-content">
        <section className="connection panel">
          <h1>Page not found</h1>
          <p className="muted">
            This address does not match a workspace view. Return to Projects to reconnect your
            engine.
          </p>
          <Link to="/project">Return to Projects</Link>
        </section>
      </main>
    </WorkspaceShell>
  ),
});
function Workspace() {
  const location = useRouterState({
    select: (state) => state.location,
  });
  const pathname = location.pathname.replace(/\/+$/, '') || '/';
  const navigate = useNavigate();
  const projectMatch = /^\/projects?\/([^/]+)(?:\/sessions\/([^/]+)|\/(team))?$/.exec(pathname);
  const chatMatch = /^\/chat(?:\/([^/]+))?$/.exec(pathname);
  if (
    ![
      '/',
      '/project',
      '/mail',
      '/writing',
      '/agents',
      '/skills',
      '/approvals',
      '/inbox',
      '/activity',
    ].includes(pathname) &&
    !projectMatch &&
    !chatMatch
  )
    return <Outlet />;
  return (
    <App
      navigationRevision={location}
      view={
        pathname === '/'
          ? 'home'
          : pathname === '/mail'
            ? 'mail'
            : pathname === '/writing'
              ? 'writing'
              : pathname === '/inbox' || pathname === '/approvals'
                ? 'inbox'
                : pathname === '/agents'
                  ? 'agents'
                  : pathname === '/skills'
                    ? 'skills'
                    : pathname === '/activity'
                      ? 'activity'
                      : chatMatch
                        ? 'chat'
                        : 'build'
      }
      projectId={projectMatch?.[1] ?? ''}
      sessionId={projectMatch?.[2] ?? ''}
      projectPage={projectMatch?.[3] === 'team' ? 'team' : undefined}
      chatId={chatMatch?.[1] ?? ''}
      navigate={(view, projectId, sessionId, page, options) => {
        // Replacing keeps Back from landing on an item that no longer exists.
        const replace = options?.replace ?? false;
        if (view === 'chat') {
          if (projectId)
            void navigate({ to: '/chat/$chatId', params: { chatId: projectId }, replace });
          else void navigate({ to: '/chat', replace });
        } else if (view === 'build' && projectId) {
          if (sessionId)
            void navigate({
              to: '/project/$projectId/sessions/$sessionId',
              params: { projectId, sessionId },
              replace,
            });
          else if (page === 'team')
            void navigate({ to: '/project/$projectId/team', params: { projectId }, replace });
          else void navigate({ to: '/project/$projectId', params: { projectId }, replace });
        } else
          void navigate({
            replace,
            to:
              view === 'home'
                ? '/'
                : view === 'build'
                  ? '/project'
                  : view === 'mail'
                    ? '/mail'
                    : view === 'writing'
                      ? '/writing'
                      : view === 'agents'
                        ? '/agents'
                        : view === 'skills'
                          ? '/skills'
                          : view === 'inbox'
                            ? '/approvals'
                            : '/activity',
          });
      }}
    />
  );
}
const routes = [
  createRoute({ getParentRoute: () => rootRoute, path: '/chat', component: () => null }),
  createRoute({ getParentRoute: () => rootRoute, path: '/chat/$chatId', component: () => null }),
  createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => null }),
  createRoute({ getParentRoute: () => rootRoute, path: '/project', component: () => null }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/project/$projectId',
    component: () => null,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/project/$projectId/sessions/$sessionId',
    component: () => null,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/project/$projectId/team',
    component: () => null,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: '/mail', component: () => null }),
  createRoute({ getParentRoute: () => rootRoute, path: '/writing', component: () => null }),
  createRoute({ getParentRoute: () => rootRoute, path: '/agents', component: () => null }),
  createRoute({ getParentRoute: () => rootRoute, path: '/skills', component: () => null }),
  createRoute({ getParentRoute: () => rootRoute, path: '/inbox', component: () => null }),
  createRoute({ getParentRoute: () => rootRoute, path: '/approvals', component: () => null }),
  createRoute({ getParentRoute: () => rootRoute, path: '/activity', component: () => null }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$projectId',
    component: () => null,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$projectId/sessions/$sessionId',
    component: () => null,
  }),
];
const router = createRouter({ routeTree: rootRoute.addChildren(routes) });
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing application root');
applyCachedAppearance();
createRoot(root).render(<RouterProvider router={router} />);
