import type {
  AgentPermission,
  AgentRuntime,
  AgentSession,
  Approval,
  ChatConversation,
  Project,
  Runtime,
  Session,
  WorkspaceState,
} from '@ai-workspace/shared';
import {
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  Activity,
  ChevronRight,
  Ellipsis,
  Folder,
  House,
  Inbox,
  LayoutGrid,
  Mail,
  MessageSquare,
  PanelLeft,
  PenLine,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import {
  type FormEvent,
  Fragment,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { runtimeLabel, SessionAgent } from './agent';
import { ApiError, approvalBlockReason, type Command, createApi } from './api';
import { AppearancePicker } from './appearance';
import { Button } from './button';
import { ChatLinks, ChatScreen, chatsKey, useChats } from './chat';
import {
  type ChatDeletion,
  deleteChatWithConfirm,
  deleteSessionWithConfirm,
  type SessionDeletion,
} from './delete';
import { DirectoryField } from './directory-field';
import { Landing } from './landing';
import { MailView } from './mail';
import { Modal } from './modal';
import {
  AgentLibrary,
  agentSettingsFor,
  NeedsYou,
  ProjectAgentSettingsForm,
} from './orchestration';
import { FieldChatEmptyContext, PixelField } from './pixel-field';
import { describeSessions, nestSessions, ProjectOverview } from './project';
import { SkillsView } from './skills';
import { ApprovalsStage } from './stage';
import { SessionTeamCard, snapshotSettings, TeamLibrary, TeamPage } from './team';
import { useDismissDetails } from './use-dismiss';
import { WritingView } from './writing';

const stateKey = ['workspace'] as const;
const message = (error: unknown) =>
  error instanceof Error ? error.message : 'Request failed. Try again.';
const date = (value: string) => new Date(value).toLocaleString();
/** One timestamp format for log rows: short date and 24-hour time. */
const stamp = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    year: new Date(value).getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

const icons = {
  home: House,
  agents: Users,
  skills: Sparkles,
  chat: MessageSquare,
  mail: Mail,
  writing: PenLine,
  build: LayoutGrid,
  inbox: Inbox,
  activity: Activity,
  panel: PanelLeft,
  folder: Folder,
  chevron: ChevronRight,
  trash: Trash2,
};
function Icon({ name }: { name: keyof typeof icons }) {
  const Glyph = icons[name];
  return <Glyph className="ui-icon" size={16} strokeWidth={1.5} aria-hidden="true" />;
}

export type WorkspaceView =
  | 'home'
  | 'build'
  | 'chat'
  | 'mail'
  | 'writing'
  | 'agents'
  | 'skills'
  | 'inbox'
  | 'activity';
type Navigation = {
  view: WorkspaceView;
  projectId?: string;
  sessionId?: string;
  chatId?: string;
  /** A project page other than the overview. */
  projectPage?: 'team';
  navigationRevision?: object;
  navigate?: (
    view: WorkspaceView,
    projectId?: string,
    sessionId?: string,
    page?: 'team',
    options?: { replace?: boolean },
  ) => void;
};
const viewPath = (view: WorkspaceView) =>
  view === 'home'
    ? '/'
    : view === 'build'
      ? '/project'
      : view === 'chat'
        ? '/chat'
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
                  : '/activity';
const viewLabel = (view: WorkspaceView) =>
  view === 'home'
    ? 'Home'
    : view === 'build'
      ? 'Projects'
      : view === 'chat'
        ? 'Chat'
        : view === 'mail'
          ? 'Mail'
          : view === 'writing'
            ? 'Writing'
            : view === 'agents'
              ? 'Agents'
              : view === 'skills'
                ? 'Skills'
                : view === 'inbox'
                  ? 'Approvals'
                  : 'Activity';
const humanize = (value: string) => {
  const text = value
    .replace(
      /([a-z])([A-Z])/g,
      (_, before: string, after: string) => `${before} ${after.toLowerCase()}`,
    )
    .replace(/[._-]/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export function App({
  view = 'build',
  navigate,
  projectId,
  sessionId,
  chatId,
  projectPage,
  navigationRevision,
}: Partial<Navigation> = {}) {
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <Connection
        view={view}
        navigate={navigate}
        projectId={projectId}
        sessionId={sessionId}
        chatId={chatId}
        projectPage={projectPage}
        navigationRevision={navigationRevision}
      />
    </>
  );
}

function Connection(navigation: Navigation) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      }),
  );
  const [api] = useState(() => createApi());
  const active = useRef(true);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      void client.cancelQueries();
      client.clear();
    };
  }, [client]);
  return (
    <QueryClientProvider client={client}>
      <Dashboard api={api} active={active} {...navigation} />
    </QueryClientProvider>
  );
}

type Api = ReturnType<typeof createApi>;

export function WorkspaceShell({
  view,
  navigate,
  sidebar,
  chatSidebar,
  prominent = false,
  children,
}: Partial<Navigation> & {
  sidebar?: ReactNode;
  chatSidebar?: ReactNode;
  /** Full-strength pixel field on the home and empty chat views; dimmer elsewhere. */
  prominent?: boolean;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  // The pixel field is prominent on home, and on a chat with no messages yet (chat reports it).
  const [chatEmpty, setChatEmpty] = useState(false);
  // Each group opens when you enter its view; the chevron can close or reopen it from anywhere.
  const [open, setOpen] = useState({ chat: view === 'chat', build: view === 'build' });
  useEffect(() => {
    if (view === 'chat' || view === 'build') setOpen((current) => ({ ...current, [view]: true }));
  }, [view]);
  const toggle = (group: 'chat' | 'build', label: string, controls: string) => (
    <button
      type="button"
      className="icon-button group-toggle"
      aria-label={`${open[group] ? 'Hide' : 'Show'} ${label}`}
      aria-expanded={open[group]}
      aria-controls={controls}
      onClick={() => setOpen((current) => ({ ...current, [group]: !current[group] }))}
    >
      <span className={open[group] ? 'chevron-open' : ''}>
        <Icon name="chevron" />
      </span>
    </button>
  );
  const sidebarRef = useRef<HTMLElement>(null);
  const [drawerOpen, setDrawerOpen] = useState(
    () => typeof window === 'undefined' || !window.matchMedia('(max-width: 720px)').matches,
  );
  useEffect(() => {
    const mobile = window.matchMedia('(max-width: 720px)');
    let desktopFocus: HTMLElement | null = null;
    // A breakpoint can hide a control and blur it before matchMedia fires.
    let lastFocus = document.activeElement;
    const rememberFocus = (event: FocusEvent) => {
      lastFocus = event.target instanceof Element ? event.target : null;
    };
    const clearOutsideFocus = (event: PointerEvent) => {
      if (event.target instanceof Node && !sidebarRef.current?.contains(event.target))
        lastFocus = null;
    };
    const update = () => {
      const sidebar = sidebarRef.current;
      const summary = sidebar?.querySelector<HTMLElement>('.sidebar-drawer > summary');
      const focused = document.activeElement === document.body ? lastFocus : document.activeElement;
      setDrawerOpen(!mobile.matches);
      if (
        mobile.matches &&
        focused instanceof HTMLElement &&
        sidebar?.contains(focused) &&
        (focused.closest('.sidebar-body') || focused.matches('.sidebar-toggle'))
      ) {
        desktopFocus = focused;
        summary?.focus();
      } else if (!mobile.matches && focused === summary) {
        requestAnimationFrame(() => {
          const target = desktopFocus?.isConnected
            ? desktopFocus
            : sidebar?.querySelector<HTMLElement>('.sidebar-toggle');
          target?.focus();
        });
      }
    };
    update();
    document.addEventListener('focusin', rememberFocus);
    document.addEventListener('pointerdown', clearOutsideFocus);
    mobile.addEventListener('change', update);
    return () => {
      document.removeEventListener('focusin', rememberFocus);
      document.removeEventListener('pointerdown', clearOutsideFocus);
      mobile.removeEventListener('change', update);
    };
  }, []);
  const destination = (item: WorkspaceView) => (
    <a
      href={viewPath(item)}
      aria-current={view === item ? 'page' : undefined}
      onClick={(event) => {
        if (navigate && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          navigate(item);
        }
      }}
    >
      <Icon name={item} />
      {viewLabel(item)}
    </a>
  );
  return (
    <div className={`workspace-shell ${collapsed ? 'sidebar-collapsed' : ''}`}>
      <PixelField prominent={prominent || (view === 'chat' && chatEmpty)} />
      <aside className="sidebar" aria-label="Workspace sidebar" ref={sidebarRef}>
        <button
          type="button"
          className="icon-button sidebar-toggle"
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-expanded={!collapsed}
          aria-controls="workspace-navigation"
          onClick={() => setCollapsed(!collapsed)}
        >
          <Icon name="panel" />
        </button>
        <a
          className="brand"
          href="/"
          onClick={(event) => {
            if (navigate && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
              event.preventDefault();
              navigate('home');
            }
          }}
        >
          <span className="brand-mark" aria-hidden="true">
            aw
          </span>
          <span>AI Workspace</span>
        </a>
        <details
          className="sidebar-drawer"
          id="workspace-navigation"
          open={drawerOpen}
          onToggle={(event) => setDrawerOpen(event.currentTarget.open)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && window.matchMedia('(max-width: 720px)').matches) {
              setDrawerOpen(false);
              event.currentTarget.querySelector('summary')?.focus();
            }
          }}
        >
          <summary>Workspace navigation</summary>
          <div className="sidebar-body">
            <nav className="projects-nav" aria-label="Workspace">
              <div className={`projects-nav-container ${view === 'home' ? 'selected' : ''}`}>
                {destination('home')}
              </div>
              <div className={`chat-nav-container ${view === 'chat' ? 'selected' : ''}`}>
                {destination('chat')}
                {chatSidebar && toggle('chat', 'chats', 'sidebar-chat-group')}
              </div>
              {open.chat && chatSidebar && <div id="sidebar-chat-group">{chatSidebar}</div>}
              <div className={`chat-nav-container ${view === 'mail' ? 'selected' : ''}`}>
                {destination('mail')}
              </div>
              <div className={`chat-nav-container ${view === 'writing' ? 'selected' : ''}`}>
                {destination('writing')}
              </div>
              <div className={`projects-nav-container ${view === 'build' ? 'selected' : ''}`}>
                {destination('build')}
                {toggle('build', 'projects', 'sidebar-project-group')}
              </div>
            </nav>
            {open.build &&
              (sidebar ?? (
                <div className="sidebar-projects" id="sidebar-project-group">
                  <p className="fine">Loading local projects and sessions…</p>
                </div>
              ))}
            <nav className="support-nav" aria-label="Workspace support">
              {destination('agents')}
              {destination('skills')}
              {destination('inbox')}
              <details open={view === 'activity' ? true : undefined}>
                <summary>More</summary>
                {destination('activity')}
              </details>
              <AppearancePicker />
            </nav>
            <p className="sidebar-footer fine">Local engine, loopback access only</p>
          </div>
        </details>
      </aside>
      <FieldChatEmptyContext.Provider value={setChatEmpty}>
        <div className="workspace-body">{children}</div>
      </FieldChatEmptyContext.Provider>
    </div>
  );
}

