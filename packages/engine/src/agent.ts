import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from '@ai-workspace/db';
import {
  createClaudeLiveAgent,
  createCodexLiveAgent,
  createOpenCodeLiveAgent,
  type LiveAgent,
  type LiveApproval,
  type LiveDecision,
  type LiveItemUpdate,
  type LiveModelList,
  type LiveRestrictions,
  type LiveRuntimeStatus,
  type LiveTokenUsage,
  type LiveTool,
  type LiveToolResult,
  listClaudeModels,
  listCodexModels,
  listOpenCodeModels,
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
  effectiveRole,
  liveToolCallInput,
  type RuntimeModels,
  runtimeName,
  type SkillSelectionInput,
  WorkspaceError,
} from '@ai-workspace/shared';
import { defaultSkillEnvironment, resolveSkillSelection, type SkillEnvironment } from './skills.js';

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
  opencode: { defaultModel: null, models: [] },
};
const listRuntimeModels = (runtime: AgentRuntime, cwd: string) => {
  switch (runtime) {
    case 'claude':
      return listClaudeModels({ cwd });
    case 'opencode':
      return listOpenCodeModels({ cwd });
    case 'codex':
      return listCodexModels({ cwd });
  }
};
export const createRuntimeAgent = (runtime: AgentRuntime): LiveAgent => {
  switch (runtime) {
    case 'claude':
      return createClaudeLiveAgent();
    case 'opencode':
      return createOpenCodeLiveAgent();
    case 'codex':
      return createCodexLiveAgent();
  }
};
const storableEffort = (effort: string) => agentEffortSchema.safeParse(effort).success;

/** The reason recorded when the person stops a runner turn before its unit started. */
export const STOPPED_BEFORE_START = 'Stopped before the runner unit started.';

/** How the orchestrator joins a session's turns; ordinary sessions use none of it. */
export interface AgentHooks {
  tools: (sessionId: string) => LiveTool[] | undefined;
  /** Role guidance, placed last so the coordination rules follow anything the agent prompt says. */
  instructions: (sessionId: string) => string | undefined;
  /** The repository's instructions as a section for a worker's prompt, when it should have one. */
  repository?: (sessionId: string) => Promise<string | undefined>;
  /** The team's coordinator instructions, or a worker's team note. */
  note: (sessionId: string) => string | undefined;
  /** Longest a blocking workspace tool call waits, so a runner builds the same tool inputs. */
  maxWaitSec: number;
  statusChanged: (sessionId: string, status: AgentStatus) => void;
  /**
   * For a coordinator whose native thread is gone (a runtime switch, or a thread that was
   * lost), the engine's record of the session, put before the next message so it can go on.
   */
  handover?: (sessionId: string) => string | undefined;
  /**
   * A session that runs in its own empty folder with no native tools and no project
   * instructions (the review agent). It always runs in this engine, never in a runner unit.
   */
  isolated?: (sessionId: string) => boolean;
  /**
   * A session nobody watches (an eval trial's worker or reviewer): it runs in this engine, never
   * in a runner unit, and every approval it asks for is denied, recorded and never shown.
   */
  unattended?: (sessionId: string) => boolean;
  /**
   * Whether the eval runner is waiting on an eval session's turn right now. An eval session takes
   * no other turn: the person's messages, the engine's wakes and later deliveries are refused.
   */
  evalTurn?: (sessionId: string) => boolean;
  /** A turn was accepted, before it runs; `origin` says who sent it. */
  turnStarted?: (sessionId: string, origin: TurnOrigin) => void;
  turnEnded: (
    sessionId: string,
    outcome: 'completed' | 'interrupted' | 'failed' | 'refused',
    error: string | null,
  ) => void;
}
export type TurnOrigin = 'human' | 'coordinator' | 'engine';

/** A picked skill for one turn: the runtime is told the name and the scanned SKILL.md path. */
interface SkillTurn {
  name: string;
  path: string;
}

