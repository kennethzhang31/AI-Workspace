import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createClaudeLiveAgent,
  createCodexLiveAgent,
  createOpenCodeLiveAgent,
  type LiveAgent,
  type LiveApproval,
  type LiveDecision,
  type LiveItemUpdate,
  type LiveTokenUsage,
  type LiveTool,
} from '@ai-workspace/runtimes';
import {
  agentRuntimeSchema,
  chunkText,
  LIVE_CHUNK_BYTES,
  LIVE_LIMITS,
  type LiveEvent,
  type LiveTurnCommand,
  liveApprovalOperation,
  orchestrationToolSpecs,
  type RunnerRecord,
  type RunnerScope,
} from '@ai-workspace/shared';
import { z } from 'zod';
import { LiveRunnerClient } from './client.js';
import { RunnerOutbox } from './outbox.js';
import { repositoryFingerprint } from './repository.js';

const createRuntimeAgent = (runtime: LiveTask['runtime']): LiveAgent => {
  switch (runtime) {
    case 'claude':
      return createClaudeLiveAgent();
    case 'opencode':
      return createOpenCodeLiveAgent();
    case 'codex':
      return createCodexLiveAgent();
  }
};

export const liveTaskInput = z
  .object({
    kind: z.literal('live'),
    runId: z.string().uuid(),
    incarnationId: z.string().uuid(),
    runtime: agentRuntimeSchema,
    cwd: z.string().min(1).max(4096),
    engineUrl: z.string().max(200),
  })
  .strict();
export type LiveTask = z.infer<typeof liveTaskInput>;

export interface LiveHostOptions {
  directory: string;
  task: LiveTask;
  credential: { token: string; expiresAt: string };
  signal?: AbortSignal;
  /** Injected by deterministic tests; the unit uses the installed runtimes. */
  createAgent?: (runtime: LiveTask['runtime']) => LiveAgent;
  fetch?: typeof globalThis.fetch;
  /** The unit exits after this long without a turn; the next message starts a new one. */
  idleMs?: number;
  retryMs?: number;
}

const EVENT_TEXT = 6 * 1024;
const fit = (text: string, bytes = EVENT_TEXT) => {
  const [first = '', ...rest] = chunkText(text, bytes);
  return rest.length ? `${first}\n… truncated` : first;
};
const fitData = (data: LiveItemUpdate['data']) =>
  Object.fromEntries(
    Object.entries(data ?? {})
      .slice(0, 32)
      .map(([key, value]) => [
        key.slice(0, 64),
        typeof value === 'string' ? value.slice(0, 1000) : value,
      ]),
  );

/**
 * A live session agent in its own runner unit. Turns arrive as long-polled commands and run on
 * the installed runtime; everything the turn produces goes through the durable outbox, so the
 * engine can restart without stopping the turn. Approvals are exact and spent at most once.
 */