function PageTitle({ view }: { view: WorkspaceView }) {
  return (
    <header className="page-title">
      <div>
        <h1>{viewLabel(view)}</h1>
        <p className="muted">
          {view === 'build'
            ? 'Your projects, with their sessions and shared context'
            : view === 'chat'
              ? 'Saved conversations with your choice of model, tools disabled'
              : view === 'mail'
                ? 'Your linked accounts in one inbox, replies drafted on request'
                : view === 'writing'
                  ? 'Fandom notes and fics as plain Markdown files, linked with [[wikilinks]]'
                  : view === 'agents'
                    ? 'Reusable agent definitions that each project builds its team from'
                    : view === 'skills'
                      ? 'Read-only list of the skills your runtimes can run, from their folders'
                      : view === 'inbox'
                        ? 'Proposed writes wait here until you approve the exact operation'
                        : 'A durable record of workspace changes'}
        </p>
      </div>
    </header>
  );
}

function RuntimeNotice({
  enabled = false,
  repositoryEnabled = false,
}: {
  enabled?: boolean;
  repositoryEnabled?: boolean;
}) {
  return (
    <aside className="notice" aria-label="Runtime availability">
      <span className="notice-dot" aria-hidden="true" />
      <div>
        <strong>
          {repositoryEnabled
            ? 'Repository tools enabled'
            : enabled
              ? 'Codex text tasks enabled'
              : 'Runtime execution unavailable'}
        </strong>
        <p>
          {repositoryEnabled
            ? 'Claude and Codex can read project files. Each proposed write requires exact approval.'
            : enabled
              ? 'Codex runs with tools disabled. Coding tools and Claude execution remain unavailable.'
              : 'Adapters and recovery validation pending. Creating an attempt records intent only; it does not launch Claude or Codex.'}
        </p>
      </div>
    </aside>
  );
}

/**
 * Top-level sessions get a delete button beside their row; a worker is removed with its
 * coordinator, so its row has none.
 */
export function SessionLinks({
  rows,
  selectedId,
  states,
  open,
  remove,
}: {
  rows: { session: Session; depth: number }[];
  selectedId?: string;
  states: ReadonlyMap<string, { state: string; label: string }>;
  open: (id: string) => void;
  remove: (session: Session) => void;
}) {
  return (
    <>
      {rows.map(({ session: entry, depth }) => {
        const dot = states.get(entry.id);
        const row = (
          <button
            type="button"
            className={`session-option ${depth ? 'nested' : ''} ${entry.id === selectedId ? 'selected' : ''}`}
            aria-pressed={entry.id === selectedId}
            onClick={() => open(entry.id)}
          >
            {depth > 0 && <span className="visually-hidden">Worker: </span>}
            <span className="session-option-title">{entry.title}</span>
            {(dot?.state === 'working' || dot?.state === 'approval') && (
              <span className={`session-dot ${dot.state}`} aria-hidden="true" title={dot.label} />
            )}
          </button>
        );
        if (depth) return <Fragment key={entry.id}>{row}</Fragment>;
        // The delete button is a sibling of the row button, never nested in it.
        return (
          <div className="session-row" key={entry.id}>
            {row}
            <button
              type="button"
              className="icon-button session-delete"
              aria-label={`Delete session ${entry.title}`}
              onClick={() => remove(entry)}
            >
              <Icon name="trash" />
            </button>
          </div>
        );
      })}
    </>
  );
}

