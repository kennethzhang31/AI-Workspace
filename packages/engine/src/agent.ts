import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from '@ai-workspace/db';
import {
  createClaudeLiveAgent,
  createCodexLiveAgent,
  type LiveAgent,
  type LiveApproval,
  type LiveDecision,
  type LiveItemUpdate,
  type LiveModelList,
  type LiveRestrictions,
  type LiveRuntimeStatus,
  type LiveTool,
  type LiveToolResult,
  listClaudeModels,
  listCodexModels,
  probeLiveRuntimes,
} from '@ai-workspace/runtimes';
import {
  type AgentEvent,
  type AgentItem,
  type AgentPermission,
  type AgentRuntime,
  type AgentSession,
  type AgentStatus,
  agentDecisionInput,
  agentEffortSchema,
  agentSendInput,
  liveToolCallInput,
  type RuntimeModels,
  WorkspaceError,
} from '@ai-workspace/shared';

/** Tools safe to run again, or to resume from saved state, after an engine restart. */
const RESUMABLE_TOOLS = new Set([
  'task_agents',
  'task_wait',
  'task_status',
  'task_result',
  'task_ask',
]);

/** A runtime's model list is asked for again after this long, or on an explicit refresh. */
const MODEL_LIST_MS = 10 * 60_000;
/** Shown when a runtime cannot be asked; the form still accepts any model ID. */
const FALLBACK_MODELS: Record<AgentRuntime, LiveModelList> = {
  claude: {
    defaultModel: null,
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1'].map(
      (id) => ({
        id,
        label: id,
        description: '',
        resolves: null,
        efforts: [],
        defaultEffort: null,
      }),
    ),
  },
  codex: { defaultModel: null, models: [] },
};
const listRuntimeModels = (runtime: AgentRuntime, cwd: string) =>
  runtime === 'codex' ? listCodexModels({ cwd }) : listClaudeModels({ cwd });
const storableEffort = (effort: string) => agentEffortSchema.safeParse(effort).success;

/** How the orchestrator joins a session's turns; ordinary sessions use none of it. */
export interface AgentHooks {
  tools: (sessionId: string) => LiveTool[] | undefined;
  /** Role guidance, placed last so the coordination rules follow anything the agent prompt says. */
  instructions: (sessionId: string) => string | undefined;
  /** The project team's note for this session's agent and role. */
  note: (sessionId: string) => string | undefined;
  /** Longest a blocking workspace tool call waits, so a runner builds the same tool inputs. */
  maxWaitSec: number;
  statusChanged: (sessionId: string, status: AgentStatus) => void;
  turnEnded: (
    sessionId: string,
    outcome: 'completed' | 'interrupted' | 'failed',
    error: string | null,
  ) => void;
}
export type TurnOrigin = 'human' | 'coordinator' | 'engine';

export interface AgentHostOptions {
  store: Store;
  /** Directory for sessions whose project has no attached directory. */
  scratchRoot: string;
  createAgent?: (runtime: AgentRuntime) => LiveAgent;
  probe?: () => Promise<LiveRuntimeStatus[]>;
  /** Asks a runtime which models it offers; never starts a turn. */
  listModels?: (runtime: AgentRuntime, cwd: string) => Promise<LiveModelList>;
  /** Idle runtimes are released; the native thread resumes on the next message. */
  idleMs?: number;
  flushMs?: number;
  /**
   * Where new turns run while a session is idle: in this engine, or in a supervisor-started
   * runner unit that survives engine restarts. A session keeps a live runner until it exits.
   */
  liveHost?: 'engine' | 'runner';
}
interface Live {
  runtime: AgentRuntime;
  agent: LiveAgent;
  controller: AbortController | null;
  idle?: ReturnType<typeof setTimeout>;
  approvals: Map<string, (decision: LiveDecision) => void>;
}