export async function runLiveHost(options: LiveHostOptions): Promise<void> {
  const { task } = options;
  const scope: RunnerScope = { runId: task.runId, incarnationId: task.incarnationId };
  const retryMs = options.retryMs ?? 500;
  let credential = options.credential;
  const makeClient = () =>
    new LiveRunnerClient({
      engineUrl: task.engineUrl,
      token: credential.token,
      scope,
      timeoutMs: 15 * 60_000,
      fetch: options.fetch,
    });
  let client = makeClient();
  const outbox = new RunnerOutbox({
    filename: `${options.directory}/outbox.sqlite`,
    scope,
    maxMessages: 4096,
    maxBytes: 16 * 1024 * 1024,
    maxPages: 16_384,
  });
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  options.signal?.addEventListener('abort', stop, { once: true });
  if (options.signal?.aborted) stop();

  // Outbox writes and deliveries never overlap: delivery holds a transaction across HTTP.
  let serial: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const result = serial.then(fn);
    serial = result.catch(() => {});
    return result;
  };
  let lost = 0;
  const record = (value: RunnerRecord) =>
    exclusive(() => {
      outbox.enqueue(value);
    });
  const event = (data: LiveEvent) =>
    record({ type: 'event', event: { kind: 'live', data } }).catch(() => {
      lost++;
    });
  let draining: Promise<void> | null = null;
  const drain = (): Promise<void> => {
    draining ??= (async () => {
      try {
        while (outbox.pendingCount > 0 && !stopped.signal.aborted) {
          try {
            await exclusive(() => outbox.deliver(client, { deadlineMs: 5000 }));
          } catch {
            /* Offline: the same durable records go out once the engine is back. */
          }
          if (outbox.pendingCount > 0) await delay(retryMs);
        }
      } finally {
        draining = null;
      }
    })();
    return draining;
  };

  // Runtime callbacks are recorded in the order they happened.
  let chain: Promise<unknown> = Promise.resolve();
  const chained = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = chain.then(fn);
    chain = result.catch(() => {});
    return result;
  };
  // Streamed text is buffered briefly and sent in chunks that fit an event.
  const buffers = new Map<
    string,
    { turnId: string; kind: 'assistant' | 'reasoning' | 'command'; text: string }
  >();
  const streamed = new Map<string, string>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const flushDeltas = async () => {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    const pending = [...buffers.entries()];
    buffers.clear();
    for (const [key, buffer] of pending)
      for (const text of chunkText(buffer.text, LIVE_CHUNK_BYTES))
        await event({ type: 'delta', turnId: buffer.turnId, key, kind: buffer.kind, text });
    if (pending.length) void drain();
  };
  const agents = new Map<LiveTask['runtime'], LiveAgent>();
  const agentFor = (runtime: LiveTask['runtime']) => {
    let agent = agents.get(runtime);
    if (!agent) {
      agent = options.createAgent?.(runtime) ?? createRuntimeAgent(runtime);
      agents.set(runtime, agent);
    }
    return agent;
  };

  /** A workspace tool runs in the engine; retries keep the call ID so it acts once. */
  const callTool = async (name: string, args: Record<string, unknown>, signal: AbortSignal) => {
    const callId = randomUUID();
    const deadline = Date.now() + 20 * 60_000;
    while (!signal.aborted && Date.now() < deadline) {
      try {
        return await client.liveTool(callId, name, args, signal);
      } catch {
        if (signal.aborted) break;
        await delay(retryMs);
      }
    }
    return { text: 'The workspace tool is unavailable; the turn was stopped.', isError: true };
  };

  const approve = async (
    turnId: string,
    request: LiveApproval,
    signal: AbortSignal,
  ): Promise<LiveDecision> => {
    const operation = liveApprovalOperation.parse({
      kind: 'liveApproval',
      turnId,
      key: request.key.slice(0, 300),
      action: request.action,
      title: fit(request.title, 900),
      detail: request.detail === null ? null : fit(request.detail),
      data: fitData(request.data),
    });
    const requestId = randomUUID();
    const fingerprint = repositoryFingerprint(operation);
    const expiresAt = new Date(Date.now() + LIVE_LIMITS.approvalMs).toISOString();
    try {
      await chained(async () => {
        await flushDeltas();
        await record({ type: 'approvalRequested', request: { requestId, operation, expiresAt } });
      });
    } catch {
      // Without a durable request nobody can decide it: deny rather than act unrecorded.
      return 'deny';
    }
    void drain();
    const settle = async () => {
      await event({ type: 'approvalSettled', requestId });
      void drain();
      return 'deny' as const;
    };
    while (Date.now() < Date.parse(expiresAt)) {
      if (signal.aborted || stopped.signal.aborted) return settle();
      let observation: Awaited<ReturnType<LiveRunnerClient['observeApproval']>>;
      try {
        observation = await client.observeApproval(requestId, fingerprint);
      } catch {
        await delay(250);
        continue;
      }
      if (observation.status === 'pending') {
        await delay(250);
        continue;
      }
      if (observation.status === 'unavailable' || observation.decision === 'deny') return 'deny';
      if (signal.aborted) return settle();
      // The single claim on this grant. An uncertain outcome is a denial, never a retry.
      try {
        await client.consumeApproval(requestId, fingerprint);
        return 'approve';
      } catch {
        return 'deny';
      }
    }
    return settle();
  };

  type Active = { turnId: string; controller: AbortController; done: Promise<void> };
  let active = null as Active | null;
  let lastActivity = Date.now();

  const runTurn = (command: LiveTurnCommand) => {
    const controller = new AbortController();
    const { turnId } = command;
    const tools: LiveTool[] | undefined = command.tools
      ? orchestrationToolSpecs(command.tools.role, command.tools.maxWaitSec).map((spec) => ({
          ...spec,
          call: (args, signal) => callTool(spec.name, args, signal),
        }))
      : undefined;
    const done = (async () => {
      let outcome: 'completed' | 'interrupted' | 'failed' | 'refused' = 'failed';
      let error: string | null = null;
      let usage: LiveTokenUsage | undefined;
      lost = 0;
      try {
        const result = await agentFor(task.runtime).turn({
          cwd: command.cwd,
          text: command.text,
          permission: command.permission,
          model: command.model,
          effort: command.effort,
          tools,
          restrictions: command.restrictions,
          ...(command.skill ? { skill: command.skill } : {}),
          threadId: command.threadId,
          instructions: command.instructions,
          signal: controller.signal,
          handlers: {
            thread: (threadId, model) => {
              void chained(async () => {
                await event({ type: 'thread', turnId, threadId, model });
                void drain();
              });
            },
            item: (update) => {
              void chained(async () => {
                await flushDeltas();
                const text = update.text;
                const seen = streamed.get(`t:${update.key}`) ?? '';
                const streamKind =
                  update.kind === 'assistant' || update.kind === 'reasoning' ? update.kind : null;
                const streamable = streamKind !== null;
                const long = Buffer.byteLength(text) > EVENT_TEXT;
                const detail = update.detail ?? null;
                const seenDetail = streamed.get(`d:${update.key}`) ?? '';
                const longDetail = detail !== null && Buffer.byteLength(detail) > EVENT_TEXT;
                // Long text that was streamed stays with the engine; only the rest is sent.
                await event({
                  type: 'item',
                  turnId,
                  update: {
                    key: update.key,
                    kind: update.kind,
                    status: update.status,
                    text: long && streamable && text.startsWith(seen) ? '' : fit(text),
                    detail:
                      longDetail && update.kind === 'command' && detail.startsWith(seenDetail)
                        ? null
                        : detail === null
                          ? null
                          : fit(detail),
                    data: fitData(update.data),
                  },
                });
                if (streamKind && long && text.startsWith(seen) && text.length > seen.length) {
                  for (const piece of chunkText(text.slice(seen.length)))
                    await event({
                      type: 'delta',
                      turnId,
                      key: update.key,
                      kind: streamKind,
                      text: piece,
                    });
                  streamed.set(`t:${update.key}`, text);
                }
                void drain();
              });
            },
            delta: (key, kind, text) => {
              const id = `${kind === 'command' ? 'd' : 't'}:${key}`;
              streamed.set(id, (streamed.get(id) ?? '') + text);
              const buffer = buffers.get(key) ?? { turnId, kind, text: '' };
              buffer.text += text;
              buffers.set(key, buffer);
              if (Buffer.byteLength(buffer.text) >= LIVE_CHUNK_BYTES) void chained(flushDeltas);
              else flushTimer ??= setTimeout(() => void chained(flushDeltas), 150);
            },
            approval: (request, signal) => approve(turnId, request, signal),
          },
        });
        outcome = result.status;
        error = result.error;
        usage = result.usage;
      } catch (failure) {
        error = failure instanceof Error ? failure.message : 'The runtime failed';
      }
      await chained(flushDeltas);
      await serial;
      if (lost)
        await event({
          type: 'item',
          turnId,
          update: {
            key: `runner-loss:${turnId}`,
            kind: 'notice',
            status: 'failed',
            text: `${lost} updates could not be recorded because the runner's outbox was full.`,
          },
        });
      await event({
        type: 'turnEnded',
        turnId,
        outcome,
        error: error === null ? null : fit(error, 1800),
        ...(usage ? { usage } : {}),
      });
      streamed.clear();
      void drain();
    })().finally(() => {
      active = null;
      lastActivity = Date.now();
    });
    active = { turnId, controller, done };
  };

  // Renew the credential while busy; an idle unit exits long before it expires.
  const renewal = setInterval(() => {
    if (Date.parse(credential.expiresAt) - Date.now() > 2 * 60 * 60 * 1000) return;
    void client
      .renewCredential()
      .then((next) => {
        credential = next;
        client = makeClient();
      })
      .catch(() => {});
  }, 60_000);
  renewal.unref?.();

  let after = 0;
  let shutdown = false;
  try {
    while (!stopped.signal.aborted && !shutdown) {
      if (!active && Date.now() - lastActivity > (options.idleMs ?? 15 * 60_000)) break;
      let commands: Awaited<ReturnType<LiveRunnerClient['liveCommands']>>;
      try {
        commands = await client.liveCommands(after, stopped.signal);
      } catch {
        if (stopped.signal.aborted) break;
        await delay(retryMs);
        continue;
      }
      for (const [index, { id, command }] of commands.entries()) {
        after = Math.max(after, id);
        if (command.type === 'turn') {
          // A stop that arrived with its turn means the turn never starts.
          const cancelled = commands
            .slice(index + 1)
            .some((next) => next.command.type === 'stop' && next.command.turnId === command.turnId);
          // A turn that follows a shutdown in the same batch is answered, never run and dropped.
          if (cancelled || active || shutdown) {
            await event({
              type: 'turnEnded',
              turnId: command.turnId,
              outcome: cancelled ? 'interrupted' : 'failed',
              error: cancelled
                ? null
                : shutdown
                  ? 'The runner is shutting down. Send the message again.'
                  : 'The runner was already running a turn.',
            });
            void drain();
          } else runTurn(command);
        } else if (command.type === 'stop') {
          if (active?.turnId === command.turnId) active.controller.abort();
        } else shutdown = true;
      }
    }
    const current = active;
    if (current) {
      current.controller.abort();
      await current.done;
    }
    await event({ type: 'exiting' });
    // Exit only once everything is delivered; an undelivered outbox keeps the unit alive.
    const deadline = Date.parse(credential.expiresAt);
    while (outbox.pendingCount > 0 && Date.now() < deadline && !options.signal?.aborted) {
      await drain();
      if (outbox.pendingCount > 0) await delay(retryMs);
    }
  } finally {
    clearInterval(renewal);
    clearTimeout(flushTimer);
    options.signal?.removeEventListener('abort', stop);
    stop();
    await serial;
    await Promise.allSettled([...agents.values()].map((agent) => agent.close()));
    outbox.close();
  }
}
