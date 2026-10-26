import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RepoTools } from '@ai-workspace/repo-tools';
import {
  ClaudeRuntimeError,
  CodexRuntimeError,
  startClaudeTurn,
  startCodexTurn,
} from '@ai-workspace/runtimes';
import { z } from 'zod';
import { RunnerClient } from './client.js';
import { type LiveHostOptions, liveTaskInput, runLiveHost } from './live-host.js';
import { RunnerOutbox } from './outbox.js';
import { createRepositoryController } from './repository.js';

const taskInput = z
  .object({
    runId: z.string().uuid(),
    incarnationId: z.string().uuid(),
    prompt: z.string().min(1).max(8000),
    instructions: z.string().max(8000),
    engineUrl: z.string().max(200),
    runtime: z.enum(['claude', 'codex']).default('codex'),
    projectId: z.string().uuid().optional(),
    mode: z.enum(['text-only', 'repository']).default('text-only'),
    directory: z.string().max(4096).nullable().default(null),
    rootDev: z.string().regex(/^\d+$/).nullable().default(null),
    rootIno: z.string().regex(/^\d+$/).nullable().default(null),
  })
  .strict();
const credentialInput = z
  .object({
    token: z.string().regex(/^aw_runner_[a-f0-9]{64}$/),
    expiresAt: z.string().datetime(),
    invocationId: z.string().regex(/^[a-f0-9]{32}$/),
  })
  .strict();

/** Only supervisor-owned, private regular files are accepted; never follow symlinks. */
export async function readHostFile(directory: string, name: string): Promise<unknown> {
  const path = join(directory, name);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      info.size > 48 * 1024
    )
      throw new Error('Invalid runner descriptor');
    const bytes = Buffer.alloc(48 * 1024 + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead > 48 * 1024) throw new Error('Invalid runner descriptor');
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)),
    );
  } finally {
    await file.close();
  }
}

