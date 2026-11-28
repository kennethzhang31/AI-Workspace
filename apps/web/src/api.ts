import type {
  AgentConfig,
  AgentDiff,
  AgentEvent,
  AgentItem,
  AgentPermission,
  AgentRuntime,
  AgentRuntimeStatus,
  AgentSession,
  AgentTask,
  AgentTeam,
  Appearance,
  Approval,
  CoordinatorGuidanceState,
  EvalCase,
  EvalCaseStatus,
  EvalEstimate,
  EvalGateDecision,
  EvalRun,
  EvalRunInput,
  EvalTrial,
  EvalTrialSummary,
  LibraryConfig,
  LibraryExportInput,
  LibraryExportResult,
  LibraryGraph,
  LibraryHistoryEntry,
  LibraryNote,
  LibraryOutline,
  LibrarySearchHit,
  LibraryTreeNode,
  MailAccount,
  MailAccountInput,
  MailFolderRole,
  MailMessage,
  MailMessageSummary,
  MailSettings,
  MailUpload,
  NeedsYouItem,
  Project,
  ProjectAgentSettings,
  ProjectMemory,
  ProjectOutcomes,
  ReviewPass,
  ReviewProposal,
  Run,
  Runtime,
  RuntimeModels,
  Session,
  SkillDetail,
  SkillMetadata,
  SkillSelectionInput,
  TaskOverlap,
  WorkspaceState,
  WritingAcceptOpsResult,
  WritingChapterSummary,
  WritingConfig,
  WritingEvent,
  WritingImportInput,
  WritingProposal,
  WritingRunInput,
  WritingSettings,
} from '@ai-workspace/shared';
import {
  CHAT_LIMITS,
  type ChatConfig,
  type ChatConversation,
  type ChatEvent,
  type ChatTranscript,
  chatConfigSchema,
  chatEventSchema,
  readSSE,
} from '@ai-workspace/shared';

type AgentFields = Pick<
  AgentConfig,
  'name' | 'description' | 'role' | 'useFor' | 'runtime' | 'model' | 'effort' | 'prompt'
>;
type AgentTeamFields = Pick<
  AgentTeam,
  'name' | 'description' | 'instructions' | 'workers' | 'defaultWorkerConfigId'
>;

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** A stable code from the engine, for the cases the UI must tell apart. */
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export type Command =
  | { kind: 'project'; name: string; path: string | null; instructions?: string }
  | { kind: 'projectSettings'; projectId: string; path?: string | null; instructions: string }
  | { kind: 'session'; projectId: string; title: string }
  | { kind: 'run'; sessionId: string; runtime: Runtime }
  | {
      kind: 'managedRun';
      sessionId: string;
      prompt: string;
      runtime?: Runtime;
      mode?: 'text-only' | 'repository';
    }
  | { kind: 'cancelRun'; runId: string }
  | { kind: 'decision'; approval: Approval; decision: 'approve' | 'deny' };

export interface RepositoryConfig {
  enabled: boolean;
  runtimes: ['claude', 'codex'];
}

export interface RuntimeConfig {
  codex: { enabled: boolean; mode: 'text-only' };
  claude: { enabled: false };
}

export interface MailConfig {
  accounts: MailAccount[];
  settings: MailSettings;
  models: string[];
  drafting: boolean;
}
export interface MailCompose {
  accountId: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text?: string;
  replyTo?: string;
  forward?: string;
  uploads?: string[];
  draftId?: string;
}
export type MailFilter = {
  folder: MailFolderRole;
  accountId?: string;
  q?: string;
  starred?: boolean;
  before?: string;
};

/** The fields of a case the person can edit; anything left out stays. */
export type EvalCaseEdit = Partial<
  Pick<
    EvalCase,
    | 'title'
    | 'notes'
    | 'kind'
    | 'prompt'
    | 'criteria'
    | 'checkCommand'
    | 'paths'
    | 'setupCommand'
    | 'referenceRevision'
  >
>;

/** What a run would use, from the estimate routes. */
export interface EvalPlan {
  estimate: EvalEstimate;
  k: number;
  budget: EvalRun['budget'];
  cases: { id: string; title: string; kind: EvalCase['kind'] }[];
}
export interface EvalRunView {
  run: EvalRun;
  trials: EvalTrialSummary[];
  cases: { id: string; title: string; kind: EvalCase['kind']; checked: boolean }[];
}
/** A proposal's gate as the Needs you card shows it. */
export interface EvalGateState {
  verdict: EvalGateDecision['verdict'] | null;
  baseline: EvalRun;
  candidate: EvalRun;
  baselineReused: boolean;
  baselineTrials: EvalTrialSummary[];
  candidateTrials: EvalTrialSummary[];
  cases: { id: string; title: string; kind: EvalCase['kind']; checked: boolean }[];
  evidenceCases: { id: string; title: string }[];
  replacement: string | null;
  decision: EvalGateDecision | null;
  costNote: string | null;
  active: boolean;
}
export interface EvalGatePlan extends EvalPlan {
  baselineReused: boolean;
  evidenceCases: { id: string; title: string }[];
  /** Cases with no check command: not run in the gate and not counted. */
  unscoredCases?: { id: string; title: string }[];
}

