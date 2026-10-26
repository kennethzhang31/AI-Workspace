import { createHash, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Store } from '@ai-workspace/db';
import {
  type AgentEvent,
  agentRuntimeSchema,
  LIVE_LIMITS,
  MAX_BODY_BYTES,
  rejectForbiddenJsonKeys,
  runnerMessageInput,
  WorkspaceError,
  worktreeDiscardInput,
} from '@ai-workspace/shared';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { streamSSE } from 'hono/streaming';
import { ZodError } from 'zod';
import { type AgentHost, createAgentHost } from './agent.js';
import { type AgentLibrary, createAgentLibrary } from './agents.js';
import { type ChatProvider, createChatEngine } from './chat.js';
import {
  createFolderOpener,
  createNativeDirectoryPicker,
  validDirectoryPath,
} from './native-directory.js';
import { createOrchestrator, type Orchestrator } from './orchestrator.js';
import { createWorktrees, type Worktrees } from './worktrees.js';

export interface EngineOptions {
  /** Separate private control role. Never send this credential to a browser or runtime. */
  supervisorToken?: string;
  chatProvider?: ChatProvider;
  store: Store;
  /** Exact public engine origin, configured by the service owner, never inferred from Host. */
  origin?: string;
  allowViteOrigins?: boolean;
  pollIntervalMs?: number;
  nativeDirectoryPicker?: ReturnType<typeof createNativeDirectoryPicker>;
  folderOpener?: (path: string) => Promise<{ status: 'opened' }>;
  /** Live Codex / Claude Code session agents; created on demand when omitted. */
  agentHost?: AgentHost;
  agentScratchRoot?: string;
  /** Managed session worktrees; defaults under the agent scratch root. */
  worktrees?: Worktrees;
  orchestrator?: Orchestrator;
  /** The shared agent library; defaults to `agents/` next to the database file. */
  agentLibrary?: AgentLibrary;
}
export function createApp(options: EngineOptions) {
  if (options.supervisorToken !== undefined && !/^[a-f0-9]{64}$/.test(options.supervisorToken))
    throw new Error('Supervisor credential must contain 256 random bits encoded as lowercase hex');
  const origin = options.origin ?? 'http://127.0.0.1:3001';
  const localAuthority = /^(127\.0\.0\.1|localhost|\[::1\])(?::([1-9][0-9]{0,4}))?$/i;
  const configured = new URL(origin);
  if (
    !['http:', 'https:'].includes(configured.protocol) ||
    !localAuthority.test(configured.host) ||
    configured.origin !== origin
  )
    throw new Error('Engine origin must be an exact HTTP(S) loopback origin');
  const allowed = new Set([origin]);
  if (options.allowViteOrigins) {
    allowed.add('http://127.0.0.1:5173');
    allowed.add('http://localhost:5173');
  }
  const { store } = options;
  const chat = createChatEngine(store, options.chatProvider);
  const pickDirectory = options.nativeDirectoryPicker ?? createNativeDirectoryPicker();
  const openFolder = options.folderOpener ?? createFolderOpener();
  const agents =
    options.agentHost ??
    createAgentHost({
      store,
      scratchRoot: options.agentScratchRoot ?? join(tmpdir(), 'ai-workspace-agents'),
    });
  const worktrees =
    options.worktrees ??
    createWorktrees(
      join(options.agentScratchRoot ?? join(tmpdir(), 'ai-workspace-agents'), 'worktrees'),
    );
  const orchestrator =
    options.orchestrator ?? createOrchestrator({ store, host: agents, worktrees });
  const library =
    options.agentLibrary ??
    createAgentLibrary({
      store,
      directory: join(
        store.sqlite.memory ? join(tmpdir(), 'ai-workspace-memory') : dirname(store.sqlite.name),
        'agents',
      ),
    });
  if (!options.agentLibrary) library.init();
  type Env = { Variables: { requestBody: string; runnerToken: string } };
  const app = new Hono<Env>();
  app.onError((error, c) => {
    if (error instanceof WorkspaceError) return c.json({ error: error.message }, error.status);
    if (error instanceof ZodError) return c.json({ error: 'Invalid request' }, 400);
    if (error instanceof SyntaxError) return c.json({ error: 'Invalid JSON' }, 400);
    const code = (error as { code?: string }).code;
    if (
      code?.startsWith('SQLITE_BUSY') ||
      code?.startsWith('SQLITE_FULL') ||
      code?.startsWith('SQLITE_IOERR') ||
      code?.startsWith('SQLITE_READONLY')
    )
      return c.json({ error: 'Storage unavailable' }, 503);
    return c.json({ error: 'Internal server error' }, 500);
  });
  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  app.get('/health', (c) => c.json({ status: 'ok' as const }));
  app.use('/api/*', async (c, next) => {
    // Check the actual authority, never proxy-supplied Forwarded headers (DNS rebinding).
    const url = new URL(c.req.url);
    const host = c.req.header('Host') ?? '';
    const authority = localAuthority.exec(host);
    if (
      !authority ||
      (authority[2] !== undefined && Number(authority[2]) > 65535) ||
      new URL(`${url.protocol}//${host}`).host.toLowerCase() !== url.host.toLowerCase() ||
      url.username ||
      url.password ||
      !['http:', 'https:'].includes(url.protocol)
    )
      throw new WorkspaceError(401, 'Untrusted local host');
    const origin = c.req.header('Origin');
    if (origin !== undefined && !allowed.has(origin))
      throw new WorkspaceError(401, 'Untrusted origin');
    if (c.req.header('Sec-Fetch-Site') === 'cross-site')
      throw new WorkspaceError(401, 'Cross-site request rejected');
    // Runner credentials belong only on /runner; public local clients send no credential.
    if (c.req.header('Authorization') !== undefined)
      throw new WorkspaceError(401, 'Credentials are not accepted on the local API');
    await next();
  });
  app.use('/runner/v1/*', async (c, next) => {
    if (c.req.header('Origin') !== undefined) throw new WorkspaceError(401, 'Unauthorized');
    const authorization = c.req.header('Authorization') ?? '';
    if (!authorization.startsWith('Bearer ')) throw new WorkspaceError(401, 'Unauthorized');
    const runnerToken = authorization.slice(7);
    store.authenticateRunnerCredential(runnerToken);
    c.set('runnerToken', runnerToken);
    await next();
  });
  app.use('/supervisor/v1/*', async (c, next) => {
    const host = c.req.header('Host') ?? '';
    const url = new URL(c.req.url);
    const authority = localAuthority.exec(host);
    const supplied = c.req.header('Authorization') ?? '';
    const expected = options.supervisorToken;
    if (
      !expected ||
      c.req.header('Origin') !== undefined ||
      c.req.header('Sec-Fetch-Site') === 'cross-site' ||
      !authority ||
      (authority[2] !== undefined && Number(authority[2]) > 65535) ||
      new URL(`${url.protocol}//${host}`).host.toLowerCase() !== url.host.toLowerCase() ||
      !timingSafeEqual(
        createHash('sha256').update(supplied).digest(),
        createHash('sha256').update(`Bearer ${expected}`).digest(),
      )
    )
      throw new WorkspaceError(401, 'Unauthorized');
    await next();
  });
  const bodyBoundary: MiddlewareHandler<Env> = async (c, next) => {
    const contentLength = c.req.header('Content-Length');
    if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_BODY_BYTES))
      throw new WorkspaceError(413, 'Request body too large');
    // Read incrementally: Content-Length may be absent or dishonest.
    const reader = c.req.raw.body?.getReader();
    if (reader) {
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_BODY_BYTES) {
            await reader.cancel();
            throw new WorkspaceError(413, 'Request body too large');
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      try {
        c.set(
          'requestBody',
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)),
        );
      } catch {
        throw new WorkspaceError(400, 'Invalid UTF-8');
      }
    }
    await next();
  };
  app.use('/api/v1/*', bodyBoundary);
  app.use('/runner/v1/*', bodyBoundary);
  app.use('/supervisor/v1/*', bodyBoundary);
  const input = (c: Context<Env>): unknown => {
    if (!c.req.header('Content-Type')?.toLowerCase().startsWith('application/json'))
      throw new WorkspaceError(400, 'Expected application/json');
    const value: unknown = JSON.parse(c.get('requestBody') || '');
    rejectForbiddenJsonKeys(value);
    return value;
  };
  app.post('/runner/v1/messages', (c) => {
    // Body streaming can outlive the credential checked before reading it.
    const scope = store.authenticateRunnerCredential(c.get('runnerToken'));
    const message = runnerMessageInput.parse(input(c));
    if (message.runId !== scope.runId || message.incarnationId !== scope.incarnationId)
      throw new WorkspaceError(403, 'Runner scope mismatch');
    return c.json(store.ingestRunnerMessage(message));
  });
  app.get('/runner/v1/approvals', (c) => {
    const scope = store.authenticateRunnerCredential(c.get('runnerToken'));
    const query = new URL(c.req.url).searchParams;
    const requestIds = query.getAll('requestId');
    if (requestIds.length !== 1 || [...query.keys()].some((key) => key !== 'requestId'))
      throw new WorkspaceError(400, 'Expected exactly one requestId');
    return c.json(store.observeApproval(scope, requestIds[0] ?? ''));
  });
  app.post('/runner/v1/approvals/consume', (c) => {
    const token = c.get('runnerToken');
    store.authenticateRunnerCredential(token);
    return c.json(store.consumeApproval(token, input(c)));
  });
  app.get('/supervisor/v1/jobs', (c) =>
    c.json({ jobs: [...store.listManagedJobs(), ...store.listLiveJobs()] }),
  );
  // Live session runners: commands are long-polled, workspace tools are called back here.
  app.get('/runner/v1/live/commands', async (c) => {
    const query = new URL(c.req.url).searchParams;
    const after = query.getAll('after');
    if (after.length !== 1 || [...query.keys()].some((key) => key !== 'after'))
      throw new WorkspaceError(400, 'Expected exactly one after');
    if (!/^\d{1,15}$/.test(after[0] ?? '')) throw new WorkspaceError(400, 'Invalid cursor');
    return c.json({
      commands: await agents.liveCommands(
        c.get('runnerToken'),
        Number(after[0]),
        LIVE_LIMITS.commandWaitMs,
        c.req.raw.signal,
      ),
    });
  });
  app.post('/runner/v1/live/tools', async (c) => {
    const token = c.get('runnerToken');
    store.authenticateRunnerCredential(token);
    return c.json(await agents.liveTool(token, input(c), c.req.raw.signal));
  });
  app.post('/runner/v1/live/credential', (c) => {
    const token = c.get('runnerToken');
    input(c);
    return c.json(store.renewLiveCredential(token));
  });
  app.get('/runner/v1/status', (c) => c.json(store.runnerStatus(c.get('runnerToken'))));
  app.post('/supervisor/v1/jobs/:id/register', (c) =>
    c.json(store.registerManagedRunner(c.req.param('id'), input(c)), 201),
  );
  app.post('/supervisor/v1/jobs/:id/lost', (c) =>
    c.json(store.markManagedLost(c.req.param('id'), input(c))),
  );
  app.get('/api/v1/runtime/config', (c) =>
    c.json({
      codex: { enabled: options.supervisorToken !== undefined, mode: 'text-only' as const },
      claude: { enabled: false as const },
    }),
  );
  app.get('/api/v1/repository/config', (c) =>
    c.json({
      enabled: options.supervisorToken !== undefined,
      runtimes: ['claude', 'codex'] as const,
    }),
  );
  app.post('/api/v1/managed-runs', async (c) => {
    if (!options.supervisorToken) throw new WorkspaceError(503, 'Managed Codex is not configured');
    const body = input(c);
    return c.json(
      body && typeof body === 'object' && 'mode' in body && body.mode === 'repository'
        ? await store.createManagedRepositoryRun(body)
        : store.createManagedRun(body),
      201,
    );
  });
  app.get('/api/v1/state', (c) => c.json(store.state()));
  app.get('/api/v1/settings/appearance', (c) => c.json(store.appearance()));
  app.post('/api/v1/settings/appearance', (c) => c.json(store.setAppearance(input(c))));
  app.get('/api/v1/chat/config', (c) => c.json(chat.config));
  app.get('/api/v1/chat/conversations', (c) => {
    const query = new URL(c.req.url).searchParams;
    if ([...query.keys()].some((key) => key !== 'before') || query.getAll('before').length > 1)
      throw new WorkspaceError(400, 'Invalid cursor');
    const before = query.get('before') ?? undefined;
    if (before && !/^[a-f0-9-]{36}$/.test(before)) throw new WorkspaceError(400, 'Invalid cursor');
    return c.json(store.chat.list(before));
  });
  app.post('/api/v1/chat/conversations', (c) => c.json(chat.create(input(c)), 201));
  app.get('/api/v1/chat/conversations/:id', (c) => c.json(store.chat.get(c.req.param('id'))));
  app.post('/api/v1/chat/conversations/:id/project', (c) =>
    c.json(chat.move(c.req.param('id'), input(c))),
  );
  app.post('/api/v1/chat/conversations/:id/stop', (c) =>
    c.json(chat.stop(c.req.param('id'), input(c))),
  );
  app.post('/api/v1/chat/conversations/:id/messages', (c) => {
    const attempt = chat.begin(c.req.param('id'), input(c));
    return streamSSE(c, async (stream) => {
      const abort = () => attempt.abort();
      c.req.raw.signal.addEventListener('abort', abort, { once: true });
      stream.onAbort(abort);
      if (c.req.raw.signal.aborted) abort();
      try {
        await attempt.run(
          async (event) => {
            if (!stream.aborted)
              await stream.writeSSE({ event: event.event, data: JSON.stringify(event) });
          },
          () => stream.abort(),
        );
      } finally {
        c.req.raw.signal.removeEventListener('abort', abort);
      }
    });
  });
  app.get('/api/v1/agent/runtimes', async (c) => c.json({ runtimes: await agents.runtimes() }));
  app.get('/api/v1/agent/runtimes/:runtime/models', async (c) => {
    const runtime = agentRuntimeSchema.safeParse(c.req.param('runtime'));
    if (!runtime.success) throw new WorkspaceError(404, 'Unknown runtime');
    return c.json(await agents.models(runtime.data, c.req.query('refresh') === '1'));
  });
  app.get('/api/v1/sessions/:id/agent', (c) => c.json(agents.snapshot(c.req.param('id'))));
  app.post('/api/v1/sessions/:id/agent/messages', async (c) =>
    c.json(await agents.send(c.req.param('id'), input(c)), 202),
  );
  app.post('/api/v1/sessions/:id/agent/stop', (c) =>
    c.json(orchestrator.stop(c.req.param('id'), input(c))),
  );
  app.get('/api/v1/sessions/:id/tasks', (c) =>
    c.json({ tasks: orchestrator.tasks(c.req.param('id')) }),
  );
  app.get('/api/v1/sessions/:id/overlaps', async (c) =>
    c.json({ overlaps: await orchestrator.overlaps(c.req.param('id')) }),
  );
  app.get('/api/v1/sessions/:id/needs', (c) =>
    c.json({ items: orchestrator.needs({ sessionId: c.req.param('id') }) }),
  );
  app.get('/api/v1/projects/:id/needs', (c) =>
    c.json({ items: orchestrator.needs({ projectId: c.req.param('id') }) }),
  );
  app.post('/api/v1/projects/:id/coordinated-sessions', async (c) =>
    c.json(await orchestrator.startCoordinated(c.req.param('id'), input(c)), 201),
  );
  app.post('/api/v1/sessions/:id/worktree', async (c) => {
    const sessionId = c.req.param('id');
    const body = input(c);
    if (!body || typeof body !== 'object' || Object.keys(body).length)
      throw new WorkspaceError(400, 'Expected an empty JSON object');
    const session = store.agent.session(sessionId);
    if (session.worktree) throw new WorkspaceError(409, 'This session already has a worktree');
    if (session.threadId || session.status !== 'idle')
      throw new WorkspaceError(409, 'A worktree can only be added before the first message');
    const created = await worktrees.create(sessionId, store.agent.context(sessionId).directory);
    return c.json({ session: store.agent.attachWorktree(sessionId, created) }, 201);
  });
  app.get('/api/v1/sessions/:id/diff', async (c) => {
    const sessionId = c.req.param('id');
    const { worktree } = store.agent.session(sessionId);
    if (!worktree) throw new WorkspaceError(404, 'This session has no worktree');
    const context = store.agent.context(sessionId);
    c.header('Cache-Control', 'no-store');
    return c.json(
      await worktrees.diff(worktree, { directory: context.directory, title: context.title }),
    );
  });
  app.post('/api/v1/sessions/:id/worktree/discard', async (c) => {
    const sessionId = c.req.param('id');
    const { force = false } = worktreeDiscardInput.parse(input(c));
    const session = store.agent.session(sessionId);
    if (!session.worktree) throw new WorkspaceError(404, 'This session has no worktree');
    if (session.status !== 'idle' || agents.running(sessionId))
      throw new WorkspaceError(409, 'Stop the session before discarding its worktree');
    if (session.worktree.status === 'active') await worktrees.discard(session.worktree, force);
    return c.json({ session: store.agent.markWorktreeDiscarded(sessionId) });
  });
  app.get('/api/v1/agents', (c) => c.json({ agents: store.orchestration.listing() }));
  app.get('/api/v1/agents/:id', (c) => c.json(library.get(c.req.param('id'))));
  app.post('/api/v1/agents', (c) => c.json(library.create(input(c)), 201));
  app.post('/api/v1/agents/:id', (c) => c.json(library.update(c.req.param('id'), input(c))));
  app.post('/api/v1/agents/:id/delete', (c) => {
    input(c);
    library.remove(c.req.param('id'));
    return c.json({ deleted: true });
  });
  app.get('/api/v1/projects/:id/agent-settings', (c) =>
    c.json(store.orchestration.projectSettings(c.req.param('id'))),
  );
  app.post('/api/v1/projects/:id/agent-settings', (c) =>
    c.json(store.orchestration.saveProjectSettings(c.req.param('id'), input(c))),
  );
  app.post('/api/v1/sessions/:id/agent/approvals/:itemId', (c) =>
    c.json(agents.decide(c.req.param('id'), c.req.param('itemId'), input(c))),
  );
  app.get('/api/v1/sessions/:id/agent/events', (c) => {
    const sessionId = c.req.param('id');
    // Validate before opening the stream so unknown sessions return 404.
    agents.snapshot(sessionId);
    return streamSSE(c, async (stream) => {
      const queue: AgentEvent[] = [];
      let wake: (() => void) | undefined;
      let closed = c.req.raw.signal.aborted;
      const close = () => {
        closed = true;
        wake?.();
      };
      // Subscribe before the snapshot so no event falls between them.
      const unsubscribe = agents.subscribe(sessionId, (event) => {
        queue.push(event);
        wake?.();
      });
      c.req.raw.signal.addEventListener('abort', close, { once: true });
      stream.onAbort(close);
      try {
        await stream.writeSSE({ event: 'agent', data: JSON.stringify(agents.snapshot(sessionId)) });
        while (!closed && !stream.closed) {
          while (queue.length && !closed) {
            const event = queue.shift();
            await stream.writeSSE({ event: 'agent', data: JSON.stringify(event) });
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              wake = undefined;
              resolve();
            }, 15_000);
            wake = () => {
              clearTimeout(timer);
              wake = undefined;
              resolve();
            };
            if (closed || queue.length) wake();
          });
          if (!queue.length && !closed) await stream.write(': keepalive\n\n');
        }
      } finally {
        unsubscribe();
        c.req.raw.signal.removeEventListener('abort', close);
      }
    });
  });
  app.post('/api/v1/directories/select', async (c) => {
    const body = input(c);
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'path') ||
      ('path' in body && !validDirectoryPath(body.path)) ||
      new URL(c.req.url).search
    )
      throw new WorkspaceError(
        400,
        'Expected an optional absolute directory path (at most 4096 characters)',
      );
    c.header('Cache-Control', 'no-store');
    return c.json(
      await pickDirectory('path' in body ? (body.path as string) : undefined, c.req.raw.signal),
    );
  });
  app.post('/api/v1/projects', async (c) => c.json(await store.createProject(input(c)), 201));
  app.post('/api/v1/projects/:id/open-directory', async (c) => {
    const path = store.project(c.req.param('id')).path;
    if (!path) throw new WorkspaceError(409, 'This project has no directory');
    return c.json(await openFolder(path));
  });
  app.post('/api/v1/projects/:id/settings', async (c) =>
    c.json(await store.updateProject(c.req.param('id'), input(c))),
  );
  app.post('/api/v1/sessions', (c) => c.json(store.createSession(input(c)), 201));
  app.post('/api/v1/runs', (c) => c.json(store.createUnavailableRun(input(c)), 201));
  app.post('/api/v1/approvals/:id/decision', (c) =>
    c.json(store.decideApproval(c.req.param('id'), input(c))),
  );
  app.post('/api/v1/runs/:id/cancel', (c) => c.json(store.cancelRun(c.req.param('id'))));
  app.get('/api/v1/events', (c) => {
    const rawCursor = c.req.header('Last-Event-ID') ?? '0';
    if (!/^\d+$/.test(rawCursor) || !Number.isSafeInteger(Number(rawCursor)))
      throw new WorkspaceError(400, 'Invalid event cursor');
    let cursor = Number(rawCursor);
    return streamSSE(c, async (stream) => {
      let aborted = c.req.raw.signal.aborted;
      let wake: (() => void) | undefined;
      const abort = () => {
        aborted = true;
        wake?.();
      };
      c.req.raw.signal.addEventListener('abort', abort, { once: true });
      stream.onAbort(abort);
      try {
        while (!aborted && !stream.closed) {
          const events = store.activityAfter(cursor);
          for (const event of events) {
            if (aborted) break;
            await stream.writeSSE({
              id: String(event.id),
              event: 'activity',
              data: JSON.stringify(event),
            });
            cursor = event.id;
          }
          if (events.length === 500) continue;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              wake = undefined;
              resolve();
            }, options.pollIntervalMs ?? 500);
            wake = () => {
              clearTimeout(timer);
              wake = undefined;
              resolve();
            };
            if (aborted) wake();
          });
        }
      } finally {
        c.req.raw.signal.removeEventListener('abort', abort);
        wake?.();
      }
    });
  });
  return app;
}