/** Waits for the supervisor to write this invocation's credential; null when stopped first. */
async function awaitCredential(directory: string, invocationId: string, signal?: AbortSignal) {
  let credential: z.infer<typeof credentialInput> | undefined;
  const startDeadline = Date.now() + 30_000;
  while (!credential && Date.now() < startDeadline) {
    if (signal?.aborted) return null;
    try {
      credential = credentialInput.parse(await readHostFile(directory, 'credential.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await delay(100);
    }
  }
  if (
    !credential ||
    credential.invocationId !== invocationId ||
    Date.parse(credential.expiresAt) <= Date.now() + 90_000
  )
    throw new Error('Runner credential unavailable');
  return credential;
}

export interface HostOptions {
  directory: string;
  invocationId: string;
  signal?: AbortSignal;
  /** Injected only by deterministic tests; the command-line host always uses the pinned adapter. */
  runTurn?: typeof startCodexTurn;
  /** Deterministic tests only: the live runtime and timings of a live session host. */
  live?: Pick<LiveHostOptions, 'createAgent' | 'idleMs' | 'retryMs'>;
}

export async function runHost(options: HostOptions): Promise<void> {
  const { directory } = options;
  const info = await lstat(directory);
  if (
    !isAbsolute(directory) ||
    (await realpath(directory)) !== directory ||
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077 ||
    !/^[a-f0-9]{32}$/.test(options.invocationId)
  )
    throw new Error('Invalid runner directory');
  const raw = await readHostFile(directory, 'task.json');
  const live =
    raw && typeof raw === 'object' && (raw as { kind?: unknown }).kind === 'live'
      ? liveTaskInput.parse(raw)
      : null;
  if (live) {
    if (!directory.endsWith(`/${live.incarnationId}`)) throw new Error('Invalid runner identity');
    const credential = await awaitCredential(directory, options.invocationId, options.signal);
    if (!credential) return;
    await runLiveHost({
      directory,
      task: live,
      credential,
      signal: options.signal,
      ...options.live,
    });
    return;
  }
  const task = taskInput.parse(raw);
  if (
    task.mode === 'repository' &&
    (!task.projectId || !task.directory || !task.rootDev || !task.rootIno)
  )
    throw new Error('Repository scope is missing');
  if (!directory.endsWith(`/${task.incarnationId}`)) throw new Error('Invalid runner identity');
  const credential = await awaitCredential(directory, options.invocationId, options.signal);
  if (!credential) return;
  const client = new RunnerClient({
    engineUrl: task.engineUrl,
    token: credential.token,
    scope: { runId: task.runId, incarnationId: task.incarnationId },
    timeoutMs: 1000,
  });
  const scratch = join(directory, 'scratch');
  await mkdir(scratch, { mode: 0o700 }); // An existing scratch directory is never resumed.
  const outbox = new RunnerOutbox({
    filename: join(directory, 'outbox.sqlite'),
    scope: client.scope,
  });
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  let text = '',
    totalBytes = 0;
  let serial = Promise.resolve();
  let stopping = false,
    cancellationRequested = false;
  let storageError: unknown;
  // All writes/drains share one queue: SQLite transactions must not overlap awaited HTTP.
  const exclusive = (fn: () => Promise<void>): Promise<void> => {
    const result = serial.then(fn);
    serial = result.catch((error: unknown) => {
      storageError = error;
      abort();
    });
    return result;
  };
  const flush = () => {
    if (!text) return;
    outbox.enqueue({ type: 'event', event: { kind: 'progress', data: { text } } });
    text = '';
  };
  const drain = async () => {
    try {
      await outbox.deliver(client, { deadlineMs: 1500 });
    } catch {
      /* Offline delivery retains the same durable records; no model turn is replayed. */
    }
  };
  let repository: ReturnType<typeof createRepositoryController> | undefined;
  try {
    if (task.mode === 'repository') {
      const repo = await RepoTools.open(task.directory ?? '', {
        forbiddenRoots: [dirname(directory)],
      });
      if (repo.rootIdentity.dev !== task.rootDev || repo.rootIdentity.ino !== task.rootIno)
        throw new Error('Repository root identity changed');
      repository = createRepositoryController({
        repo,
        projectId: task.projectId ?? '',
        signal: controller.signal,
        client,
        record: (record) =>
          exclusive(async () => {
            flush();
            outbox.enqueue(record);
          }),
        drain: () => exclusive(drain),
        unknown: abort,
      });
    }
  } catch (error) {
    options.signal?.removeEventListener('abort', abort);
    outbox.close();
    throw error;
  }
  const timer = setInterval(() => {
    if (stopping) return;
    stopping = true;
    void exclusive(async () => {
      try {
        await readHostFile(directory, 'stop.json');
        cancellationRequested = true;
        abort();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      flush();
      await drain();
    })
      .catch(() => {})
      .finally(() => {
        stopping = false;
      });
  }, 250);
  try {
    let completed = false;
    let failureReason = 'runtimeInterrupted';
    try {
      const result = await (
        options.runTurn ?? (task.runtime === 'claude' ? startClaudeTurn : startCodexTurn)
      )({
        cwd: scratch,
        prompt: `Saved project instructions:\n${task.instructions}\n\nTask:\n${task.prompt}`,
        signal: controller.signal,
        ...(repository ? { repoTools: repository.handler } : {}),
        onText: async (delta: string) => {
          await exclusive(async () => {
            if (storageError) throw storageError;
            totalBytes += Buffer.byteLength(delta);
            if (totalBytes > 64 * 1024) throw new Error('Runner output limit');
            for (const character of delta) {
              text += character;
              if (Buffer.byteLength(text) >= 2048) {
                flush();
              }
            }
            await drain();
          });
        },
      });
      completed = result.status === 'completed';
    } catch (error) {
      if (
        (error instanceof CodexRuntimeError || error instanceof ClaudeRuntimeError) &&
        error.code === 'termination'
      )
        throw error;
      if (error instanceof CodexRuntimeError || error instanceof ClaudeRuntimeError)
        failureReason = `runtime_${error.code}_${error.phase ?? 'unknown'}`;
      // The adapter confirms process termination before rejecting; never retry a turn.
    }
    clearInterval(timer);
    await serial;
    await repository?.settle();
    if (storageError) throw storageError;
    await exclusive(async () => {
      flush();
      outbox.enqueue({
        type: 'event',
        event: {
          kind: repository?.unknown
            ? 'failed'
            : cancellationRequested
              ? 'cancellationConfirmed'
              : completed && !controller.signal.aborted
                ? 'completed'
                : 'failed',
          data: {
            mode: task.mode,
            runtime: task.runtime,
            ...(repository?.unknown
              ? { outcome: 'unknown', reason: 'repositoryEffectUnknown' }
              : completed
                ? {}
                : { reason: failureReason }),
          },
        },
      });
    });
    // Keep the independently managed unit alive while a terminal receipt is offline.
    // Credentials are finite; an expired undelivered outbox needs explicit operator recovery.
    let terminalObserved = false;
    while (!terminalObserved && Date.now() < Date.parse(credential.expiresAt)) {
      await drain();
      if (outbox.pendingCount === 0) {
        try {
          const status = await client.status();
          if (status === 'cancelPending') {
            outbox.enqueue({
              type: 'event',
              event: { kind: 'cancellationConfirmed', data: { mode: task.mode } },
            });
          } else if (['completed', 'failed', 'cancelled'].includes(status)) terminalObserved = true;
        } catch {
          /* Status is unknown while offline; keep the unit and durable outbox. */
        }
      }
      if (!terminalObserved) await delay(500);
    }
    if (!terminalObserved) throw new Error('Runner delivery interrupted');
  } finally {
    clearInterval(timer);
    options.signal?.removeEventListener('abort', abort);
    abort();
    await repository?.settle();
    await serial;
    outbox.close();
  }
}