export function createAgentHost(options: AgentHostOptions) {
  const { store } = options;
  const create =
    options.createAgent ??
    ((runtime: AgentRuntime) =>
      runtime === 'codex' ? createCodexLiveAgent() : createClaudeLiveAgent());
  const live = new Map<string, Live>();
  let hooks: AgentHooks | undefined;
  const hook = (fn: (hooks: AgentHooks) => void) => {
    if (!hooks) return;
    try {
      fn(hooks);
    } catch {
      /* Orchestration failures never break the session's own turn. */
    }
  };
  const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
  let probed: { at: number; value: Promise<LiveRuntimeStatus[]> } | undefined;

  const emit = (sessionId: string, event: AgentEvent) => {
    for (const listener of listeners.get(sessionId) ?? []) {
      try {
        listener(event);
      } catch {
        /* A failing subscriber is dropped by its own stream. */
      }
    }
  };
  const snapshot = (sessionId: string): Extract<AgentEvent, { type: 'snapshot' }> => ({
    type: 'snapshot',
    session: store.agent.session(sessionId),
    items: store.agent.items(sessionId),
  });
  const runtimes = () => {
    if (!probed || Date.now() - probed.at > 60_000)
      probed = { at: Date.now(), value: (options.probe ?? probeLiveRuntimes)() };
    return probed.value;
  };
  const modelLists = new Map<AgentRuntime, { at: number; value: Promise<RuntimeModels> }>();
  /** `expire` runs on failure, so the next request asks the runtime again. */
  const loadModels = async (runtime: AgentRuntime, expire: () => void): Promise<RuntimeModels> => {
    const fetchedAt = new Date().toISOString();
    try {
      await mkdir(options.scratchRoot, { recursive: true });
      const list = await (options.listModels ?? listRuntimeModels)(runtime, options.scratchRoot);
      return {
        runtime,
        source: 'runtime',
        defaultModel: list.defaultModel,
        models: list.models.map((model) => ({
          ...model,
          efforts: model.efforts.filter(storableEffort),
          defaultEffort:
            model.defaultEffort && storableEffort(model.defaultEffort) ? model.defaultEffort : null,
        })),
        error: null,
        fetchedAt,
      };
    } catch (cause) {
      expire();
      const reason = cause instanceof Error ? cause.message : 'Unknown error';
      return {
        runtime,
        source: 'fallback',
        ...FALLBACK_MODELS[runtime],
        error: reason.slice(0, 300),
        fetchedAt,
      };
    }
  };
  /** The runtime's own model list, cached; the built-in list when it cannot be asked. */
  const models = (runtime: AgentRuntime, refresh = false): Promise<RuntimeModels> => {
    const cached = modelLists.get(runtime);
    if (cached && !refresh && Date.now() - cached.at < MODEL_LIST_MS) return cached.value;
    const value = loadModels(runtime, () => {
      if (modelLists.get(runtime)?.value === value) modelLists.delete(runtime);
    });
    modelLists.set(runtime, { at: Date.now(), value });
    return value;
  };

  /** What a turn runs with, the same in this engine and in a runner unit. */
  async function turnSettings(sessionId: string, runtime: AgentRuntime) {
    const context = store.agent.context(sessionId);
    const session = store.agent.session(sessionId);
    // The agent as it was snapshotted; sessions from before snapshots read the index.
    const saved = session.configId ? store.orchestration.config(session.configId) : null;
    const config =
      session.agent && session.agent.configId === session.configId
        ? session.agent
        : saved?.runtime === runtime
          ? saved
          : null;
    const restrictions: LiveRestrictions | null =
      session.role === 'single' ? null : { readOnly: session.role === 'coordinator' };
    const worktree = session.worktree?.status === 'active' ? session.worktree.path : null;
    const cwd = worktree ?? context.directory ?? join(options.scratchRoot, sessionId);
    if (!worktree && !context.directory) await mkdir(cwd, { recursive: true, mode: 0o700 });
    return {
      session,
      cwd,
      model: config?.model || null,
      effort: config?.effort || null,
      restrictions,
      instructions:
        store.agent.instructions(sessionId) ??
        [context.instructions, hooks?.instructions(sessionId)]
          .filter((part) => part?.trim())
          .join('\n\n'),
    };
  }

  async function runTurn(sessionId: string, entry: Live, turnId: string, text: string) {
    const controller = new AbortController();
    entry.controller = controller;
    const setStatus = (status: AgentStatus) => {
      emit(sessionId, {
        type: 'session',
        session: store.agent.updateSession(sessionId, { status }),
      });
      hook((h) => h.statusChanged(sessionId, status));
    };
    const items = new Map<string, AgentItem>();
    const dirty = new Set<string>();
    const flush = () => {
      for (const key of dirty) {
        const item = items.get(key);
        if (item) items.set(key, store.agent.updateItem(item.id, item));
      }
      dirty.clear();
    };
    const flushTimer = setInterval(() => {
      try {
        flush();
      } catch {
        /* Retried on the next tick and at turn end. */
      }
    }, options.flushMs ?? 1000);
    const upsert = (update: LiveItemUpdate) => {
      const existing = items.get(update.key);
      // Redacted or empty reasoning carries nothing worth showing.
      if (
        update.kind === 'reasoning' &&
        update.status === 'complete' &&
        !update.text.trim() &&
        !existing?.text.trim()
      ) {
        if (existing) {
          store.agent.removeItem(existing.id);
          items.delete(update.key);
          emit(sessionId, snapshot(sessionId));
        }
        return;
      }
      let item: AgentItem;
      if (existing) {
        dirty.delete(update.key);
        item = store.agent.updateItem(existing.id, {
          status: update.status,
          // Streamed text stays authoritative when the completion omits it.
          text: update.text || existing.text,
          detail:
            update.detail === undefined || update.detail === null ? existing.detail : update.detail,
          data: { ...existing.data, ...update.data },
        });
      } else {
        item = store.agent.addItem(sessionId, turnId, {
          kind: update.kind,
          status: update.status,
          text: update.text,
          detail: update.detail ?? null,
          data: update.data ?? {},
          nativeKey: update.key,
        });
      }
      items.set(update.key, item);
      emit(sessionId, { type: 'item', item });
    };
    let outcome: 'completed' | 'interrupted' | 'failed' = 'failed';
    let error: string | null = null;
    let restrictions: LiveRestrictions | null = null;
    try {
      const settings = await turnSettings(sessionId, entry.runtime);
      restrictions = settings.restrictions;
      const result = await entry.agent.turn({
        cwd: settings.cwd,
        text,
        permission: settings.session.permission,
        model: settings.model,
        effort: settings.effort,
        tools: hooks?.tools(sessionId),
        restrictions,
        threadId: settings.session.threadId,
        instructions: settings.instructions,
        signal: controller.signal,
        handlers: {
          thread: (threadId, model) => {
            emit(sessionId, {
              type: 'session',
              session: store.agent.updateSession(sessionId, { threadId, model }),
            });
          },
          item: upsert,
          delta: (key, kind, chunk) => {
            if (!chunk) return;
            let item = items.get(key);
            if (!item) {
              upsert({ key, kind, status: 'running', text: '' });
              item = items.get(key);
              if (!item) return;
            }
            if (kind === 'command') item = { ...item, detail: (item.detail ?? '') + chunk };
            else item = { ...item, text: item.text + chunk };
            items.set(key, item);
            dirty.add(key);
            emit(sessionId, { type: 'delta', itemId: item.id, text: chunk });
          },
          approval: (request: LiveApproval, signal) =>
            new Promise<LiveDecision>((resolve) => {
              // Nobody approves for a coordinator; it delegates changes to workers instead.
              if (restrictions?.readOnly) {
                resolve('deny');
                return;
              }
              const item = store.agent.addItem(sessionId, turnId, {
                kind: 'approval',
                status: 'pending',
                text: request.title,
                detail: request.detail,
                data: { ...request.data, action: request.action },
                nativeKey: `approval:${request.key}`,
              });
              emit(sessionId, { type: 'item', item });
              setStatus('awaiting');
              const settle = (decision: LiveDecision, status: AgentItem['status']) => {
                if (!entry.approvals.delete(item.id)) return;
                signal.removeEventListener('abort', expire);
                emit(sessionId, {
                  type: 'item',
                  item: store.agent.updateItem(item.id, { status }),
                });
                if (entry.approvals.size === 0 && entry.controller === controller)
                  setStatus('running');
                resolve(decision);
              };
              const expire = () => settle('deny', 'expired');
              entry.approvals.set(item.id, (decision) =>
                settle(decision, decision === 'approve' ? 'approved' : 'denied'),
              );
              signal.addEventListener('abort', expire, { once: true });
              if (signal.aborted) expire();
            }),
        },
      });
      outcome = result.status;
      error = result.error;
    } catch (failure) {
      error = failure instanceof Error ? failure.message : 'The runtime failed';
    } finally {
      clearInterval(flushTimer);
      for (const resolve of entry.approvals.values()) resolve('deny');
      entry.approvals.clear();
      entry.controller = null;
      try {
        flush();
      } catch {
        /* finishTurn below closes anything left open. */
      }
      if (error && outcome === 'failed')
        store.agent.addItem(sessionId, turnId, { kind: 'notice', status: 'failed', text: error });
      store.agent.finishTurn(sessionId, outcome, error);
      emit(sessionId, snapshot(sessionId));
      hook((h) => h.turnEnded(sessionId, outcome, error));
      clearTimeout(entry.idle);
      entry.idle = setTimeout(
        () => {
          if (live.get(sessionId) !== entry || entry.controller) return;
          live.delete(sessionId);
          void entry.agent.close().catch(() => {});
        },
        options.idleMs ?? 15 * 60_000,
      );
      entry.idle.unref?.();
    }
  }

  /** Long-polling runners waiting for commands, by run. */
  const commandWaiters = new Map<string, Set<() => void>>();
  const notify = (runId: string) => {
    for (const wake of commandWaiters.get(runId) ?? []) wake();
  };
  /** Workspace tool calls from runners that are running in this engine, by run and call ID. */
  const toolCalls = new Map<string, Promise<LiveToolResult>>();
  // Changes committed from runner messages reach subscribers and orchestration hooks.
  const unsubscribe = store.onLive((effect) => {
    const { sessionId } = effect;
    if (effect.snapshot) emit(sessionId, snapshot(sessionId));
    else {
      emit(sessionId, { type: 'session', session: store.agent.session(sessionId) });
      for (const item of effect.items) emit(sessionId, { type: 'item', item });
      for (const delta of effect.deltas)
        emit(sessionId, { type: 'delta', itemId: delta.itemId, text: delta.text });
    }
    if (effect.status === 'awaiting' || effect.status === 'running') {
      const status = effect.status;
      hook((h) => h.statusChanged(sessionId, status));
    }
    const ended = effect.turnEnded;
    if (ended) hook((h) => h.turnEnded(sessionId, ended.outcome, ended.error));
  });

  /** Queues a turn for the session's runner unit, asking the supervisor for one if needed. */
  async function dispatch(sessionId: string, runtime: AgentRuntime, turnId: string, text: string) {
    const settings = await turnSettings(sessionId, runtime);
    let run = store.activeLiveRun(sessionId);
    if (run && (run.runtime !== runtime || run.cwd !== settings.cwd))
      throw new WorkspaceError(
        409,
        "This session's runner uses another runtime or folder; try again once it exits",
      );
    run ??= store.createLiveRun({ sessionId, runtime, cwd: settings.cwd });
    const { session } = settings;
    store.enqueueLiveCommand(run.runId, {
      type: 'turn',
      turnId,
      text,
      cwd: settings.cwd,
      permission: session.permission,
      model: settings.model,
      effort: settings.effort,
      instructions: settings.instructions,
      restrictions: settings.restrictions,
      threadId: session.threadId,
      tools:
        hooks && session.role !== 'single' && hooks.tools(sessionId)
          ? { role: session.role, maxWaitSec: hooks.maxWaitSec }
          : null,
    });
    notify(run.runId);
  }

  async function start(
    sessionId: string,
    input: {
      text: string;
      origin: TurnOrigin;
      runtime?: AgentRuntime;
      configId?: string | null;
      permission?: AgentPermission;
    },
  ): Promise<{ session: AgentSession; item: AgentItem; title: string | null }> {
    const current = store.agent.session(sessionId);
    const coordinated = current.role !== 'single';
    const configId = coordinated ? current.configId : (input.configId ?? current.configId);
    const runtime: AgentRuntime =
      (coordinated ? current.runtime : input.runtime) ??
      (configId ? store.orchestration.config(configId).runtime : null) ??
      current.runtime ??
      'codex';
    // A session takes its agent's snapshot the first time it runs that agent.
    const agent =
      configId && current.agent?.configId !== configId
        ? store.orchestration.usableConfig(configId)
        : null;
    // An idle session's next turn runs where the engine is configured to run turns, except that
    // a session whose runner unit is still alive keeps using it.
    const hosted = store.activeLiveRun(sessionId) ? 'runner' : (options.liveHost ?? 'engine');
    if (current.status === 'idle' && store.agent.host(sessionId) !== hosted)
      store.agent.setHost(sessionId, hosted);
    const status = (await runtimes().catch(() => [])).find((item) => item.runtime === runtime);
    if (status && !status.available)
      throw new WorkspaceError(
        503,
        `${runtime === 'codex' ? 'Codex' : 'Claude Code'} is unavailable: ${status.detail}`,
      );
    const started = store.agent.beginTurn(sessionId, {
      text: input.text,
      runtime,
      // A config for another runtime would not match the session's native thread.
      configId:
        configId && store.orchestration.config(configId).runtime === runtime ? configId : null,
      permission: coordinated ? current.permission : (input.permission ?? current.permission),
      origin: input.origin,
    });
    if (agent && agent.runtime === runtime) {
      const context = store.agent.context(sessionId);
      let note: string | undefined;
      let guide: string | undefined;
      hook((h) => {
        note = h.note(sessionId);
        guide = h.instructions(sessionId);
      });
      started.session = store.agent.snapshotAgent(
        sessionId,
        {
          configId: agent.id,
          name: agent.name,
          sha256: agent.sha256,
          runtime: agent.runtime,
          model: agent.model,
          effort: agent.effort,
        },
        // Agent prompt, project instructions, team note, then the role guide.
        [agent.prompt, context.instructions, note, guide]
          .filter((part) => part?.trim())
          .join('\n\n'),
      );
    }
    if (store.agent.host(sessionId) === 'runner') {
      try {
        await dispatch(sessionId, runtime, started.item.turnId, input.text);
      } catch (failure) {
        const reason = failure instanceof Error ? failure.message : 'The runner was unavailable';
        store.agent.addItem(sessionId, started.item.turnId, {
          kind: 'notice',
          status: 'failed',
          text: reason,
        });
        store.agent.finishTurn(sessionId, 'failed', reason);
        emit(sessionId, snapshot(sessionId));
        hook((h) => h.turnEnded(sessionId, 'failed', reason));
        return {
          session: store.agent.session(sessionId),
          item: started.item,
          title: started.title,
        };
      }
      emit(sessionId, { type: 'session', session: started.session });
      emit(sessionId, { type: 'item', item: started.item });
      return { session: started.session, item: started.item, title: started.title };
    }
    let entry = live.get(sessionId);
    if (entry && entry.runtime !== runtime) {
      void entry.agent.close().catch(() => {});
      entry = undefined;
    }
    if (!entry) {
      entry = { runtime, agent: create(runtime), controller: null, approvals: new Map() };
      live.set(sessionId, entry);
    }
    clearTimeout(entry.idle);
    emit(sessionId, { type: 'session', session: started.session });
    emit(sessionId, { type: 'item', item: started.item });
    void runTurn(sessionId, entry, started.item.turnId, input.text);
    return { session: started.session, item: started.item, title: started.title };
  }

  return {
    runtimes,
    models,
    snapshot,
    /** Whether a session has a turn running, in this engine or in its runner unit. */
    running(sessionId: string) {
      if (live.get(sessionId)?.controller) return true;
      return (
        store.agent.host(sessionId) === 'runner' && store.agent.session(sessionId).status !== 'idle'
      );
    },
    subscribe(sessionId: string, listener: (event: AgentEvent) => void) {
      store.agent.session(sessionId);
      const set = listeners.get(sessionId) ?? new Set();
      set.add(listener);
      listeners.set(sessionId, set);
      return () => {
        set.delete(listener);
        if (!set.size) listeners.delete(sessionId);
      };
    },
    setHooks(next: AgentHooks) {
      hooks = next;
    },
    /** A message from the person, through the HTTP API. */
    async send(sessionId: string, input: unknown) {
      const values = agentSendInput.parse(input);
      const current = store.agent.session(sessionId);
      // Coordinated sessions keep the config and permission they were started with.
      if (current.role !== 'single')
        return start(sessionId, { text: values.text, origin: 'human' });
      let configId = values.configId ?? null;
      let runtime = values.runtime;
      if (configId) runtime = store.orchestration.config(configId).runtime;
      else if (!runtime && !current.runtime) {
        // A fresh session uses the project's default worker config when one is set.
        const { projectId } = store.agent.context(sessionId);
        configId = store.orchestration.projectSettings(projectId).defaultWorkerConfigId;
        if (configId && store.orchestration.config(configId).status !== 'ok') configId = null;
        if (configId) runtime = store.orchestration.config(configId).runtime;
      }
      return start(sessionId, {
        text: values.text,
        runtime,
        configId,
        permission: values.permission,
        origin: 'human',
      });
    },
    /** A message written by the orchestrator: a delegated spec, a relayed instruction or a wake. */
    deliver(sessionId: string, text: string, origin: Exclude<TurnOrigin, 'human'>) {
      return start(sessionId, { text, origin });
    },
    stop(sessionId: string) {
      const session = store.agent.session(sessionId);
      if (store.agent.host(sessionId) === 'runner' && !live.get(sessionId)?.controller) {
        if (session.status === 'idle' || !session.activeTurnId)
          throw new WorkspaceError(409, 'Nothing is running');
        const run = store.activeLiveRun(sessionId);
        // A unit that never started has nothing to interrupt; the turn ends here.
        if (!run || run.status === 'created')
          store.abandonLiveRun(run?.runId ?? '', 'Stopped before the runner unit started.');
        else {
          store.enqueueLiveCommand(run.runId, { type: 'stop', turnId: session.activeTurnId });
          notify(run.runId);
        }
        return { session: store.agent.session(sessionId) };
      }
      const entry = live.get(sessionId);
      if (session.status === 'idle' || !entry?.controller)
        throw new WorkspaceError(409, 'Nothing is running');
      entry.controller.abort();
      return { session };
    },
    decide(sessionId: string, itemId: string, input: unknown) {
      const { decision } = agentDecisionInput.parse(input);
      const item = store.agent.item(itemId);
      if (item.sessionId !== sessionId || item.kind !== 'approval')
        throw new WorkspaceError(404, 'Approval not found');
      // A runner-hosted request is an exact, durable approval its runner consumes once.
      if (store.agent.approvalIdOf(itemId)) {
        if (item.status !== 'pending')
          throw new WorkspaceError(409, 'This request is no longer pending');
        store.decideLiveApproval(itemId, decision);
        return { item: store.agent.item(itemId) };
      }
      const pending = live.get(sessionId)?.approvals.get(itemId);
      if (item.status !== 'pending' || !pending)
        throw new WorkspaceError(409, 'This request is no longer pending');
      pending(decision);
      return { item: store.agent.item(itemId) };
    },
    /**
     * Commands for a runner, waiting up to `waitMs` for one. Runner sessions are unaffected by
     * the engine closing; this only answers polls.
     */
    async liveCommands(token: string, after: number, waitMs: number, signal: AbortSignal) {
      const deadline = Date.now() + waitMs;
      for (;;) {
        const commands = store.liveCommands(token, after);
        if (commands.length || Date.now() >= deadline || signal.aborted) return commands;
        const { runId } = store.liveScope(token);
        await new Promise<void>((resolve) => {
          const set = commandWaiters.get(runId) ?? new Set();
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            set.delete(done);
            if (!set.size) commandWaiters.delete(runId);
            resolve();
          };
          const timer = setTimeout(done, Math.max(0, deadline - Date.now()));
          set.add(done);
          commandWaiters.set(runId, set);
          signal.addEventListener('abort', done, { once: true });
        });
      }
    },
    /**
     * A workspace tool call from a runner. Retries with the same call ID join the running call
     * or get its stored result. A call cut off by an engine restart is resumed when that is
     * safe and otherwise reported as uncertain, never repeated.
     */
    async liveTool(token: string, input: unknown, signal: AbortSignal): Promise<LiveToolResult> {
      const scope = store.liveScope(token);
      const call = liveToolCallInput.parse(input);
      const key = `${scope.runId}:${call.callId}`;
      const running = toolCalls.get(key);
      if (running) return running;
      const hash = createHash('sha256').update(JSON.stringify(call.arguments)).digest('hex');
      const state = store.beginLiveToolCall(scope.runId, call.callId, call.name, hash);
      if (state.state === 'done') return state.result;
      const finish = (result: LiveToolResult) => {
        store.finishLiveToolCall(scope.runId, call.callId, result);
        return result;
      };
      const tool = hooks?.tools(scope.sessionId)?.find((item) => item.name === call.name);
      if (!tool) return finish({ text: `Unknown tool ${call.name}.`, isError: true });
      if (state.state === 'started' && !RESUMABLE_TOOLS.has(call.name))
        return finish({
          text: 'The engine restarted while handling this call, so it may or may not have taken effect. Check the current state instead of repeating it.',
          isError: true,
        });
      const parsed = tool.input.safeParse(call.arguments);
      if (!parsed.success) return finish({ text: 'Invalid tool arguments.', isError: true });
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      const promise = tool
        .call(parsed.data as Record<string, unknown>, controller.signal, {
          callId: call.callId,
          resume: state.state === 'started' ? state.resume : null,
          save: (value) => store.saveLiveToolResume(scope.runId, call.callId, value),
        })
        // An abandoned call stays open so a retry resumes it instead of acting again.
        .then((result) => (controller.signal.aborted ? result : finish(result)))
        .finally(() => {
          signal.removeEventListener('abort', abort);
          toolCalls.delete(key);
        });
      toolCalls.set(key, promise);
      return promise;
    },
    async close() {
      unsubscribe();
      for (const set of commandWaiters.values()) for (const wake of set) wake();
      const entries = [...live.values()];
      live.clear();
      for (const entry of entries) entry.controller?.abort();
      await Promise.allSettled(entries.map((entry) => entry.agent.close()));
    },
  };
}
export type AgentHost = ReturnType<typeof createAgentHost>;