export interface AgentHostOptions {
  store: Store;
  /** Directory for sessions whose project has no attached directory. */
  scratchRoot: string;
  createAgent?: (runtime: AgentRuntime) => LiveAgent;
  /** Where skills are scanned from; the real home directory when omitted. */
  skills?: SkillEnvironment;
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
  const skillEnvironment = options.skills ?? defaultSkillEnvironment();
  const create = options.createAgent ?? createRuntimeAgent;
  const live = new Map<string, Live>();
  /** Coordinators whose native thread was dropped; their next turn starts from the record. */
  const rebuilds = new Set<string>();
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
  /** Sessions a delete has claimed: no turn may start in them until the delete finishes. */
  const deleting = new Set<string>();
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

  /**
   * The folder project skills come from: the worktree copy when the session has one, else the
   * attached directory. Reads only, so a read never creates the scratch folder.
   */
  function skillRootOf(sessionId: string): string | null {
    const session = store.agent.session(sessionId);
    if (session.worktree?.status === 'active') return session.worktree.path;
    return store.agent.context(sessionId).directory ?? null;
  }
  /** Checks a picked skill against a fresh scan of the session's folder. Changes nothing. */
  function resolvePick(sessionId: string, runtime: AgentRuntime, selection: SkillSelectionInput) {
    return resolveSkillSelection({
      environment: skillEnvironment,
      projectDirectory: skillRootOf(sessionId),
      runtime,
      restricted: store.agent.session(sessionId).role !== 'single',
      selection,
    });
  }

  /** What a turn runs with, the same in this engine and in a runner unit. */
  async function turnSettings(sessionId: string, runtime: AgentRuntime) {
    const context = store.agent.context(sessionId);
    const session = store.agent.session(sessionId);
    // The agent as it was snapshotted; sessions from before snapshots read the index.
    const saved = session.configId ? store.orchestration.config(session.configId) : null;
    // The built-in coordinator has no agent file: its snapshot is all there is.
    const config =
      session.agent && (session.agent.configId || null) === session.configId
        ? session.agent
        : saved?.runtime === runtime
          ? saved
          : null;
    // Coordinators, explorers and reviewers are read-only; only implementers write.
    const isolated = !!hooks?.isolated?.(sessionId);
    const worktree = session.worktree?.status === 'active' ? session.worktree.path : null;
    // An eval trial's copy is deleted after the trial. Without it the turn would fall back to the
    // project's own directory, so it fails instead.
    if (!isolated && hooks?.unattended?.(sessionId) && !worktree)
      throw new WorkspaceError(409, 'This evaluation session has no working copy to run in');
    const restrictions: LiveRestrictions | null = isolated
      ? { readOnly: true, noNativeTools: true }
      : session.role === 'single'
        ? null
        : {
            readOnly:
              session.role === 'coordinator' ||
              effectiveRole(config ?? saved ?? {}) !== 'implementer',
          };
    // An isolated session never sees the project: it works in an empty folder of its own, which
    // deleting the session removes.
    const cwd = isolated
      ? join(options.scratchRoot, sessionId)
      : (worktree ?? context.directory ?? join(options.scratchRoot, sessionId));
    if (isolated || (!worktree && !context.directory))
      await mkdir(cwd, { recursive: true, mode: 0o700 });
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

  async function runTurn(
    sessionId: string,
    entry: Live,
    turnId: string,
    text: string,
    skill: SkillTurn | null,
  ) {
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
    let outcome: 'completed' | 'interrupted' | 'failed' | 'refused' = 'failed';
    let error: string | null = null;
    let usage: LiveTokenUsage | undefined;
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
        ...(skill ? { skill: { name: skill.name, path: skill.path } } : {}),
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
              // Nobody is there to approve an eval trial: the request is kept, denied, so it counts.
              if (hooks?.unattended?.(sessionId)) {
                emit(sessionId, {
                  type: 'item',
                  item: store.agent.addItem(sessionId, turnId, {
                    kind: 'approval',
                    status: 'denied',
                    text: request.title,
                    detail: request.detail,
                    data: { ...request.data, action: request.action },
                    nativeKey: `approval:${request.key}`,
                  }),
                });
                resolve('deny');
                return;
              }
              // Nobody approves for a read-only session; changes go to an implementer instead.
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
      usage = result.usage;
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
      if (error && (outcome === 'failed' || outcome === 'refused'))
        store.agent.addItem(sessionId, turnId, { kind: 'notice', status: 'failed', text: error });
      store.agent.finishTurn(sessionId, outcome, error, usage);
      restoreHandover(sessionId, outcome);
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
    if (ended) {
      restoreHandover(sessionId, ended.outcome);
      hook((h) => h.turnEnded(sessionId, ended.outcome, ended.error));
    }
  });