export function createApi() {
  async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`/api/v1/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) {
      if (path === 'directories/select' && response.status === 404)
        throw new ApiError(
          404,
          'Native folder selection endpoint is missing (HTTP 404). Restart the updated workstation engine and retry Browse',
        );
      if (path === 'runtime/config' || path === 'repository/config')
        throw new ApiError(
          response.status,
          `Runtime configuration unavailable (HTTP ${response.status}). Refresh to retry.`,
        );
      if (path === 'chat/config') {
        const message =
          response.status === 404
            ? 'Chat configuration endpoint was not found (HTTP 404). Check the engine connection; if the engine was recently updated, restart it and retry.'
            : response.status === 401
              ? 'Engine rejected local access. Check the engine/proxy version and restart the engine if it was updated.'
              : `Engine could not load Chat configuration (HTTP ${response.status}). Retry, or check the engine connection.`;
        throw new ApiError(response.status, message);
      }
      const data: unknown = await response.json().catch(() => null);
      const message =
        data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
          ? data.error
          : `Engine request failed (${response.status})`;
      const code =
        data && typeof data === 'object' && 'code' in data && typeof data.code === 'string'
          ? data.code
          : undefined;
      throw new ApiError(response.status, message, code);
    }
    return response.json() as Promise<T>;
  }
  return {
    selectDirectory: (path: string | undefined, signal: AbortSignal) =>
      request<{ status: 'selected'; path: string } | { status: 'cancelled' }>(
        'directories/select',
        path ? { path } : {},
        signal,
      ),
    async repositoryConfig(signal?: AbortSignal): Promise<RepositoryConfig> {
      try {
        const data = await request<unknown>('repository/config', undefined, signal);
        if (
          !data ||
          typeof data !== 'object' ||
          Array.isArray(data) ||
          Object.keys(data).sort().join(',') !== 'enabled,runtimes' ||
          !('enabled' in data) ||
          typeof data.enabled !== 'boolean' ||
          !('runtimes' in data) ||
          !Array.isArray(data.runtimes) ||
          data.runtimes.length !== 2 ||
          data.runtimes[0] !== 'claude' ||
          data.runtimes[1] !== 'codex'
        )
          throw new Error();
        return { enabled: data.enabled, runtimes: ['claude', 'codex'] };
      } catch (error) {
        if (signal?.aborted || error instanceof ApiError) throw error;
        throw new Error('Repository configuration unavailable. Refresh to retry.');
      }
    },
    async runtimeConfig(signal?: AbortSignal): Promise<RuntimeConfig> {
      try {
        const data = await request<unknown>('runtime/config', undefined, signal);
        if (
          !data ||
          typeof data !== 'object' ||
          Array.isArray(data) ||
          Object.keys(data).sort().join(',') !== 'claude,codex' ||
          !('codex' in data) ||
          !data.codex ||
          typeof data.codex !== 'object' ||
          Array.isArray(data.codex) ||
          Object.keys(data.codex).sort().join(',') !== 'enabled,mode' ||
          !('enabled' in data.codex) ||
          typeof data.codex.enabled !== 'boolean' ||
          !('mode' in data.codex) ||
          data.codex.mode !== 'text-only' ||
          !('claude' in data) ||
          !data.claude ||
          typeof data.claude !== 'object' ||
          Array.isArray(data.claude) ||
          Object.keys(data.claude).join(',') !== 'enabled' ||
          !('enabled' in data.claude) ||
          data.claude.enabled !== false
        )
          throw new Error();
        return {
          codex: { enabled: data.codex.enabled, mode: 'text-only' },
          claude: { enabled: false },
        };
      } catch (error) {
        if (signal?.aborted || error instanceof ApiError) throw error;
        throw new Error('Runtime configuration unavailable. Refresh to retry.');
      }
    },
    async chatConfig(signal?: AbortSignal): Promise<ChatConfig> {
      const invalid =
        'Engine returned invalid Chat configuration. Check the engine connection and retry.';
      let data: unknown;
      try {
        data = await request<unknown>('chat/config', undefined, signal);
      } catch (error) {
        if (signal?.aborted || error instanceof ApiError) throw error;
        throw new Error(
          error instanceof SyntaxError
            ? invalid
            : 'Cannot reach the engine to load Chat configuration. Check the engine connection and retry.',
        );
      }
      const result = chatConfigSchema.safeParse(data);
      if (!result.success) throw new Error(invalid);
      return result.data;
    },
    chats: (before?: string, signal?: AbortSignal) =>
      request<{ conversations: ChatConversation[]; nextCursor: string | null }>(
        `chat/conversations${before ? `?before=${encodeURIComponent(before)}` : ''}`,
        undefined,
        signal,
      ),
    chat: (id: string, signal?: AbortSignal) =>
      request<ChatTranscript>(`chat/conversations/${encodeURIComponent(id)}`, undefined, signal),
    createChat: (modelId: string) => request<ChatConversation>('chat/conversations', { modelId }),
    deleteChat: (id: string) =>
      request<{ deleted: true }>(`chat/conversations/${encodeURIComponent(id)}/delete`, {}),
    moveChat: (id: string, projectId: string) =>
      request<ChatConversation>(`chat/conversations/${encodeURIComponent(id)}/project`, {
        projectId,
      }),
    stopChat: (id: string, responseId: string) =>
      request(`chat/conversations/${encodeURIComponent(id)}/stop`, { responseId }),
    async sendChat(
      id: string,
      content: string,
      modelId: string,
      signal: AbortSignal,
      receive: (event: ChatEvent) => void,
    ) {
      const response = await fetch(
        `/api/v1/chat/conversations/${encodeURIComponent(id)}/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content, modelId }),
          signal,
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
        },
      );
      if (!response.ok || !response.body)
        throw new ApiError(
          response.status,
          response.status === 409
            ? 'A response is already active. Refresh this chat.'
            : 'Chat request rejected. Check the model and history limits.',
        );
      if (!response.headers.get('content-type')?.startsWith('text/event-stream'))
        throw new Error('Invalid chat stream');
      let responseId = '',
        terminal = false,
        outputBytes = 0,
        thinkingBytes = 0,
        toolEvents = 0;
      for await (const frame of readSSE(response.body, CHAT_LIMITS.streamFrameBytes)) {
        const event = chatEventSchema.parse(JSON.parse(frame.data));
        if (frame.event !== event.event || terminal) throw new Error('Invalid chat stream');
        if (event.event === 'response.started') {
          if (
            responseId ||
            event.conversation.id !== id ||
            event.userMessage.conversationId !== id ||
            event.assistantMessage.conversationId !== id ||
            event.assistantMessage.id !== event.responseId ||
            event.conversation.activeResponseId !== event.responseId ||
            event.userMessage.role !== 'user' ||
            event.assistantMessage.role !== 'assistant' ||
            event.assistantMessage.status !== 'streaming'
          )
            throw new Error('Invalid response identity');
          responseId = event.responseId;
        } else {
          if (!responseId || event.responseId !== responseId)
            throw new Error('Invalid response identity');
          if (event.event === 'response.delta') {
            outputBytes += new TextEncoder().encode(event.text).length;
            if (outputBytes > CHAT_LIMITS.assistantBytes) throw new Error('Response limit');
          } else if (event.event === 'response.thinking') {
            // Thinking has its own budget, so it never counts against the answer.
            thinkingBytes += new TextEncoder().encode(event.text).length;
            if (thinkingBytes > CHAT_LIMITS.thinkingBytes) throw new Error('Response limit');
          } else if (event.event === 'response.tool') {
            // Each call is sent once when it starts and once when it finishes.
            toolEvents++;
            if (toolEvents > CHAT_LIMITS.toolRounds * CHAT_LIMITS.toolCallsPerRound * 2)
              throw new Error('Response limit');
          } else {
            if (
              event.message.id !== responseId ||
              event.message.conversationId !== id ||
              event.message.role !== 'assistant' ||
              event.message.status !==
                (event.event === 'response.completed'
                  ? 'complete'
                  : event.event === 'response.interrupted'
                    ? 'interrupted'
                    : 'failed')
            )
              throw new Error('Invalid terminal response');
            terminal = true;
          }
        }
        receive(event);
      }
      if (!terminal)
        throw new Error('Response interrupted. Saved state refreshed; nothing was resent.');
    },
    state: (signal?: AbortSignal) => request<WorkspaceState>('state', undefined, signal),
    library: {
      config: () => request<LibraryConfig>('library/config'),
      setRoot: (root: string | null) => request<LibraryConfig>('library/root', { root }),
      tree: () => request<{ tree: LibraryTreeNode[] }>('library/tree').then((r) => r.tree),
      note: (path: string) => request<LibraryNote>(`library/note?${new URLSearchParams({ path })}`),
      write: (path: string, content: string, baseVersion: string | null) =>
        request<{ version: string }>('library/note', { path, content, baseVersion }),
      rename: (from: string, to: string) =>
        request<{ path: string; updated: string[] }>('library/rename', { from, to }),
      remove: (path: string) => request<{ path: string }>('library/delete', { path }),
      search: (q: string) =>
        request<{ hits: LibrarySearchHit[] }>(`library/search?${new URLSearchParams({ q })}`).then(
          (r) => r.hits,
        ),
      resolve: (link: string, from: string) =>
        request<{ path: string | null }>(`library/resolve?${new URLSearchParams({ link, from })}`),
      history: (path: string) =>
        request<{ entries: LibraryHistoryEntry[] }>(
          `library/history?${new URLSearchParams({ path })}`,
        ).then((r) => r.entries),
      restore: (path: string, id: string, baseVersion: string) =>
        request<{ version: string }>('library/restore', { path, id, baseVersion }),
      create: (value: {
        kind: 'fic' | 'canon-note' | 'chapter';
        fandom: string;
        title?: string;
        ficTitle?: string;
        type?: 'Characters' | 'Places' | 'Factions' | 'Items' | 'Lore' | 'Timeline';
      }) => request<{ path: string; created: string[] }>('library/create', value),
      diverge: (canonPath: string, ficPath: string) =>
        request<{ path: string }>('library/diverge', { canonPath, ficPath }),
      exportStory: (value: LibraryExportInput) =>
        request<LibraryExportResult>('library/export', value),
      outline: (fic: string) =>
        request<LibraryOutline>(`library/outline?${new URLSearchParams({ fic })}`),
      graph: (scope: string) =>
        request<LibraryGraph>(`library/graph?${new URLSearchParams({ scope })}`),
      ai: {
        config: () => request<WritingConfig>('library/ai/config'),
        saveSettings: (settings: WritingSettings) =>
          request<WritingSettings>('library/ai/settings', settings),
        proposals: (path: string) =>
          request<{ proposals: WritingProposal[] }>(
            `library/ai/proposals?${new URLSearchParams({ path })}`,
          ).then((r) => r.proposals),
        summaries: (path: string) =>
          request<{ chapters: WritingChapterSummary[] }>(
            `library/ai/summaries?${new URLSearchParams({ path })}`,
          ).then((r) => r.chapters),
        /** Extract: applies the chosen changes (by index) to the fic's notes. */
        acceptOps: (proposalId: string, ops: number[]) =>
          request<WritingAcceptOpsResult>('library/ai/accept', { proposalId, ops }),
        /** Import: creates the reviewed note; fails with 409 when the title is taken. */
        acceptNote: (proposalId: string, title: string, content: string) =>
          request<{ path: string; version: string }>('library/ai/accept', {
            proposalId,
            title,
            content,
          }),
        stop: (proposalId: string) => request('library/ai/stop', { proposalId }),
        discard: (proposalId: string) => request('library/ai/discard', { proposalId }),
        accept: (proposalId: string, text: string, baseVersion: string) =>
          request<{ version: string; content: string }>('library/ai/accept', {
            proposalId,
            text,
            baseVersion,
          }),
        /** Streams one run. Resolves when the stream ends; `receive` sees every event. */
        async run(
          input: WritingRunInput | WritingImportInput,
          signal: AbortSignal,
          receive: (event: WritingEvent) => void,
        ) {
          const response = await fetch('/api/v1/library/ai/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
            signal,
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
          });
          if (!response.ok || !response.body) {
            let message = 'The draft request was rejected';
            let code: string | undefined;
            try {
              const body = (await response.json()) as {
                error?: string;
                message?: string;
                code?: string;
              };
              message = body.error ?? body.message ?? message;
              code = body.code;
            } catch {
              // Keep the generic message.
            }
            throw new ApiError(response.status, message, code);
          }
          if (!response.headers.get('content-type')?.startsWith('text/event-stream'))
            throw new Error('Invalid draft stream');
          let terminal = false;
          for await (const frame of readSSE(response.body, CHAT_LIMITS.streamFrameBytes, signal)) {
            const event = JSON.parse(frame.data) as WritingEvent;
            if (frame.event !== event.event || terminal) throw new Error('Invalid draft stream');
            if (event.event === 'proposal.completed' || event.event === 'proposal.failed')
              terminal = true;
            receive(event);
          }
          if (!terminal) throw new Error('The draft stream ended early');
        },
      },
    },
    mail: {
      config: (signal?: AbortSignal) => request<MailConfig>('mail/config', undefined, signal),
      saveSettings: (value: MailSettings) => request<MailSettings>('mail/settings', value),
      addAccount: (value: MailAccountInput) => request<MailAccount>('mail/accounts', value),
      removeAccount: (id: string) => request(`mail/accounts/${encodeURIComponent(id)}/remove`, {}),
      sync: () => request<{ accounts: MailAccount[] }>('mail/sync', {}),
      list(filter: MailFilter, signal?: AbortSignal) {
        const query = new URLSearchParams({ folder: filter.folder });
        if (filter.accountId) query.set('accountId', filter.accountId);
        if (filter.q) query.set('q', filter.q);
        if (filter.starred) query.set('starred', '1');
        if (filter.before) query.set('before', filter.before);
        return request<{ messages: MailMessageSummary[]; nextCursor: string | null }>(
          `mail/messages?${query}`,
          undefined,
          signal,
        );
      },
      thread: (threadId: string, signal?: AbortSignal) =>
        request<{ messages: MailMessage[] }>(
          `mail/threads/${encodeURIComponent(threadId)}`,
          undefined,
          signal,
        ),
      flags: (id: string, flags: { seen?: boolean; flagged?: boolean }) =>
        request<MailMessage>(`mail/messages/${encodeURIComponent(id)}/flags`, flags),
      move: (id: string, to: 'archive' | 'trash' | 'inbox') =>
        request(`mail/messages/${encodeURIComponent(id)}/move`, { to }),
      loadOlder: (accountId: string, folder: MailFolderRole) =>
        request(`mail/accounts/${encodeURIComponent(accountId)}/older`, { folder }),
      searchServer: (q: string) => request('mail/search', { q }),
      draftReply: (id: string, instruction: string) =>
        request<{ text: string }>(`mail/messages/${encodeURIComponent(id)}/draft-reply`, {
          instruction,
        }),
      send: (value: MailCompose) => request<{ sent: true }>('mail/send', value),
      saveDraft: (value: MailCompose) => request<{ draftId: string | null }>('mail/drafts', value),
      attachmentUrl: (id: string, index: number) =>
        `/api/v1/mail/messages/${encodeURIComponent(id)}/attachments/${index}`,
      async upload(file: File): Promise<MailUpload> {
        const response = await fetch(
          `/api/v1/mail/uploads?${new URLSearchParams({ filename: file.name })}`,
          {
            method: 'POST',
            headers: { 'Content-Type': file.type || 'application/octet-stream' },
            body: file,
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
          },
        );
        const data: unknown = await response.json().catch(() => null);
        if (!response.ok)
          throw new ApiError(
            response.status,
            data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
              ? data.error
              : `Upload failed (${response.status})`,
          );
        return data as MailUpload;
      },
    },
    appearance: (signal?: AbortSignal) =>
      request<Appearance>('settings/appearance', undefined, signal),
    saveAppearance: (value: Appearance) => request<Appearance>('settings/appearance', value),
    openDirectory: (projectId: string) =>
      request<{ status: 'opened' }>(`projects/${encodeURIComponent(projectId)}/open-directory`, {}),
    agentSnapshot: (sessionId: string, signal?: AbortSignal) =>
      request<{ session: AgentSession; items: AgentItem[] }>(
        `sessions/${encodeURIComponent(sessionId)}/agent`,
        undefined,
        signal,
      ),
    agentRuntimes: (signal?: AbortSignal) =>
      request<{ runtimes: AgentRuntimeStatus[] }>('agent/runtimes', undefined, signal),
    /** The runtime's own model list; `refresh` asks it again instead of using the engine's cache. */
    runtimeModels: (runtime: AgentRuntime, refresh = false, signal?: AbortSignal) =>
      request<RuntimeModels>(
        `agent/runtimes/${encodeURIComponent(runtime)}/models${refresh ? '?refresh=1' : ''}`,
        undefined,
        signal,
      ),
    /** The skills a session can run: its own folder's, as the engine derives it. */
    sessionSkills: (sessionId: string, signal?: AbortSignal) =>
      request<{ skills: SkillMetadata[] }>(
        `skills?sessionId=${encodeURIComponent(sessionId)}`,
        undefined,
        signal,
      ).then((result) => result.skills),
    /** Installed skills for the workspace, plus the project's when a project is given. */
    skills: (projectId?: string, signal?: AbortSignal) =>
      request<{ skills: SkillMetadata[] }>(
        `skills${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
        undefined,
        signal,
      ).then((result) => result.skills),
    /** One scanned skill with its SKILL.md text; the ID must come from the list. */
    skill: (id: string, projectId?: string, signal?: AbortSignal) =>
      request<{ skill: SkillDetail }>(
        `skills/${encodeURIComponent(id)}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
        undefined,
        signal,
      ).then((result) => result.skill),
    sendAgent: (
      sessionId: string,
      body: {
        text: string;
        runtime?: AgentRuntime;
        permission?: AgentPermission;
        /** Single and built-in coordinator sessions: the model and effort from this turn on. */
        model?: string;
        effort?: string;
        /** A picked skill; the engine checks it against a fresh scan before the turn. */
        skill?: SkillSelectionInput;
      },
    ) =>
      request<{ session: AgentSession; item: AgentItem; title: string | null }>(
        `sessions/${encodeURIComponent(sessionId)}/agent/messages`,
        body,
      ),
    stopAgent: (sessionId: string, options: { workers?: boolean } = {}) =>
      request<{ session: AgentSession }>(
        `sessions/${encodeURIComponent(sessionId)}/agent/stop`,
        options,
      ),
    /** One library agent with its prompt and the file hash a save must carry. */
    agent: (id: string, signal?: AbortSignal) =>
      request<AgentConfig>(`agents/${encodeURIComponent(id)}`, undefined, signal),
    createAgent: (body: AgentFields) => request<AgentConfig>('agents', body),
    updateAgent: (id: string, body: Partial<AgentFields> & { sha256: string }) =>
      request<AgentConfig>(`agents/${encodeURIComponent(id)}`, body),
    /** The standing guidance every coordinator starts with (coordinator.md). */
    coordinatorGuidance: (signal?: AbortSignal) =>
      request<CoordinatorGuidanceState>('coordinator-guidance', undefined, signal),
    saveCoordinatorGuidance: (body: string) =>
      request<CoordinatorGuidanceState>('coordinator-guidance', { body }),
    deleteAgent: (id: string) =>
      request<{ deleted: true }>(`agents/${encodeURIComponent(id)}/delete`, {}),
    saveAgentSettings: (
      projectId: string,
      body: Omit<ProjectAgentSettings, 'projectId' | 'updatedAt'>,
    ) =>
      request<ProjectAgentSettings>(
        `projects/${encodeURIComponent(projectId)}/agent-settings`,
        body,
      ),
    createTeam: (body: AgentTeamFields) => request<AgentTeam>('agent-teams', body),
    updateTeam: (id: string, body: AgentTeamFields) =>
      request<AgentTeam>(`agent-teams/${encodeURIComponent(id)}`, body),
    deleteTeam: (id: string) =>
      request<{ deleted: true }>(`agent-teams/${encodeURIComponent(id)}/delete`, {}),
    startCoordinated: (
      projectId: string,
      body: {
        text: string;
        runtime?: AgentRuntime;
        model?: string;
        effort?: string;
        workerConfigIds?: string[];
        permission?: AgentPermission;
        maxActiveWorkers?: number;
        maxTasks?: number;
        maxTurnsPerTask?: number;
      },
    ) =>
      request<{ session: Session; agent: AgentSession }>(
        `projects/${encodeURIComponent(projectId)}/coordinated-sessions`,
        body,
      ),
    tasks: (sessionId: string, signal?: AbortSignal) =>
      request<{ tasks: AgentTask[] }>(
        `sessions/${encodeURIComponent(sessionId)}/tasks`,
        undefined,
        signal,
      ),
    overlaps: (sessionId: string, signal?: AbortSignal) =>
      request<{ overlaps: TaskOverlap[] }>(
        `sessions/${encodeURIComponent(sessionId)}/overlaps`,
        undefined,
        signal,
      ),
    needs: (scope: { sessionId: string } | { projectId: string }, signal?: AbortSignal) =>
      request<{ items: NeedsYouItem[] }>(
        'sessionId' in scope
          ? `sessions/${encodeURIComponent(scope.sessionId)}/needs`
          : `projects/${encodeURIComponent(scope.projectId)}/needs`,
        undefined,
        signal,
      ),
    memories: (projectId: string, signal?: AbortSignal) =>
      request<{ memories: ProjectMemory[] }>(
        `projects/${encodeURIComponent(projectId)}/memories`,
        undefined,
        signal,
      ),
    /** Adds a note, or edits or approves one when `id` is given. */
    saveMemory: (projectId: string, id: string | null, body: string) =>
      request<ProjectMemory>(
        `projects/${encodeURIComponent(projectId)}/memories${id ? `/${encodeURIComponent(id)}` : ''}`,
        { body },
      ),
    /** Rejects a proposal but keeps it as a signal; deleting a note still goes by `deleteMemory`. */
    rejectMemory: (projectId: string, id: string) =>
      request<{ rejected: true }>(
        `projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(id)}/reject`,
        {},
      ),
    outcomes: (projectId: string, signal?: AbortSignal) =>
      request<ProjectOutcomes>(
        `projects/${encodeURIComponent(projectId)}/outcomes`,
        undefined,
        signal,
      ),
    evalCases: (projectId: string, signal?: AbortSignal) =>
      request<{ cases: EvalCase[] }>(
        `projects/${encodeURIComponent(projectId)}/eval-cases`,
        undefined,
        signal,
      ),
    /** Freezes an Outcomes task as a draft case; nothing runs. */
    captureEvalCase: (projectId: string, taskId: string) =>
      request<{ case: EvalCase }>(`projects/${encodeURIComponent(projectId)}/eval-cases`, {
        taskId,
      }),
    updateEvalCase: (projectId: string, id: string, body: EvalCaseEdit) =>
      request<{ case: EvalCase }>(
        `projects/${encodeURIComponent(projectId)}/eval-cases/${encodeURIComponent(id)}`,
        body,
      ),
    setEvalCaseStatus: (projectId: string, id: string, status: EvalCaseStatus) =>
      request<{ case: EvalCase }>(
        `projects/${encodeURIComponent(projectId)}/eval-cases/${encodeURIComponent(id)}/status`,
        { status },
      ),
    /** Runs the case's check on its base (and reference) in a clean copy; no model runs. */
    validateEvalCase: (projectId: string, id: string) =>
      request<{ case: EvalCase }>(
        `projects/${encodeURIComponent(projectId)}/eval-cases/${encodeURIComponent(id)}/validate`,
        {},
      ),
    evalRuns: (projectId: string, signal?: AbortSignal) =>
      request<{ runs: EvalRun[]; graduations: string[] }>(
        `projects/${encodeURIComponent(projectId)}/eval-runs`,
        undefined,
        signal,
      ),
    /** The cases and token estimate a run would use; nothing starts. */
    estimateEvalRun: (projectId: string, body: EvalRunInput) =>
      request<EvalPlan>(`projects/${encodeURIComponent(projectId)}/eval-runs/estimate`, body),
    startEvalRun: (projectId: string, body: EvalRunInput) =>
      request<{ run: EvalRun }>(`projects/${encodeURIComponent(projectId)}/eval-runs`, body),
    evalRun: (projectId: string, runId: string, signal?: AbortSignal) =>
      request<EvalRunView>(
        `projects/${encodeURIComponent(projectId)}/eval-runs/${encodeURIComponent(runId)}`,
        undefined,
        signal,
      ),
    evalTrial: (projectId: string, runId: string, trialId: string, signal?: AbortSignal) =>
      request<{ trial: EvalTrial }>(
        `projects/${encodeURIComponent(projectId)}/eval-runs/${encodeURIComponent(runId)}/trials/${encodeURIComponent(trialId)}`,
        undefined,
        signal,
      ),
    stopEvalRun: (projectId: string, runId: string) =>
      request<{ run: EvalRun }>(
        `projects/${encodeURIComponent(projectId)}/eval-runs/${encodeURIComponent(runId)}/stop`,
        {},
      ),
    resumeEvalRun: (projectId: string, runId: string) =>
      request<{ run: EvalRun }>(
        `projects/${encodeURIComponent(projectId)}/eval-runs/${encodeURIComponent(runId)}/resume`,
        {},
      ),
    deleteEvalRun: (projectId: string, runId: string) =>
      request<{ deleted: true }>(
        `projects/${encodeURIComponent(projectId)}/eval-runs/${encodeURIComponent(runId)}/delete`,
        {},
      ),
    /** The gate of an agent proposal; null before Evaluate has been started. */
    proposalGate: (projectId: string, proposalId: string, signal?: AbortSignal) =>
      request<{ gate: EvalGateState | null }>(
        `projects/${encodeURIComponent(projectId)}/review-proposals/${encodeURIComponent(proposalId)}/gate`,
        undefined,
        signal,
      ),
    estimateGate: (projectId: string, proposalId: string, body: Record<string, unknown> = {}) =>
      request<EvalGatePlan>(
        `projects/${encodeURIComponent(projectId)}/review-proposals/${encodeURIComponent(proposalId)}/evaluate/estimate`,
        body,
      ),
    startGate: (projectId: string, proposalId: string, body: Record<string, unknown> = {}) =>
      request<{ gate: EvalGateState }>(
        `projects/${encodeURIComponent(projectId)}/review-proposals/${encodeURIComponent(proposalId)}/evaluate`,
        body,
      ),
    reviewPasses: (projectId: string, signal?: AbortSignal) =>
      request<{ passes: ReviewPass[] }>(
        `projects/${encodeURIComponent(projectId)}/review-passes`,
        undefined,
        signal,
      ),
    startReview: (
      projectId: string,
      body: { runtime: AgentRuntime; model: string; effort: string },
    ) =>
      request<{ pass: ReviewPass }>(
        `projects/${encodeURIComponent(projectId)}/review-passes`,
        body,
      ),
    cancelReview: (projectId: string, passId: string) =>
      request<{ pass: ReviewPass }>(
        `projects/${encodeURIComponent(projectId)}/review-passes/${encodeURIComponent(passId)}/cancel`,
        {},
      ),
    /** Applies a proposal, with the replacement text edited when `newText` is given. */
    acceptProposal: (projectId: string, id: string, newText?: string) =>
      request<{ proposal: ReviewProposal }>(
        `projects/${encodeURIComponent(projectId)}/review-proposals/${encodeURIComponent(id)}/accept`,
        newText === undefined ? {} : { newText },
      ),
    rejectProposal: (projectId: string, id: string) =>
      request<{ rejected: true }>(
        `projects/${encodeURIComponent(projectId)}/review-proposals/${encodeURIComponent(id)}/reject`,
        {},
      ),
    deleteMemory: (projectId: string, id: string) =>
      request<{ deleted: true }>(
        `projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(id)}/delete`,
        {},
      ),
    diff: (sessionId: string, signal?: AbortSignal) =>
      request<AgentDiff>(`sessions/${encodeURIComponent(sessionId)}/diff`, undefined, signal),
    createWorktree: (sessionId: string) =>
      request<{ session: AgentSession }>(`sessions/${encodeURIComponent(sessionId)}/worktree`, {}),
    /** Permanently deletes a session; a coordinator takes its workers with it. */
    deleteSession: (sessionId: string, force = false) =>
      request<{ deleted: true; sessionIds: string[] }>(
        `sessions/${encodeURIComponent(sessionId)}/delete`,
        force ? { force } : {},
      ),
    discardWorktree: (sessionId: string, force = false) =>
      request<{ session: AgentSession }>(
        `sessions/${encodeURIComponent(sessionId)}/worktree/discard`,
        force ? { force } : {},
      ),
    decideAgent: (sessionId: string, itemId: string, decision: 'approve' | 'deny') =>
      request<{ item: AgentItem }>(
        `sessions/${encodeURIComponent(sessionId)}/agent/approvals/${encodeURIComponent(itemId)}`,
        { decision },
      ),
    /** Live transcript: a snapshot first, then updates; reconnects resend the snapshot. */
    agentEvents(
      sessionId: string,
      receive: (event: AgentEvent) => void,
      connected: (live: boolean) => void,
    ): () => void {
      const source = new EventSource(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/agent/events`,
      );
      source.addEventListener('agent', (event) => {
        try {
          receive(JSON.parse((event as MessageEvent<string>).data) as AgentEvent);
        } catch {
          /* A malformed frame is skipped; the next snapshot repairs state. */
        }
      });
      source.onopen = () => connected(true);
      source.onerror = () => connected(false);
      return () => source.close();
    },
    execute(command: Command): Promise<Project | Session | Run | Approval> {
      switch (command.kind) {
        case 'project':
          return request<Project>('projects', {
            name: command.name,
            path: command.path,
            instructions: command.instructions,
          });
        case 'projectSettings':
          return request<Project>(`projects/${encodeURIComponent(command.projectId)}/settings`, {
            path: command.path,
            instructions: command.instructions,
          });
        case 'session':
          return request<Session>('sessions', {
            projectId: command.projectId,
            title: command.title,
          });
        case 'run':
          return request<Run>('runs', { sessionId: command.sessionId, runtime: command.runtime });
        case 'managedRun':
          return request<Run>('managed-runs', {
            sessionId: command.sessionId,
            prompt: command.prompt,
            ...(command.runtime === undefined ? {} : { runtime: command.runtime }),
            ...(command.mode === undefined ? {} : { mode: command.mode }),
          });
        case 'cancelRun':
          return request<Run>(`runs/${encodeURIComponent(command.runId)}/cancel`, {});
        case 'decision': {
          const { id, runId, incarnationId, fingerprint } = command.approval;
          return request<Approval>(`approvals/${encodeURIComponent(id)}/decision`, {
            runId,
            incarnationId,
            fingerprint,
            decision: command.decision,
          });
        }
      }
    },
  };
}

export function approvalBlockReason(approval: Approval, runs: Run[], now: number): string | null {
  if (approval.consumedAt !== null) return 'Request consumed';
  if (approval.status !== 'pending') return `Request ${approval.status}`;
  const expiry = Date.parse(approval.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= now) return 'Request expired';
  const run = runs.find((item) => item.id === approval.runId);
  if (!run || run.incarnationId !== approval.incarnationId) return 'Stale runner incarnation';
  if (run.status !== 'running') return 'Run is not active';
  return null;
}
