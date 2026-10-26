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
  Appearance,
  Approval,
  NeedsYouItem,
  Project,
  ProjectAgentSettings,
  Run,
  Runtime,
  RuntimeModels,
  Session,
  TaskOverlap,
  WorkspaceState,
} from '@ai-workspace/shared';
import {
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
  'name' | 'description' | 'runtime' | 'model' | 'effort' | 'prompt'
>;

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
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
      throw new ApiError(response.status, message);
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
        outputBytes = 0;
      for await (const frame of readSSE(response.body, 512 * 1024)) {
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
            if (outputBytes > 64 * 1024) throw new Error('Response limit');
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
    sendAgent: (
      sessionId: string,
      body: {
        text: string;
        runtime?: AgentRuntime;
        configId?: string;
        permission?: AgentPermission;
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
    startCoordinated: (
      projectId: string,
      body: {
        text: string;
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
    diff: (sessionId: string, signal?: AbortSignal) =>
      request<AgentDiff>(`sessions/${encodeURIComponent(sessionId)}/diff`, undefined, signal),
    createWorktree: (sessionId: string) =>
      request<{ session: AgentSession }>(`sessions/${encodeURIComponent(sessionId)}/worktree`, {}),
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