  /**
   * A refused turn never reached the runtime, so a coordinator still without a native thread keeps
   * the handover it was owed; the next turn rebuilds from the record, as before this one.
   */
  function restoreHandover(
    sessionId: string,
    outcome: 'completed' | 'interrupted' | 'failed' | 'refused',
  ) {
    if (outcome === 'refused' && !store.agent.session(sessionId).threadId) rebuilds.add(sessionId);
  }

  /** Queues a turn for the session's runner unit, asking the supervisor for one if needed. */
  async function dispatch(
    sessionId: string,
    runtime: AgentRuntime,
    turnId: string,
    text: string,
    skill: SkillTurn | null,
  ) {
    const settings = await turnSettings(sessionId, runtime);
    let run = store.activeLiveRun(sessionId);
    // A unit that has been told to exit takes no more turns; the person sends again once it stops.
    if (run && store.hasLiveShutdown(run.runId))
      throw new WorkspaceError(
        409,
        "This session's runner is shutting down. Send the message again once it has stopped.",
      );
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
      // Accepted window: the skill was checked when this turn was sent. If its folder changes
      // while the command waits in the runner's queue, the runner's gate refuses a missing or
      // changed skill, so nothing is sent under a different one. Not worth a revocation channel.
      // Omitted for ordinary turns. A runner that predates skills cannot parse a turn that carries
      // one, and its command poll then stalls for the whole batch (see shared/live.ts).
      ...(skill ? { skill: { name: skill.name, path: skill.path } } : {}),
    });
    notify(run.runId);
  }

  async function start(
    sessionId: string,
    input: {
      text: string;
      origin: TurnOrigin;
      runtime?: AgentRuntime;
      permission?: AgentPermission;
      skill?: SkillSelectionInput;
    },
  ): Promise<{ session: AgentSession; item: AgentItem; title: string | null }> {
    if (deleting.has(sessionId)) throw new WorkspaceError(409, 'This session is being deleted');
    if (store.evals.isEvalSession(sessionId) && !hooks?.evalTurn?.(sessionId))
      throw new WorkspaceError(
        409,
        'This is an evaluation session. It is read-only: its transcript can be read, but it cannot be messaged or started.',
      );
    const current = store.agent.session(sessionId);
    const coordinated = current.role !== 'single';
    const configId = current.configId;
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
    const hosted =
      hooks?.isolated?.(sessionId) || hooks?.unattended?.(sessionId)
        ? 'engine'
        : store.activeLiveRun(sessionId)
          ? 'runner'
          : (options.liveHost ?? 'engine');
    if (current.status === 'idle' && store.agent.host(sessionId) !== hosted)
      store.agent.setHost(sessionId, hosted);
    // The engine owns a coordinator's memory: without a native thread to resume, it is rebuilt
    // from the session record rather than starting blank.
    const rebuild = rebuilds.has(sessionId) && !current.threadId;
    const status = (await runtimes().catch(() => [])).find((item) => item.runtime === runtime);
    if (status && !status.available)
      throw new WorkspaceError(503, `${runtimeName(runtime)} is unavailable: ${status.detail}`);
    // The probe above awaits, and a delete may have claimed the session meanwhile.
    if (deleting.has(sessionId)) throw new WorkspaceError(409, 'This session is being deleted');
    // The final skill check: the last await before beginTurn, so no change can land between them.
    const picked = input.skill ? await resolvePick(sessionId, runtime, input.skill) : null;
    if (deleting.has(sessionId)) throw new WorkspaceError(409, 'This session is being deleted');
    const skill: SkillTurn | null = picked ? { name: picked.name, path: picked.path } : null;
    const started = store.agent.beginTurn(sessionId, {
      text: input.text,
      runtime,
      // A config for another runtime would not match the session's native thread.
      configId:
        configId && store.orchestration.config(configId).runtime === runtime ? configId : null,
      permission: coordinated ? current.permission : (input.permission ?? current.permission),
      origin: input.origin,
      ...(picked
        ? { skill: { id: picked.id, name: picked.name, contentHash: picked.contentHash } }
        : {}),
    });
    hook((h) => h.turnStarted?.(sessionId, input.origin));
    let text = input.text;
    if (rebuild) {
      let handover: string | undefined;
      hook((h) => {
        handover = h.handover?.(sessionId);
      });
      rebuilds.delete(sessionId);
      if (handover) {
        text = `${handover}\n\n${input.text}`;
        store.agent.addItem(sessionId, started.item.turnId, {
          kind: 'notice',
          status: 'complete',
          text: `Rebuilt the coordinator on ${runtimeName(runtime)} from the session record.`,
        });
      }
    }
    if (agent && agent.runtime === runtime) {
      const context = store.agent.context(sessionId);
      let note: string | undefined;
      let guide: string | undefined;
      hook((h) => {
        note = h.note(sessionId);
        guide = h.instructions(sessionId);
      });
      let repository: string | undefined;
      try {
        repository = await hooks?.repository?.(sessionId);
      } catch {
        /* Instructions are a convenience; a failure here never blocks the turn. */
      }
      started.session = store.agent.snapshotAgent(
        sessionId,
        {
          configId: agent.id,
          name: agent.name,
          sha256: agent.sha256,
          runtime: agent.runtime,
          model: agent.model,
          effort: agent.effort,
          role: agent.role,
        },
        // Agent prompt, project instructions, the repository's, team note, then the role guide.
        [agent.prompt, context.instructions, repository, note, guide]
          .filter((part) => part?.trim())
          .join('\n\n'),
      );
    }
    if (store.agent.host(sessionId) === 'runner') {
      try {
        await dispatch(sessionId, runtime, started.item.turnId, text, skill);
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
    void runTurn(sessionId, entry, started.item.turnId, text, skill);
    return { session: started.session, item: started.item, title: started.title };
  }

  return {
    /** Where sessions without a project directory work; deleting a session removes its folder here. */
    scratchRoot: options.scratchRoot,
    /** The folder a session's project skills come from; the list route reads it, never a path. */
    skillRoot: skillRootOf,
    runtimes,
    models,
    snapshot,
    /**
     * Claims sessions for a delete, synchronously: until the returned release runs, no turn
     * starts in them. A second claim of any of them is refused.
     */
    reserve(sessionIds: string[]): () => void {
      if (sessionIds.some((id) => deleting.has(id)))
        throw new WorkspaceError(409, 'This session is already being deleted');
      for (const id of sessionIds) deleting.add(id);
      return () => {
        for (const id of sessionIds) deleting.delete(id);
      };
    },
    reserved(sessionId: string): boolean {
      return deleting.has(sessionId);
    },
    /** Asks an idle runner unit to exit, and wakes its poll so it does not wait for the next one. */
    stopUnit(runId: string) {
      store.enqueueLiveCommand(runId, { type: 'shutdown' });
      notify(runId);
    },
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
      const first = store.agent.session(sessionId);
      // A picked skill is checked first, against the runtime this send will use, so a refusal
      // leaves the built-in coordinator's runtime, model and native thread as they were. The scan
      // awaits, so everything after it reads the session again.
      if (
        values.skill &&
        (first.role === 'single' ||
          (first.role === 'coordinator' && first.agent && !first.configId))
      ) {
        await resolvePick(sessionId, values.runtime ?? first.runtime ?? 'codex', values.skill);
        if (deleting.has(sessionId)) throw new WorkspaceError(409, 'This session is being deleted');
      }
      const current = store.agent.session(sessionId);
      // Coordinated sessions keep the config and permission they were started with. The
      // built-in coordinator may change model and effort; a runtime change would lose its thread.
      if (current.role === 'coordinator' && current.agent && !current.configId) {
        // A runtime switch drops the native thread; the next turn rebuilds from the record.
        if (values.runtime && values.runtime !== current.runtime) {
          if (current.status !== 'idle' || live.get(sessionId)?.controller)
            throw new WorkspaceError(
              409,
              'Wait for the coordinator to finish its turn before switching runtime',
            );
          store.agent.prepare(sessionId, { runtime: values.runtime });
          store.agent.updateSession(sessionId, { threadId: null, model: null });
          if (store.agent.items(sessionId).some((item) => item.kind === 'user'))
            rebuilds.add(sessionId);
          store.agent.snapshotAgent(
            sessionId,
            {
              ...current.agent,
              runtime: values.runtime,
              // Models belong to a runtime; keep one only when the person picked it now.
              model: values.model ?? '',
              effort: values.effort ?? current.agent.effort,
            },
            store.agent.instructions(sessionId) ?? '',
          );
        }
        // Only between turns, so a refused send never changes the model.
        else if (
          current.status === 'idle' &&
          (values.model !== undefined || values.effort !== undefined)
        )
          store.agent.snapshotAgent(
            sessionId,
            {
              ...current.agent,
              model: values.model ?? current.agent.model,
              effort: values.effort ?? current.agent.effort,
            },
            store.agent.instructions(sessionId) ?? '',
          );
      }
      if (current.role !== 'single')
        return start(sessionId, { text: values.text, origin: 'human', skill: values.skill });
      // Only between turns, so a refused send never changes the model. Instructions stay as they
      // were: null keeps reading the project's. Unnamed, the choice stays out of "by agent" views.
      const nextModel = values.model ?? current.agent?.model ?? '';
      const nextEffort = values.effort ?? current.agent?.effort ?? '';
      if (
        current.status === 'idle' &&
        (nextModel !== (current.agent?.model ?? '') || nextEffort !== (current.agent?.effort ?? ''))
      ) {
        // The first message comes before the session has an agent row.
        store.agent.prepare(sessionId, {});
        store.agent.snapshotAgent(
          sessionId,
          {
            configId: current.configId ?? '',
            name: '',
            sha256: null,
            role: null,
            ...current.agent,
            runtime: values.runtime ?? current.runtime ?? 'codex',
            model: nextModel,
            effort: nextEffort,
          },
          store.agent.instructions(sessionId),
        );
      }
      // A single-agent session is the runtime itself: the agent library is only for workers.
      return start(sessionId, {
        text: values.text,
        runtime: values.runtime,
        permission: values.permission,
        origin: 'human',
        skill: values.skill,
      });
    },
    /** Where a new turn for this session would run; the runner limits message sizes, the engine does not. */
    hosted(sessionId = ''): 'engine' | 'runner' {
      return sessionId && store.activeLiveRun(sessionId)
        ? 'runner'
        : (options.liveHost ?? 'engine');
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
          store.abandonLiveRun(run?.runId ?? '', STOPPED_BEFORE_START);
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
    /**
     * Drops in-memory state for deleted sessions: an idle runtime is closed and its timer cleared,
     * and a pending rebuild or subscriber list is forgotten. A running turn is never deleted.
     */
    forget(sessionIds: string[]) {
      for (const sessionId of sessionIds) {
        const entry = live.get(sessionId);
        if (entry && !entry.controller) {
          clearTimeout(entry.idle);
          live.delete(sessionId);
          void entry.agent.close().catch(() => {});
        }
        rebuilds.delete(sessionId);
        listeners.delete(sessionId);
      }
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