function Dashboard({
  api,
  active,
  view,
  navigate: routeNavigate,
  navigationRevision,
  projectId: routeProjectId,
  sessionId: routeSessionId,
  chatId,
  projectPage,
}: { api: Api; active: { current: boolean } } & Navigation) {
  const client = useQueryClient();
  const navigation = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each committed route, including browser history, invalidates pending creation navigation.
  useLayoutEffect(() => {
    navigation.current++;
    // A message about an earlier delete does not follow the user to another page.
    setDeleteError('');
  }, [navigationRevision, view, routeProjectId, routeSessionId, chatId, projectPage]);
  const navigate: Navigation['navigate'] = routeNavigate
    ? (...destination) => {
        navigation.current++;
        routeNavigate(...destination);
      }
    : undefined;
  const chatConfig = useQuery({
    queryKey: ['chat-config'],
    queryFn: ({ signal }) => api.chatConfig(signal),
  });
  const runtimeConfig = useQuery({
    queryKey: ['runtime-config'],
    queryFn: ({ signal }) => api.runtimeConfig(signal),
    enabled: view === 'build',
  });
  const repositoryConfig = useQuery({
    queryKey: ['repository-config'],
    queryFn: ({ signal }) => api.repositoryConfig(signal),
    enabled: view === 'build',
  });
  const agentRuntimes = useQuery({
    queryKey: ['agent-runtimes'],
    queryFn: ({ signal }) => api.agentRuntimes(signal),
    enabled: view === 'build',
    staleTime: 60_000,
  });
  const runtimes = agentRuntimes.data?.runtimes;
  const repositoryEnabled = repositoryConfig.isSuccess && repositoryConfig.data.enabled;
  const codexEnabled = runtimeConfig.isSuccess && runtimeConfig.data.codex.enabled;
  const [taskChoices, setTaskChoices] = useState<
    Record<string, { mode: 'text-only' | 'repository'; runtime: Runtime }>
  >({});
  const [taskDrafts, setTaskDrafts] = useState<Record<string, string>>({});
  const chatPages = useChats(api);
  const chats = chatPages.data?.pages.flatMap((page) => page.conversations) ?? [];
  const [chatCreating, setChatCreating] = useState(false);
  const [chatCreateError, setChatCreateError] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const openChat = (id: string) => {
    setSessionId('');
    navigate?.('chat', id);
  };
  const newChat = async () => {
    const model = chatConfig.data?.models[0];
    if (!active.current || !model || chatCreating) return;
    setChatCreating(true);
    setChatCreateError('');
    const origin = navigation.current;
    try {
      const result = await api.createChat(model);
      if (active.current) {
        void client.invalidateQueries({ queryKey: ['chats'] });
        if (navigation.current === origin) openChat(result.id);
      }
    } catch {
      if (active.current) setChatCreateError('Could not create chat. Check engine configuration.');
    } finally {
      if (active.current) setChatCreating(false);
    }
  };
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const state = useQuery({
    queryKey: stateKey,
    queryFn: ({ signal }) => api.state(signal),
    refetchInterval: 3000,
  });
  const [projectId, setProjectId] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectPending, setProjectPending] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [agentSession, setAgentSession] = useState<AgentSession | null>(null);
  const [settingsProjectId, setSettingsProjectId] = useState('');
  const inspectorRef = useRef<HTMLElement>(null);
  const instructionsRef = useRef<HTMLElement>(null);
  const engineDetails = useRef<HTMLDetailsElement>(null);
  useDismissDetails(engineDetails);
  const mutation = useMutation({
    mutationFn: (command: Command) => api.execute(command),
    onSuccess: (result, command) => {
      if (!active.current) return;
      if (command.kind === 'projectSettings' && 'instructions' in result)
        client.setQueryData<WorkspaceState>(
          stateKey,
          (current) =>
            current && {
              ...current,
              projects: current.projects.map((item) => (item.id === result.id ? result : item)),
            },
        );
    },
    onSettled: () => {
      if (active.current) return client.invalidateQueries({ queryKey: stateKey });
    },
  });
  const execute = async (command: Command) => {
    if (!active.current) throw new Error('Connection closed.');
    const result = await mutation.mutateAsync(command);
    // Mutations can finish on the engine after this connection has been discarded.
    if (!active.current) throw new Error('Connection closed.');
    return result;
  };
  const data = state.data;
  const project = data?.projects.find((item) => item.id === (routeProjectId ?? projectId));
  const sessions = data?.sessions.filter((item) => item.projectId === project?.id) ?? [];
  const session = sessions.find((item) => item.id === (routeSessionId ?? sessionId));
  useLayoutEffect(() => {
    if (session?.id && inspectorRef.current) inspectorRef.current.scrollTop = 0;
  }, [session?.id]);
  useLayoutEffect(() => {
    if (project?.id && instructionsRef.current) instructionsRef.current.scrollTop = 0;
  }, [project?.id]);
  const actionableApprovals = data?.approvals.filter(
    (item) => !approvalBlockReason(item, data.runs, now),
  );
  const sessionApprovals = session
    ? (actionableApprovals?.filter((item) =>
        data?.runs.some((run) => run.id === item.runId && run.sessionId === session.id),
      ).length ?? 0)
    : 0;
  const [expanded, setExpanded] = useState<string[]>([]);
  useEffect(() => {
    if (routeProjectId)
      setExpanded((current) =>
        current.includes(routeProjectId) ? current : [...current, routeProjectId],
      );
  }, [routeProjectId]);
  const openProject = (id: string, entryId = '') => {
    setProjectId(id);
    setSessionId(entryId);
    setExpanded((current) => (current.includes(id) ? current : [...current, id]));
    navigate?.('build', id, entryId);
  };
  const openTeam = (id: string) => {
    setProjectId(id);
    setSessionId('');
    setExpanded((current) => (current.includes(id) ? current : [...current, id]));
    navigate?.('build', id, '', 'team');
  };
  const teamPage = projectPage === 'team' && !routeSessionId;
  const [focusSession, setFocusSession] = useState('');
  const [sessionViews, setSessionViews] = useState<Record<string, 'diff'>>({});
  const openSessionView = (id: string, entryId: string, entryView?: 'diff') => {
    if (entryView) setSessionViews((current) => ({ ...current, [entryId]: entryView }));
    openProject(id, entryId);
  };
  const startSession = async (
    prompt: string | null,
    choice: { runtime: AgentRuntime; model: string; effort: string },
    permission: AgentPermission,
  ) => {
    if (!project) return;
    const targetId = project.id;
    const result = await execute({ kind: 'session', projectId: targetId, title: 'New session' });
    // The first message names the session; a failed send still leaves the session to retry in.
    let sendError: unknown;
    if (prompt)
      await api.sendAgent(result.id, { text: prompt, ...choice, permission }).catch((error) => {
        sendError = error;
      });
    if (!active.current) return;
    void client.invalidateQueries({ queryKey: stateKey });
    // Like before, a created session is opened even if another project was selected meanwhile.
    setFocusSession(result.id);
    openProject(targetId, result.id);
    if (sendError) throw sendError;
  };
  // What the user is looking at now. A delete awaits, so reading the render's values would be stale.
  const here = useRef({ view: view as WorkspaceView, session: '', chat: '' });
  useLayoutEffect(() => {
    here.current = { view, session: routeSessionId ?? sessionId, chat: chatId ?? '' };
  });
  // A cancelled confirm changes nothing and makes no request; a delete refreshes what it touched.
  const removeSession = async (entry: Session) => {
    if (!data) return;
    setDeleteError('');
    const origin = navigation.current;
    const workers = data.sessions.filter((item) => item.parentSessionId === entry.id).length;
    const worktree = !!data.agents?.some((item) => item.sessionId === entry.id && item.worktree);
    let deletion: SessionDeletion;
    try {
      deletion = await deleteSessionWithConfirm(
        api,
        { id: entry.id, title: entry.title, workers, worktree },
        (text) => window.confirm(text),
      );
    } catch (cause) {
      // An error about a page the user has left is not shown on the page they are on now.
      if (active.current) {
        if (navigation.current === origin) setDeleteError(message(cause));
        void client.invalidateQueries({ queryKey: stateKey });
      }
      return;
    }
    if (deletion.outcome === 'cancelled' || !active.current) return;
    const { sessionIds } = deletion;
    const shown = here.current;
    // Only the open session, or a worker under a deleted coordinator, moves the user, to the project page.
    if (shown.view === 'build' && sessionIds.includes(shown.session))
      navigate?.('build', entry.projectId, '', undefined, { replace: true });
    client.removeQueries({
      predicate: (query) => sessionIds.some((id) => query.queryKey.includes(id)),
    });
    void client.invalidateQueries({ queryKey: stateKey });
  };
  const removeChat = async (chat: ChatConversation) => {
    setDeleteError('');
    const origin = navigation.current;
    let deletion: ChatDeletion;
    try {
      deletion = await deleteChatWithConfirm(api, chat, (text) => window.confirm(text));
    } catch (cause) {
      if (active.current) {
        if (navigation.current === origin) setDeleteError(message(cause));
        void client.invalidateQueries({ queryKey: chatsKey });
      }
      return;
    }
    if (deletion.outcome === 'cancelled' || !active.current) return;
    client.removeQueries({ queryKey: ['chat', chat.id], exact: true });
    const shown = here.current;
    // Only an open chat leaves the screen; the chat home is where it goes.
    if (shown.view === 'chat' && shown.chat === chat.id)
      navigate?.('chat', undefined, undefined, undefined, { replace: true });
    void client.invalidateQueries({ queryKey: chatsKey });
  };
  const newProjectChat = async () => {
    const model = chatConfig.data?.models[0];
    if (!project || !model || !active.current) return;
    const origin = navigation.current;
    try {
      const chat = await api.createChat(model);
      await api.moveChat(chat.id, project.id);
      if (!active.current) return;
      void client.invalidateQueries({ queryKey: chatsKey });
      if (navigation.current === origin) openChat(chat.id);
    } catch {
      if (active.current) setChatCreateError('Could not create chat. Check engine configuration.');
    }
  };
  const locked = !data || state.isError || mutation.isPending;
  const sessionStates = new Map(
    data ? describeSessions(data, data.sessions, now).map((item) => [item.session.id, item]) : [],
  );
  return (
    <WorkspaceShell
      view={view}
      prominent={view === 'home'}
      navigate={
        navigate &&
        ((destination) => {
          if (destination === 'build') {
            setProjectId('');
            setSessionId('');
          }
          navigate(destination);
        })
      }
      chatSidebar={
        <section className="sidebar-chats" aria-label="Chat history">
          <ChatLinks
            chats={chats}
            open={openChat}
            selectedId={view === 'chat' ? chatId : undefined}
            remove={(chat) => void removeChat(chat)}
          />
          {chatPages.hasNextPage && (
            <button
              type="button"
              className="session-option"
              disabled={chatPages.isFetchingNextPage}
              onClick={() => void chatPages.fetchNextPage()}
            >
              More chats
            </button>
          )}
          {view === 'chat' && chatPages.isError && <p className="fine">Chat history unavailable</p>}
        </section>
      }
      sidebar={
        data ? (
          <div className="sidebar-projects" id="sidebar-project-group">
            <section className="project-list" aria-label="Projects">
              {data.projects.map((item) => (
                <div key={item.id}>
                  <div className="project-row">
                    <button
                      type="button"
                      className={`project-option ${view === 'build' && item.id === project?.id ? 'selected' : ''}`}
                      aria-pressed={view === 'build' && item.id === project?.id}
                      onClick={() => {
                        openProject(item.id);
                      }}
                    >
                      <Icon name="folder" />
                      <strong>{item.name}</strong>
                    </button>
                    <button
                      type="button"
                      className="expand-project"
                      aria-label={`Toggle ${item.name} sessions`}
                      aria-expanded={expanded.includes(item.id)}
                      aria-controls={`sessions-${item.id}`}
                      onClick={() =>
                        setExpanded((current) =>
                          current.includes(item.id)
                            ? current.filter((id) => id !== item.id)
                            : [...current, item.id],
                        )
                      }
                    >
                      <span className={expanded.includes(item.id) ? 'chevron-open' : ''}>
                        <Icon name="chevron" />
                      </span>
                    </button>
                  </div>
                  <section
                    id={`sessions-${item.id}`}
                    className="session-list"
                    hidden={!expanded.includes(item.id)}
                    aria-label={`${item.name} sessions`}
                  >
                    <SessionLinks
                      rows={nestSessions(
                        data.sessions.filter((entry) => entry.projectId === item.id),
                      )}
                      selectedId={view === 'build' ? session?.id : undefined}
                      states={sessionStates}
                      open={(id) => openProject(item.id, id)}
                      remove={(entry) => void removeSession(entry)}
                    />
                    {!data.sessions.some((entry) => entry.projectId === item.id) && (
                      <p className="fine">No sessions yet</p>
                    )}
                    {chats.some((chat) => chat.projectId === item.id) && (
                      <>
                        <p className="fine">Chats · Read-only tools</p>
                        <ChatLinks
                          chats={chats.filter((chat) => chat.projectId === item.id)}
                          open={openChat}
                          remove={(chat) => void removeChat(chat)}
                        />
                      </>
                    )}
                  </section>
                </div>
              ))}
            </section>
            {!data.projects.length && (
              <p className="empty">No projects yet. Create a project to get started.</p>
            )}
          </div>
        ) : state.isError ? (
          <div className="sidebar-projects" id="sidebar-project-group">
            <p className="fine">Projects unavailable. Retry the connection.</p>
          </div>
        ) : undefined
      }
    >
      <div className="connection-bar">
        {project && view === 'build' ? (
          <nav className="toolbar-context" aria-label="Project breadcrumb">
            <a
              href={`/project/${encodeURIComponent(project.id)}`}
              className="breadcrumb"
              onClick={(event) => {
                if (
                  navigate &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  event.preventDefault();
                  openProject(project.id);
                }
              }}
            >
              {project.name}
            </a>
            {session && <span aria-current="page">/ {session.title}</span>}
            {session && (
              <span className="toolbar-path mono">{project.path ?? 'Private scratch folder'}</span>
            )}
          </nav>
        ) : (
          <span className="toolbar-context">{viewLabel(view)}</span>
        )}
        {session && view === 'build' && (
          <button
            type="button"
            className="icon-button details-toggle"
            aria-label="Session details"
            aria-expanded={detailsOpen}
            aria-controls="session-details"
            onClick={() => setDetailsOpen(!detailsOpen)}
          >
            <Icon name="panel" />
          </button>
        )}
        <div className="connection-status">
          <output>
            <span className={`status-dot ${state.isSuccess ? 'online' : ''}`} aria-hidden="true" />
            {state.isPending
              ? 'Connecting…'
              : state.isError
                ? 'Connection interrupted'
                : 'Connected'}
          </output>
        </div>
        <details className="engine-details" ref={engineDetails}>
          <summary>Engine details</summary>
          <div className="engine-popover">
            <p className="fine">Local engine, loopback access only</p>
            {state.isSuccess && (
              <span className="muted">
                {' '}
                · Polling every 3s · Updated {new Date(state.dataUpdatedAt).toLocaleTimeString()}
              </span>
            )}
            <div className="actions">
              <Button
                variant="secondary"
                disabled={state.isFetching}
                onClick={() => {
                  void state.refetch();
                  if (view === 'build') {
                    void runtimeConfig.refetch();
                    void repositoryConfig.refetch();
                    void agentRuntimes.refetch();
                  }
                }}
              >
                Refresh
              </Button>
            </div>
          </div>
        </details>
      </div>
      <main id="main" className="main-content">
        {chatCreateError && (
          <p role="alert" className="error">
            {chatCreateError}
          </p>
        )}
        {deleteError && (
          <p role="alert" className="error">
            {deleteError}
          </p>
        )}
        {view !== 'home' && view !== 'writing' && (view !== 'build' || !data || (!routeProjectId && !project)) && (
          <PageTitle view={view} />
        )}
        {view === 'home' && (
          <Landing
            projects={data?.projects}
            sessions={data?.sessions.length}
            approvals={actionableApprovals?.length}
            navigate={navigate}
          />
        )}
        {view === 'mail' && <MailView api={api} />}
        {view === 'writing' && <WritingView api={api} />}
        {view === 'chat' && (
          <ChatScreen
            key={chatId || 'new'}
            api={api}
            id={chatId}
            projects={data?.projects ?? []}
            openProject={openProject}
            newChat={() => void newChat()}
            config={chatConfig.data}
            configError={chatConfig.error}
            configRetrying={chatConfig.isFetching}
            retryConfig={() => {
              if (active.current) void chatConfig.refetch();
            }}
            creating={chatCreating}
          />
        )}
        {state.isError && (
          <div role="alert" className="error">
            <strong>
              {state.error instanceof ApiError && state.error.status === 401
                ? 'Engine rejected local access. Check the engine/proxy version.'
                : 'Cannot reach workspace state.'}
            </strong>
            <p>
              {message(state.error)}{' '}
              {data
                ? 'Showing the last received state; actions are disabled until refresh succeeds.'
                : 'Check that the engine is running, then refresh.'}
            </p>
            <Button
              variant="secondary"
              disabled={state.isFetching}
              onClick={() => void state.refetch()}
            >
              Retry connection
            </Button>
          </div>
        )}
        {state.isPending && <output className="panel empty block">Loading workspace state…</output>}
        {view === 'build' && !data && (
          <RuntimeNotice enabled={codexEnabled} repositoryEnabled={repositoryEnabled} />
        )}
        {data && view === 'build' && (
          <div className="project-workspace">
            {!project && !routeProjectId && (
              <section className="project-home" aria-label="Your projects">
                {data.projects.length ? (
                  <ul className="project-grid">
                    {data.projects.map((item) => (
                      <li key={item.id}>
                        <button
                          className="project-card"
                          type="button"
                          onClick={() => openProject(item.id)}
                        >
                          <Icon name="folder" />
                          <strong>{item.name}</strong>
                          <span className="muted">
                            {data.sessions.filter((entry) => entry.projectId === item.id).length}{' '}
                            {data.sessions.filter((entry) => entry.projectId === item.id).length ===
                            1
                              ? 'session'
                              : 'sessions'}
                          </span>
                          <span className="fine path">{item.path ?? 'No directory attached'}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="panel">
                    <h2>Start with a project</h2>
                    <p className="muted">
                      Group related sessions and shared instructions. A directory is optional.
                    </p>
                  </div>
                )}
                <Button disabled={locked} onClick={() => setCreatingProject(true)}>
                  Create a project
                </Button>
              </section>
            )}
            {project && !session && !routeSessionId && teamPage && (
              <TeamPage
                key={project.id}
                api={api}
                project={project}
                state={data}
                openSession={(id, view) => openSessionView(project.id, id, view)}
                openTeam={() => openTeam(project.id)}
                onSaved={() => void client.invalidateQueries({ queryKey: stateKey })}
              />
            )}
            {project && !session && !routeSessionId && !teamPage && (
              <ProjectOverview
                key={project.id}
                project={project}
                state={data}
                chats={chats.filter((chat) => chat.projectId === project.id)}
                now={now}
                runtimes={runtimes}
                locked={locked}
                actions={<ProjectActions onOpen={() => setSettingsProjectId(project.id)} />}
                startSession={startSession}
                newChat={chatConfig.data?.available ? newProjectChat : undefined}
                chatUnavailableReason="Chat needs a configured model provider."
                openSession={(id) => openProject(project.id, id)}
                openChat={openChat}
                openSettings={() => setSettingsProjectId(project.id)}
                openApprovals={() => navigate?.('inbox')}
                openActivity={() => navigate?.('activity')}
                api={api}
                startCoordinated={async (text, workerConfigIds, permission, coordinator) => {
                  const result = await api.startCoordinated(project.id, {
                    text,
                    workerConfigIds,
                    permission,
                    runtime: coordinator.runtime,
                    ...(coordinator.model ? { model: coordinator.model } : {}),
                    ...(coordinator.effort ? { effort: coordinator.effort } : {}),
                  });
                  void client.invalidateQueries({ queryKey: stateKey });
                  setFocusSession(result.session.id);
                  openProject(project.id, result.session.id);
                }}
                openDirectory={async () => {
                  await api.openDirectory(project.id);
                }}
                needs={
                  <NeedsYou
                    api={api}
                    scope={{ projectId: project.id }}
                    root={project.path}
                    openSession={(id) => openProject(project.id, id)}
                  />
                }
              />
            )}
            {(routeProjectId || routeSessionId || project) &&
              !(project && !session && !routeSessionId) && (
                <section className="session-heading" aria-labelledby="session-heading">
                  <h1 id="session-heading" className={session ? 'visually-hidden' : undefined}>
                    {routeSessionId && !session
                      ? 'Session not found'
                      : (session?.title ?? project?.name ?? 'Project not found')}
                  </h1>
                  {sessionApprovals > 0 && (
                    <a
                      className="session-approvals"
                      href="/approvals"
                      onClick={(event) => {
                        if (
                          navigate &&
                          !event.metaKey &&
                          !event.ctrlKey &&
                          !event.shiftKey &&
                          !event.altKey
                        ) {
                          event.preventDefault();
                          navigate('inbox');
                        }
                      }}
                    >
                      {sessionApprovals} actionable{' '}
                      {sessionApprovals === 1 ? 'approval' : 'approvals'} in this session · Review
                      all approvals
                    </a>
                  )}
                </section>
              )}
            {data &&
              (routeProjectId || routeSessionId) &&
              (!project || (routeSessionId && !session)) && (
                <p role="alert" className="error">
                  Project or session not found in this project.
                </p>
              )}
            {session && (
              <div className={`session-workbench ${detailsOpen ? 'details-open' : ''}`}>
                <div className="session-canvas">
                  <SessionAgent
                    key={session.id}
                    api={api}
                    sessionId={session.id}
                    projectName={project?.name ?? 'this project'}
                    root={project?.path ?? null}
                    runtimes={runtimes}
                    defaultRuntime={runtimes?.find((item) => item.available)?.runtime ?? 'codex'}
                    onActivity={() => {
                      if (active.current) void client.invalidateQueries({ queryKey: stateKey });
                    }}
                    onShowContext={() => {
                      setDetailsOpen(true);
                      requestAnimationFrame(() =>
                        document.getElementById('session-details')?.focus(),
                      );
                    }}
                    focusComposer={focusSession === session.id}
                    onSnapshot={setAgentSession}
                    workspace={data}
                    projectId={project?.id}
                    openSession={(id, view) => {
                      if (view) setSessionViews((current) => ({ ...current, [id]: view }));
                      if (project) openProject(project.id, id);
                    }}
                    initialView={sessionViews[session.id]}
                  />
                  {(codexEnabled ||
                    repositoryEnabled ||
                    runtimeConfig.isError ||
                    repositoryConfig.isError ||
                    data.runs.some((item) => item.sessionId === session.id)) && (
                    // Managed tasks are opt-in on the engine; once configured or used they stay in view.
                    <details className="managed-tasks" key={`managed-${session.id}`} open>
                      <summary>
                        Managed tasks ·{' '}
                        {data.runs.filter((item) => item.sessionId === session.id).length} attempts
                      </summary>
                      {(codexEnabled || repositoryEnabled) && !repositoryConfig.isPending ? (
                        <ManagedTaskForm
                          key={session.id}
                          sessionId={session.id}
                          draft={taskDrafts[session.id] ?? ''}
                          mode={
                            taskChoices[session.id]?.mode ??
                            (repositoryEnabled && project?.path ? 'repository' : 'text-only')
                          }
                          runtime={taskChoices[session.id]?.runtime ?? 'codex'}
                          repositoryEnabled={repositoryEnabled}
                          repositoryPath={project?.path ?? null}
                          textEnabled={codexEnabled}
                          onChoice={(choice) =>
                            setTaskChoices((current) => ({ ...current, [session.id]: choice }))
                          }
                          onDraft={(value) => {
                            setTaskChoices((current) =>
                              current[session.id]
                                ? current
                                : {
                                    ...current,
                                    [session.id]: {
                                      mode:
                                        repositoryEnabled && project?.path
                                          ? 'repository'
                                          : 'text-only',
                                      runtime: 'codex',
                                    },
                                  },
                            );
                            setTaskDrafts((current) => ({ ...current, [session.id]: value }));
                          }}
                          execute={execute}
                          disabled={
                            locked ||
                            data.runs.some(
                              (run) =>
                                sessions.some((entry) => entry.id === run.sessionId) &&
                                ['created', 'running', 'cancelPending'].includes(run.status),
                            )
                          }
                        />
                      ) : (
                        <output className="fine runtime-config-status block">
                          {runtimeConfig.isPending || repositoryConfig.isPending
                            ? 'Checking runtime configuration…'
                            : runtimeConfig.isError
                              ? 'Runtime configuration unavailable. Use Engine details → Refresh to retry.'
                              : 'Managed tasks are not configured on this engine.'}
                        </output>
                      )}
                      {repositoryConfig.isError && (
                        <output className="fine block">
                          Repository configuration unavailable. Repository tools stay disabled; use
                          Engine details → Refresh to retry.
                        </output>
                      )}
                      <section className="panel history-panel" aria-labelledby="history-heading">
                        <SectionTitle
                          id="history-heading"
                          title="Attempt history"
                          count={data.runs.filter((item) => item.sessionId === session.id).length}
                        />
                        <RunHistory
                          state={data}
                          sessionId={session.id}
                          execute={execute}
                          disabled={locked}
                        />
                      </section>
                    </details>
                  )}
                </div>
                <aside
                  id="session-details"
                  className="session-inspector"
                  ref={inspectorRef}
                  aria-label="Session details"
                  hidden={!detailsOpen}
                  tabIndex={-1}
                >
                  <h2>Session details</h2>
                  <p className="fine">Created {date(session.createdAt)}</p>
                  {project && (
                    <>
                      <div className="inspector-section">
                        <h3>Project context</h3>
                        <p>{project.name}</p>
                        <dl>
                          <dt>Directory</dt>
                          <dd>
                            {project.path ?? 'No directory attached · required for future coding'}
                          </dd>
                        </dl>
                        <ProjectActions onOpen={() => setSettingsProjectId(project.id)} />
                      </div>
                      <div className="inspector-section">
                        <h3>Project instructions</h3>
                        <p className="fine">Stored in the app database</p>
                        <section
                          className="project-instructions"
                          ref={instructionsRef}
                          // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the complete saved instructions.
                          tabIndex={0}
                          aria-label="Saved project instructions"
                        >
                          <pre>{project.instructions || 'No instructions configured.'}</pre>
                        </section>
                      </div>
                    </>
                  )}
                  <SessionAgentDetails
                    api={api}
                    project={project}
                    state={data}
                    session={agentSession?.sessionId === session.id ? agentSession : null}
                    openSession={(id, view) => project && openSessionView(project.id, id, view)}
                  />
                  <div className="inspector-section">
                    <h3>Runtimes</h3>
                    <p className="fine">
                      Codex and Claude Code run with your own logins in{' '}
                      {project?.path ? 'the attached directory' : 'a private scratch folder'}, with
                      their native tools and the project instructions above.
                    </p>
                    <p className="fine">
                      Ask before changes: every edit and command waits for your approval in the
                      conversation. Auto-edit project: edits inside the directory run without
                      asking; anything beyond it still asks.
                    </p>
                    {runtimes?.map((item) => (
                      <p className="fine" key={item.runtime}>
                        {item.runtime === 'claude' ? 'Claude Code' : 'Codex'}
                        {item.version ? ` ${item.version}` : ''} · {item.detail}
                      </p>
                    ))}
                  </div>
                  <details className="diagnostics panel" key={session.id}>
                    <summary>Diagnostics: record an unavailable attempt</summary>
                    <p className="muted">
                      Records a terminal runtime unavailable outcome. No process will start, and the
                      session remains available for another attempt.
                    </p>
                    <ActionForm
                      label="Record unavailable attempt"
                      disabled={locked}
                      onSubmit={async (form) => {
                        await execute({
                          kind: 'run',
                          sessionId: session.id,
                          runtime: form.get('runtime') === 'codex' ? 'codex' : 'claude',
                        });
                      }}
                    >
                      <label htmlFor="runtime">Runtime</label>
                      <select id="runtime" name="runtime">
                        <option value="claude">Claude (unavailable)</option>
                        <option value="codex">Codex (unavailable)</option>
                      </select>
                    </ActionForm>
                  </details>
                </aside>
              </div>
            )}
          </div>
        )}
        {view === 'skills' && <SkillsView api={api} projects={data?.projects ?? []} />}
        {data && view === 'agents' && (
          <AgentsView
            api={api}
            state={data}
            onChange={() => void client.invalidateQueries({ queryKey: stateKey })}
          />
        )}
        {data && view === 'inbox' && (
          <section className="inbox-view" aria-labelledby="approvals-heading">
            <SectionTitle
              id="approvals-heading"
              title="Approval requests"
              count={actionableApprovals?.length ?? 0}
              countLabel={`${actionableApprovals?.length ?? 0} actionable requests`}
            />
            <p className="fine">Decisions bind to the exact request and runner incarnation</p>
            <ApprovalInbox state={data} now={now} disabled={locked} execute={execute} />
          </section>
        )}
        {data && view === 'activity' && (
          <section className="activity-view" aria-labelledby="activity-heading">
            <SectionTitle id="activity-heading" title="Events" count={data.activity.length} />
            {data.activity.length ? (
              <ol className="activity-list">
                {[...data.activity].reverse().map((item) => (
                  <li key={item.id}>
                    <time dateTime={item.createdAt} title={date(item.createdAt)}>
                      {stamp(item.createdAt)}
                    </time>
                    <strong>{humanize(item.type)}</strong>
                    {item.runId && <p className="fine">{activityContext(data, item.runId)}</p>}
                    <details>
                      <summary>Details</summary>
                      <dl>
                        <dt>Event type</dt>
                        <dd>{item.type}</dd>
                        <dt>Run</dt>
                        <dd>{item.runId ?? 'Workspace event'}</dd>
                      </dl>
                      <pre>{JSON.stringify(item.data, null, 2)}</pre>
                    </details>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="empty">No activity recorded yet.</p>
            )}
          </section>
        )}
      </main>
      {project && (
        <ProjectSettingsDialog
          key={project.id}
          project={project}
          disabled={locked}
          execute={execute}
          open={settingsProjectId === project.id}
          onClose={() => setSettingsProjectId('')}
        >
          {data && (
            <ProjectAgentSettingsForm
              api={api}
              project={project}
              settings={agentSettingsFor(project, data.projectAgentSettings)}
              configs={data.agentConfigs ?? []}
              onSaved={() => void client.invalidateQueries({ queryKey: stateKey })}
              onManageAgents={() => {
                setSettingsProjectId('');
                navigate?.('agents');
              }}
              onEditTeam={() => {
                setSettingsProjectId('');
                openTeam(project.id);
              }}
            />
          )}
        </ProjectSettingsDialog>
      )}
      <Modal
        title="New project"
        id="new-project"
        open={creatingProject}
        pending={projectPending}
        onClose={() => setCreatingProject(false)}
      >
        <p className="muted">Bring related sessions together in one project.</p>
        <ActionForm
          label="Create project"
          disabled={locked}
          onPendingChange={setProjectPending}
          onSubmit={async (form) => {
            const origin = navigation.current;
            const result = await execute({
              kind: 'project',
              name: String(form.get('name')).trim(),
              path: String(form.get('path')) || null,
              instructions: String(form.get('instructions')),
            });
            setCreatingProject(false);
            if (navigation.current === origin) openProject(result.id);
          }}
        >
          <label htmlFor="project-name">Project name</label>
          <input
            id="project-name"
            name="name"
            required
            maxLength={200}
            placeholder="Name your project"
          />
          <DirectoryField
            id="project-path"
            label="Directory on workstation"
            active={creatingProject}
          >
            Optional. Use an existing absolute directory on the workstation for future coding. Git
            is optional.
          </DirectoryField>
          <label htmlFor="project-instructions">Project instructions (optional)</label>
          <textarea id="project-instructions" name="instructions" maxLength={8000} rows={4} />
          <p className="fine">Saved in the app database. No files are written to the directory.</p>
          <Button type="button" variant="secondary" onClick={() => setCreatingProject(false)}>
            Cancel
          </Button>
        </ActionForm>
      </Modal>
    </WorkspaceShell>
  );
}

function activityContext(state: WorkspaceState, runId: string | null) {
  const run = state.runs.find((item) => item.id === runId);
  const session = state.sessions.find((item) => item.id === run?.sessionId);
  const project = state.projects.find((item) => item.id === session?.projectId);
  return session
    ? `${project?.name ?? 'Project unavailable'} / ${session.title}`
    : 'Workspace-wide event';
}

function SectionTitle({
  id,
  title,
  count,
  countLabel,
}: {
  id: string;
  title: string;
  count: number;
  countLabel?: string;
}) {
  return (
    <div className="section-title">
      <h2 id={id}>{title}</h2>
      <span className="count">{countLabel ?? count}</span>
    </div>
  );
}

function ProjectActions({ onOpen }: { onOpen: () => void }) {
  const menu = useRef<HTMLDetailsElement>(null);
  useDismissDetails(menu);
  return (
    <div className="project-actions">
      <details ref={menu}>
        <summary aria-label="Project actions" className="icon-button">
          <Ellipsis className="ui-icon" size={16} strokeWidth={1.5} aria-hidden="true" />
        </summary>
        <Button
          variant="secondary"
          onClick={(event) => {
            const details = event.currentTarget.closest('details');
            if (details) {
              details.open = false;
              details.querySelector('summary')?.focus();
            }
            onOpen();
          }}
        >
          Project settings
        </Button>
      </details>
    </div>
  );
}

/** The Agents view: the agent library, and the teams built from it. */
function AgentsView({
  api,
  state,
  onChange,
}: {
  api: Api;
  state: WorkspaceState;
  onChange: () => void;
}) {
  const [tab, setTab] = useState<'agents' | 'teams'>('agents');
  return (
    <>
      <div className="pt-segmented agents-tabs" role="tablist" aria-label="Agents view">
        {(['agents', 'teams'] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            className={tab === value ? 'on' : ''}
            onClick={() => setTab(value)}
          >
            {value === 'agents' ? 'Agents' : 'Teams'}
          </button>
        ))}
      </div>
      {tab === 'agents' ? (
        <AgentLibrary api={api} agents={state.agentConfigs ?? []} onChange={onChange} />
      ) : (
        <TeamLibrary api={api} state={state} onChange={onChange} />
      )}
    </>
  );
}

function ProjectSettingsDialog({
  project,
  disabled,
  execute,
  open,
  onClose,
  children,
}: {
  project: Project;
  disabled: boolean;
  execute: (command: Command) => Promise<unknown>;
  open: boolean;
  onClose: () => void;
  children?: ReactNode;
}) {
  const [pending, setPending] = useState(false);
  return (
    <Modal
      title="Project settings"
      id="project-settings"
      open={open}
      pending={pending}
      onClose={onClose}
    >
      <p className="muted">
        Directory and instructions are app metadata. Saving does not launch a runtime or authorize
        tools.
      </p>
      <ProjectSettingsForm
        project={project}
        open={open}
        disabled={disabled}
        execute={execute}
        onPendingChange={setPending}
      />
      {children}
    </Modal>
  );
}

function ProjectSettingsForm({
  project,
  open,
  disabled,
  execute,
  onPendingChange,
}: {
  project: Project;
  open: boolean;
  disabled: boolean;
  execute: (command: Command) => Promise<unknown>;
  onPendingChange: (pending: boolean) => void;
}) {
  // Snapshot the edit baseline so polls cannot discard drafts or reattach untouched paths.
  const [draft, setDraft] = useState<{
    path: string;
    instructions: string;
    originalPath: string;
  } | null>(null);
  const settings = draft ?? {
    path: project.path ?? '',
    instructions: project.instructions,
    originalPath: project.path ?? '',
  };
  return (
    <ActionForm
      label="Save project settings"
      disabled={disabled}
      resetOnSuccess={false}
      onPendingChange={onPendingChange}
      onSubmit={async () => {
        await execute({
          kind: 'projectSettings',
          projectId: project.id,
          ...(settings.path === settings.originalPath ? {} : { path: settings.path || null }),
          instructions: settings.instructions,
        });
        setDraft(null);
      }}
    >
      <DirectoryField
        id="settings-path"
        active={open}
        label="Attached directory (optional)"
        value={settings.path}
        onChange={(path) => setDraft({ ...settings, path })}
      >
        Existing absolute directory on the workstation. Changing it explicitly reattaches this
        project; it grants no tool authority. Required for future coding.
      </DirectoryField>
      <label htmlFor="settings-instructions">Project instructions</label>
      <textarea
        id="settings-instructions"
        name="instructions"
        value={settings.instructions}
        onChange={(event) => setDraft({ ...settings, instructions: event.target.value })}
        maxLength={8000}
        rows={6}
      />
      <p className="fine">Saved in the app database and included in future runtime tasks.</p>
      <Button
        type="button"
        variant="secondary"
        disabled={!draft}
        onClick={(event) => {
          event.currentTarget.form?.reset();
          setDraft(null);
        }}
      >
        Discard changes
      </Button>
    </ActionForm>
  );
}

function ActionForm({
  children,
  label,
  disabled,
  onSubmit,
  resetOnSuccess = true,
  onPendingChange,
  showPlus = false,
}: {
  children: ReactNode;
  label: string;
  disabled: boolean;
  onSubmit: (data: FormData) => Promise<void>;
  resetOnSuccess?: boolean;
  onPendingChange?: (pending: boolean) => void;
  showPlus?: boolean;
}) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || pending) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    setError('');
    setPending(true);
    onPendingChange?.(true);
    try {
      await onSubmit(data);
      if (resetOnSuccess) form.reset();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setPending(false);
      onPendingChange?.(false);
    }
  }
  return (
    <form onSubmit={submit} onReset={() => setError('')} aria-busy={pending}>
      <fieldset disabled={disabled || pending}>
        {children}
        <Button type="submit">
          {showPlus && !pending && <span aria-hidden="true">+&nbsp; </span>}
          {pending ? 'Saving…' : label}
        </Button>
      </fieldset>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  );
}

export function ManagedTaskForm({
  sessionId,
  draft,
  onDraft,
  execute,
  disabled,
  repositoryEnabled = false,
  repositoryPath = null,
  textEnabled = true,
  mode = 'text-only',
  runtime = 'codex',
  onChoice,
}: {
  sessionId: string;
  draft: string;
  onDraft: (value: string) => void;
  execute: (command: Command) => Promise<unknown>;
  disabled: boolean;
  repositoryEnabled?: boolean;
  repositoryPath?: string | null;
  textEnabled?: boolean;
  mode?: 'text-only' | 'repository';
  runtime?: Runtime;
  onChoice?: (choice: { mode: 'text-only' | 'repository'; runtime: Runtime }) => void;
}) {
  const repository = mode === 'repository';
  const available = repository ? repositoryEnabled && !!repositoryPath : textEnabled;
  return (
    <section className="panel managed-task-panel" aria-labelledby="managed-task-heading">
      <h2 id="managed-task-heading">{repository ? 'Repository task' : 'Codex text task'}</h2>
      {(repositoryEnabled || repository) && (
        <fieldset className="task-options" disabled={disabled}>
          <legend className="sr-only">Task capabilities</legend>
          <label htmlFor="task-mode">Task mode</label>
          <select
            id="task-mode"
            value={mode}
            onChange={(event) =>
              onChoice?.({
                mode: event.target.value === 'repository' ? 'repository' : 'text-only',
                runtime,
              })
            }
          >
            <option value="repository" disabled={!repositoryEnabled || !repositoryPath}>
              Repository · read and approved writes
            </option>
            <option value="text-only" disabled={!textEnabled}>
              Text only · tools disabled
            </option>
          </select>
          {repository && (
            <>
              <label htmlFor="task-runtime">Agent runtime</label>
              <select
                id="task-runtime"
                value={runtime}
                onChange={(event) =>
                  onChoice?.({
                    mode,
                    runtime: event.target.value === 'claude' ? 'claude' : 'codex',
                  })
                }
              >
                <option value="codex">Codex</option>
                <option value="claude">Claude</option>
              </select>
            </>
          )}
        </fieldset>
      )}
      <div id="managed-task-help" className="fine">
        {repository ? (
          <>
            <p>
              Reads are scoped to the attached directory. Each exact file write waits for approval
              in Approvals and rechecks the previous file hash before applying. Edits affect this
              directory directly.
            </p>
            <p className="repository-scope">
              Directory: <code>{repositoryPath ?? 'No directory attached'}</code>
            </p>
            <p>
              No shell, web access, merge or push. Protected files and control data are
              inaccessible. To edit this running application's source, attach a separate checkout.
            </p>
            <details>
              <summary>Repository limits and context</summary>
              <p>
                Text reads up to 64 KiB; file writes up to 8 KiB. Your task, saved project
                instructions and tool results are sent through the selected personal runtime. Each
                attempt starts independently.
              </p>
            </details>
          </>
        ) : (
          <p>
            Uses your existing Codex subscription runtime. Your task and saved project instructions
            are sent to Codex, together with its configured global instructions. Tools are disabled:
            no repository reads, edits, shell, or web access. Each attempt starts independently.
          </p>
        )}
      </div>
      {repositoryEnabled && !repositoryPath && (
        <p className="fine">
          Attach a directory in Project settings to use Claude or Codex repository tools.
        </p>
      )}
      {!available && (
        <output className="error block">
          This task mode is unavailable. Choose another mode or refresh the connection.
        </output>
      )}
      <ActionForm
        label={repository ? 'Start repository task' : 'Start Codex text task'}
        disabled={disabled || !available}
        resetOnSuccess={false}
        onSubmit={async () => {
          if (!available) throw new Error('Task mode unavailable.');
          await execute(
            repository
              ? { kind: 'managedRun', sessionId, prompt: draft.trim(), runtime, mode: 'repository' }
              : { kind: 'managedRun', sessionId, prompt: draft.trim() },
          );
          onDraft('');
        }}
      >
        <label htmlFor="managed-task-prompt">
          {repository ? 'Repository task instructions' : 'Task for Codex'}
        </label>
        <textarea
          id="managed-task-prompt"
          name="prompt"
          value={draft}
          onChange={(event) => onDraft(event.target.value)}
          required
          maxLength={8000}
          rows={4}
          aria-describedby="managed-task-help"
        />
        {disabled && (
          <p className="fine">An active project task or connection update may block a new task.</p>
        )}
      </ActionForm>
    </section>
  );
}

export function RunHistory({
  state,
  sessionId,
  execute,
  disabled = false,
}: {
  state: WorkspaceState;
  sessionId: string | undefined;
  execute?: (command: Command) => Promise<unknown>;
  disabled?: boolean;
}) {
  const runs = state.runs.filter((run) => run.sessionId === sessionId).reverse();
  return runs.length ? (
    <ol className="run-list">
      {runs.map((run) => (
        <RunHistoryItem
          key={run.id}
          run={run}
          state={state}
          execute={execute}
          disabled={disabled}
        />
      ))}
    </ol>
  ) : (
    <p className="empty">No attempts in this session.</p>
  );
}

function RunHistoryItem({
  run,
  state,
  execute,
  disabled,
}: {
  run: WorkspaceState['runs'][number];
  state: WorkspaceState;
  execute?: (command: Command) => Promise<unknown>;
  disabled: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const events = state.activity.filter((event) => event.runId === run.id);
  const managed = events.some((event) => event.type === 'run.managedQueued');
  const uncertainWrite = events.some((event) => {
    const data = event.data.data;
    return (
      data &&
      typeof data === 'object' &&
      (('outcome' in data && data.outcome === 'unknown') ||
        ('status' in data && data.status === 'unknown'))
    );
  });
  const interrupted =
    uncertainWrite ||
    events.some((event) => event.type === 'run.interrupted' && event.data.outcome === 'unknown');
  const audits = events.flatMap((event) => {
    const data = event.data.data;
    if (
      event.type !== 'runner.progress' ||
      !data ||
      typeof data !== 'object' ||
      !('tool' in data) ||
      typeof data.tool !== 'string' ||
      !['repo_list', 'repo_read', 'repo_write'].includes(data.tool)
    )
      return [];
    const path = 'path' in data && typeof data.path === 'string' ? data.path.slice(0, 1024) : '';
    const status =
      'status' in data &&
      typeof data.status === 'string' &&
      [
        'requested',
        'read',
        'listed',
        'approved',
        'denied',
        'written',
        'failed',
        'unknown',
        'completed',
        'pending',
      ].includes(data.status)
        ? humanize(data.status)
        : 'Reported';
    return [{ id: event.id, tool: data.tool, path, status }];
  });
  let output = '';
  for (const event of events) {
    const data = event.data.data;
    if (
      event.type === 'runner.progress' &&
      data &&
      typeof data === 'object' &&
      !('tool' in data) &&
      'text' in data &&
      typeof data.text === 'string'
    ) {
      output += data.text.slice(0, 65536 - output.length);
      if (output.length === 65536) break;
    }
  }
  return (
    <li>
      <div className="section-title">
        <strong>{run.runtime === 'claude' ? 'Claude' : 'Codex'}</strong>
        <span className="badge">{humanize(run.status)}</span>
      </div>
      <p className="fine">
        {run.status === 'created'
          ? managed
            ? 'Queued · waiting for supervisor. Model has not started.'
            : 'Created ≠ launched. No runtime started.'
          : run.status === 'runtimeUnavailable'
            ? 'Terminal outcome: runtime unavailable. No process started.'
            : `Engine-reported status: ${humanize(run.status)}`}
      </p>
      {interrupted && (
        <output className="error block">
          Interrupted · outcome unknown. This attempt was not replayed.
        </output>
      )}
      {uncertainWrite && (
        <p className="error">
          A repository operation has an unknown outcome. Inspect the file before starting another
          task; it will not be retried automatically.
        </p>
      )}
      {audits.length > 0 && (
        <ol className="tool-audits" aria-label="Repository tool activity">
          {audits.map((audit) => (
            <li key={audit.id}>
              <strong>{audit.tool}</strong> <code>{audit.path}</code> <span>{audit.status}</span>
            </li>
          ))}
        </ol>
      )}
      {output && (
        <section
          className="run-output"
          aria-label={`${run.runtime === 'claude' ? 'Claude' : 'Codex'} output`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the complete runtime output.
          tabIndex={0}
        >
          <pre>{output}</pre>
        </section>
      )}
      {managed && execute && ['created', 'running', 'cancelPending'].includes(run.status) && (
        <div className="run-controls">
          <Button
            variant="secondary"
            disabled={disabled || pending || run.status === 'cancelPending'}
            onClick={async () => {
              if (disabled || pending || run.status === 'cancelPending') return;
              setPending(true);
              setError('');
              try {
                await execute({ kind: 'cancelRun', runId: run.id });
              } catch (cause) {
                setError(message(cause));
              } finally {
                setPending(false);
              }
            }}
          >
            {run.status === 'cancelPending'
              ? 'Waiting for stop confirmation…'
              : pending
                ? 'Requesting stop…'
                : 'Stop task'}
          </Button>
          {run.status === 'cancelPending' && (
            <output className="fine">
              Stop requested. Waiting for the runner to confirm termination.
            </output>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
      <time dateTime={run.createdAt}>{date(run.createdAt)}</time>
      <details>
        <summary>Attempt identity</summary>
        <dl>
          <dt>Run</dt>
          <dd>{run.id}</dd>
          <dt>Status code</dt>
          <dd>{run.status}</dd>
          <dt>Incarnation</dt>
          <dd>{run.incarnationId ?? 'None — not launched'}</dd>
        </dl>
      </details>
    </li>
  );
}

function ApprovalInbox({
  state,
  now,
  disabled,
  execute,
}: {
  state: WorkspaceState;
  now: number;
  disabled: boolean;
  execute: (command: Command) => Promise<unknown>;
}) {
  return state.approvals.length ? (
    <div className="approval-list">
      {[...state.approvals].reverse().map((approval) => (
        <ApprovalCard
          key={approval.id}
          approval={approval}
          state={state}
          now={now}
          disabled={disabled}
          execute={execute}
        />
      ))}
    </div>
  ) : (
    <div className="empty-stage">
      <div className="empty-stage-copy">
        <p className="empty">
          No approval requests. Repository reads run within project scope; proposed writes will
          appear here for an exact decision.
        </p>
      </div>
      <ApprovalsStage />
    </div>
  );
}

export function ApprovalCard({
  approval,
  state,
  now,
  disabled,
  execute,
}: {
  approval: Approval;
  state: WorkspaceState;
  now: number;
  disabled: boolean;
  execute: (command: Command) => Promise<unknown>;
}) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const reason = approvalBlockReason(approval, state.runs, now);
  const repositoryWrite =
    (approval.operation.kind === 'repo.write' || approval.operation.type === 'repo.write.v1') &&
    typeof approval.operation.path === 'string' &&
    typeof approval.operation.content === 'string';
  async function decide(decision: 'approve' | 'deny') {
    if (disabled || pending || approvalBlockReason(approval, state.runs, Date.now())) return;
    setPending(true);
    setError('');
    try {
      await execute({ kind: 'decision', approval, decision });
    } catch (cause) {
      setError(message(cause));
    } finally {
      setPending(false);
    }
  }
  return (
    <article className="approval-card" aria-label={`Approval ${approval.id}`}>
      <div className="section-title">
        <h3>Exact request</h3>
        <span className="badge">
          {approval.consumedAt !== null ? 'Consumed' : humanize(approval.status)}
        </span>
      </div>
      <p className="approval-context">{activityContext(state, approval.runId)}</p>
      <p className="fine">
        Expires <time dateTime={approval.expiresAt}>{date(approval.expiresAt)}</time>
      </p>
      {repositoryWrite && (
        <section className="write-preview" aria-label="Repository write preview">
          <h4>Repository write approval</h4>
          <dl>
            <dt>File</dt>
            <dd>{String(approval.operation.path)}</dd>
            <dt>Previous SHA-256</dt>
            <dd>
              {typeof approval.operation.expectedSha256 === 'string'
                ? approval.operation.expectedSha256
                : 'Create only · file must not exist'}
            </dd>
            <dt>Proposed SHA-256</dt>
            <dd>
              {String(
                approval.operation.newSha256 ??
                  approval.operation.contentSha256 ??
                  'Bound by request fingerprint',
              )}
            </dd>
          </dl>
          <h4>Exact proposed content</h4>
          <pre>{String(approval.operation.content)}</pre>
          <p className="fine">
            Approving authorizes this content once for this file. A changed file hash invalidates
            the write.
          </p>
        </section>
      )}
      <h4>Operation · full JSON</h4>
      <pre>{JSON.stringify(approval.operation, null, 2)}</pre>
      <details>
        <summary>Request identity & technical metadata</summary>
        <dl>
          <dt>Approval</dt>
          <dd>{approval.id}</dd>
          <dt>Request ID</dt>
          <dd>{approval.requestId}</dd>
          <dt>Run</dt>
          <dd>{approval.runId}</dd>
          <dt>Incarnation</dt>
          <dd>{approval.incarnationId}</dd>
          <dt>Fingerprint</dt>
          <dd>{approval.fingerprint}</dd>
          <dt>Expires</dt>
          <dd>
            <time dateTime={approval.expiresAt}>{approval.expiresAt}</time>
          </dd>
        </dl>
      </details>
      <p className="fine">
        {reason ?? 'Pending exact human decision. Review the complete operation before deciding.'}
      </p>
      <div className="actions">
        <Button
          disabled={disabled || pending || !!reason}
          onClick={() => {
            void decide('approve');
          }}
        >
          Approve exact request
        </Button>
        <Button
          variant="danger"
          disabled={disabled || pending || !!reason}
          onClick={() => {
            void decide('deny');
          }}
        >
          Deny
        </Button>
      </div>
      {pending && <output className="block">Submitting decision…</output>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </article>
  );
}

/** Session details: a coordinator's own team, a worker's coordinator, or a single agent. */
function SessionAgentDetails({
  api,
  project,
  state,
  session,
  openSession,
}: {
  api: Api;
  project: Project | undefined;
  state: WorkspaceState | undefined;
  session: AgentSession | null;
  openSession: (sessionId: string, view?: 'diff') => void;
}) {
  if (!session || !state || !project) return null;
  const settings = session.role === 'coordinator' ? snapshotSettings(project, session) : null;
  if (settings)
    return (
      <div className="inspector-section">
        <SessionTeamCard
          api={api}
          project={project}
          state={state}
          sessionId={session.sessionId}
          settings={settings}
          openSession={openSession}
        />
      </div>
    );
  const task = state.tasks?.find((item) => item.workerSessionId === session.sessionId);
  const coordinator = task && state.sessions.find((item) => item.id === task.coordinatorSessionId);
  return (
    <div className="inspector-section">
      <h3>Agent</h3>
      {session.agent || session.runtime ? (
        <p>
          <span
            className="runtime-mark"
            data-runtime={session.agent?.runtime ?? session.runtime ?? undefined}
            aria-hidden="true"
          />
          <strong>
            {session.agent?.name ||
              runtimeLabel(session.agent?.runtime ?? session.runtime ?? 'codex')}
          </strong>
          <span className="fine">
            {' '}
            ·{' '}
            {[session.agent?.model || 'default model', session.agent?.effort]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </p>
      ) : (
        <p className="fine">Chosen when the first message is sent.</p>
      )}
      <p className="fine">
        {session.permission === 'auto' ? 'Auto-edit project' : 'Ask before changes'}
      </p>
      {coordinator && (
        <p className="fine">
          Worker for{' '}
          <button type="button" className="link-button" onClick={() => openSession(coordinator.id)}>
            {coordinator.title}
          </button>
          . Its team is shown there.
        </p>
      )}
    </div>
  );
}
