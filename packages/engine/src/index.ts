import { createHash, timingSafeEqual } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Store } from '@ai-workspace/db';
import {
  type AgentEvent,
  agentRuntimeSchema,
  LIBRARY_LIMITS,
  LIVE_LIMITS,
  libraryExportInput,
  MAIL_LIMITS,
  MAX_BODY_BYTES,
  mailOlderInput,
  mailSearchInput,
  type ProjectOutcomes,
  projectMemoryInput,
  rejectForbiddenJsonKeys,
  reviewDecisionInput,
  runnerMessageInput,
  sessionDeleteInput,
  skillIdSchema,
  skillListQuery,
  WorkspaceError,
  worktreeDiscardInput,
} from '@ai-workspace/shared';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { streamSSE } from 'hono/streaming';
import { ZodError } from 'zod';
import { type AgentHost, createAgentHost, STOPPED_BEFORE_START } from './agent.js';
import { type AgentLibrary, createAgentLibrary } from './agents.js';
import { type ChatProvider, createChatEngine } from './chat.js';
import { type CoordinatorGuidanceFile, createCoordinatorGuidance } from './coordinator-guidance.js';
import { createLibraryEngine, type LibraryEngine } from './library.js';
import { createMailEngine, type MailEngine } from './mail.js';
import {
  createFolderOpener,
  createNativeDirectoryPicker,
  validDirectoryPath,
} from './native-directory.js';
import { createOrchestrator, type Orchestrator } from './orchestrator.js';
import {
  defaultSkillEnvironment,
  listSkills,
  readSkillDetail,
  type SkillEnvironment,
} from './skills.js';
import { serveWebDist } from './static.js';
import { createWorktrees, type Worktrees } from './worktrees.js';
import { createWritingAi, type WritingAi } from './writing.js';
import { exportStory } from './writing-export.js';
import { graph, outline } from './writing-views.js';

/** How many sessions one outcomes view checks for a merge, and how soon one is checked again. */
const MERGE_CHECKS = 20;
const MERGE_RECHECK_MS = 60_000;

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
  /** The coordinators' standing guidance; defaults to `coordinator.md` next to the database file. */
  coordinatorGuidance?: CoordinatorGuidanceFile;
  /** The shared agent library; defaults to `agents/` next to the database file. */
  agentLibrary?: AgentLibrary;
  /** Linked mail accounts; created on demand when omitted. */
  mail?: MailEngine;
  /** The Writing Library folder; created on demand when omitted. */
  writing?: LibraryEngine;
  /** AI drafting for the Writing view; created on demand when omitted. */
  writingAi?: WritingAi;
  /** Where skills are read from; the real home directory and environment when omitted. */
  skills?: SkillEnvironment;
  /** Built web UI folder (apps/web/dist). When it holds a build, the engine serves it. */
  webDist?: string;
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
  const mail = options.mail ?? createMailEngine({ store, chatProvider: options.chatProvider });
  const writing = options.writing ?? createLibraryEngine({ store });
  const pickDirectory = options.nativeDirectoryPicker ?? createNativeDirectoryPicker();
  const openFolder = options.folderOpener ?? createFolderOpener();
  const scratchRoot = options.agentScratchRoot ?? join(tmpdir(), 'ai-workspace-agents');
  /** How long a delete waits for an idle runner unit to exit before it refuses. */
  const LIVE_STOP_MS = 3000;
  const skillEnvironment = options.skills ?? defaultSkillEnvironment();
  const dataFolder = store.sqlite.memory
    ? join(tmpdir(), 'ai-workspace-memory')
    : dirname(store.sqlite.name);
  const guidance =
    options.coordinatorGuidance ?? createCoordinatorGuidance(join(dataFolder, 'coordinator.md'));
  const agents =
    options.agentHost ?? createAgentHost({ store, scratchRoot, skills: skillEnvironment });
  const writingAi =
    options.writingAi ??
    createWritingAi({
      store,
      library: writing,
      chatProvider: options.chatProvider,
      runtimes: () => agents.runtimes(),
    });
  const worktrees = options.worktrees ?? createWorktrees(join(scratchRoot, 'worktrees'));
  const orchestrator =
    options.orchestrator ??
    createOrchestrator({ store, host: agents, worktrees, coordinatorGuidance: guidance });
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
    if (error instanceof WorkspaceError)
      return c.json(
        error.code ? { error: error.message, code: error.code } : { error: error.message },
        error.status,
      );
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
  app.notFound(async (c) => {
    const { webDist } = options;
    const page = webDist
      ? await serveWebDist(webDist, c.req.method, new URL(c.req.url).pathname)
      : null;
    return page ?? c.json({ error: 'Not found' }, 404);
  });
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
    // Attachment uploads are binary and larger; their route reads its own body.
    if (c.req.path === '/api/v1/mail/uploads') return next();
    // Notes can be longer than other requests.
    const maxBytes =
      c.req.path === '/api/v1/library/note' || c.req.path === '/api/v1/library/ai/accept'
        ? LIBRARY_LIMITS.requestBytes
        : MAX_BODY_BYTES;
    const contentLength = c.req.header('Content-Length');
    if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes))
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
          if (size > maxBytes) {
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
  app.post('/api/v1/chat/conversations/:id/delete', (c) => {
    input(c);
    chat.delete(c.req.param('id'));
    return c.json({ deleted: true });
  });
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
  app.get('/api/v1/mail/config', (c) => c.json(mail.config()));
  app.post('/api/v1/mail/settings', (c) => c.json(mail.setSettings(input(c))));
  app.post('/api/v1/mail/accounts', async (c) => c.json(await mail.addAccount(input(c)), 201));
  app.post('/api/v1/mail/accounts/:id/remove', (c) => {
    mail.removeAccount(c.req.param('id'));
    return c.json({ removed: true });
  });
  app.post('/api/v1/mail/sync', async (c) => c.json(await mail.sync()));
  app.post('/api/v1/mail/accounts/:id/older', async (c) => {
    const { folder } = mailOlderInput.parse(input(c));
    return c.json(await mail.loadOlder(c.req.param('id'), folder));
  });
  app.post('/api/v1/mail/search', async (c) => {
    const { q } = mailSearchInput.parse(input(c));
    return c.json(await mail.searchServer(q));
  });
  app.get('/api/v1/mail/messages', (c) => c.json(mail.list(c.req.query())));
  app.get('/api/v1/mail/threads/:threadId', async (c) =>
    c.json(await mail.thread(c.req.param('threadId'))),
  );
  app.post('/api/v1/mail/messages/:id/flags', async (c) =>
    c.json(await mail.flags(c.req.param('id'), input(c))),
  );
  app.post('/api/v1/mail/messages/:id/move', async (c) =>
    c.json(await mail.move(c.req.param('id'), input(c))),
  );
  app.post('/api/v1/mail/messages/:id/draft-reply', async (c) =>
    c.json(await mail.draftReply(c.req.param('id'), input(c))),
  );
  app.get('/api/v1/mail/messages/:id/attachments/:index', async (c) => {
    const index = Number(c.req.param('index'));
    if (!Number.isInteger(index) || index < 0) throw new WorkspaceError(400, 'Invalid attachment');
    const item = await mail.attachment(c.req.param('id'), index);
    // Downloads only: never render mail content on the engine origin.
    return new Response(new Uint8Array(item.content), {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(item.filename)}`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
      },
    });
  });
  app.post('/api/v1/mail/uploads', async (c) => {
    const filename = (c.req.query('filename') ?? '').trim();
    if (
      !filename ||
      filename.length > 255 ||
      [...filename].some((ch) => ch === '/' || ch === '\\' || ch.charCodeAt(0) < 32)
    )
      throw new WorkspaceError(400, 'Invalid file name');
    const contentType = c.req.header('Content-Type') || 'application/octet-stream';
    if (contentType.length > 200) throw new WorkspaceError(400, 'Invalid content type');
    const declared = Number(c.req.header('Content-Length') ?? 0);
    if (declared > MAIL_LIMITS.uploadBytes)
      throw new WorkspaceError(413, 'Attachment is larger than 25 MB');
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = c.req.raw.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAIL_LIMITS.uploadBytes) {
        await reader.cancel();
        throw new WorkspaceError(413, 'Attachment is larger than 25 MB');
      }
      chunks.push(value);
    }
    return c.json(mail.upload(filename, contentType, Buffer.concat(chunks)), 201);
  });
  app.post('/api/v1/mail/send', async (c) => c.json(await mail.send(input(c))));
  app.post('/api/v1/mail/drafts', async (c) => c.json(await mail.saveDraft(input(c))));
  app.get('/api/v1/library/config', (c) => c.json(writing.config()));
  app.post('/api/v1/library/root', (c) => c.json(writing.setRoot(input(c))));
  app.get('/api/v1/library/tree', (c) => c.json({ tree: writing.tree() }));
  app.get('/api/v1/library/note', (c) => c.json(writing.read(c.req.query('path') ?? '')));
  app.post('/api/v1/library/note', (c) => c.json(writing.write(input(c))));
  app.post('/api/v1/library/rename', (c) => c.json(writing.rename(input(c))));
  app.post('/api/v1/library/delete', (c) => c.json(writing.remove(input(c))));
  app.get('/api/v1/library/search', (c) =>
    c.json({ hits: writing.search(c.req.query('q') ?? '') }),
  );
  app.get('/api/v1/library/resolve', (c) =>
    c.json({ path: writing.resolve(c.req.query('link') ?? '', c.req.query('from') ?? '') }),
  );
  app.get('/api/v1/library/history', (c) =>
    c.json({ entries: writing.history(c.req.query('path') ?? '') }),
  );
  app.post('/api/v1/library/restore', (c) => c.json(writing.restore(input(c))));
  app.post('/api/v1/library/create', (c) => c.json(writing.create(input(c)), 201));
  app.post('/api/v1/library/diverge', (c) => c.json(writing.diverge(input(c)), 201));
  app.post('/api/v1/library/export', (c) =>
    c.json(exportStory(writing, libraryExportInput.parse(input(c)))),
  );
  app.get('/api/v1/library/outline', (c) => c.json(outline(writing, c.req.query('fic') ?? '')));
  app.get('/api/v1/library/graph', (c) => c.json(graph(writing, c.req.query('scope') ?? '')));
  app.get('/api/v1/library/ai/config', async (c) => c.json(await writingAi.config()));
  app.post('/api/v1/library/ai/settings', (c) => c.json(writingAi.setSettings(input(c))));
  app.get('/api/v1/library/ai/proposals', (c) =>
    c.json({ proposals: writingAi.list(c.req.query('path') ?? '') }),
  );
  app.get('/api/v1/library/ai/summaries', (c) =>
    c.json({ chapters: writingAi.summaries(c.req.query('path') ?? '') }),
  );
  app.post('/api/v1/library/ai/run', async (c) => {
    const attempt = await writingAi.begin(input(c));
    return streamSSE(c, async (stream) => {
      const abort = () => attempt.abort();
      c.req.raw.signal.addEventListener('abort', abort, { once: true });
      stream.onAbort(abort);
      if (c.req.raw.signal.aborted) abort();
      try {
        await attempt.run(async (event) => {
          if (!stream.aborted)
            await stream.writeSSE({ event: event.event, data: JSON.stringify(event) });
        });
      } finally {
        c.req.raw.signal.removeEventListener('abort', abort);
      }
    });
  });
  app.post('/api/v1/library/ai/stop', (c) => c.json(writingAi.stop(input(c))));
  app.post('/api/v1/library/ai/accept', (c) => c.json(writingAi.accept(input(c))));
  app.post('/api/v1/library/ai/discard', (c) => c.json(writingAi.discard(input(c))));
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
  app.get('/api/v1/projects/:id/coordinator-prompt', async (c) =>
    c.json({ prompt: await orchestrator.coordinatorPrompt(c.req.param('id')) }),
  );
  app.post('/api/v1/sessions/:id/worktree', async (c) => {
    const sessionId = c.req.param('id');
    const body = input(c);
    if (!body || typeof body !== 'object' || Object.keys(body).length)
      throw new WorkspaceError(400, 'Expected an empty JSON object');
    if (store.evals.isEvalSession(sessionId))
      throw new WorkspaceError(409, 'This is an evaluation session; it cannot be changed');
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
  /**
   * Deletes a session and, for a coordinator, its workers. Worktrees are checked first, then
   * discarded (their branches kept) and marked discarded, so a retry after a failure still works.
   */
  /**
   * Asks idle runner units of a session tree to exit, and waits a bounded time for them. A unit
   * still up after that keeps the delete refused; a shutdown it has not taken yet is withdrawn.
   */
  async function stopIdleUnits(sessionIds: string[]) {
    const units = store.idleLiveRuns(sessionIds);
    if (!units.length) return;
    for (const unit of units) {
      if (unit.status === 'created') store.abandonLiveRun(unit.runId, STOPPED_BEFORE_START);
      else agents.stopUnit(unit.runId);
    }
    const deadline = Date.now() + LIVE_STOP_MS;
    while (store.idleLiveRuns(sessionIds).length && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    const stillUp = store.idleLiveRuns(sessionIds);
    if (!stillUp.length) return;
    for (const unit of stillUp) store.withdrawLiveShutdown(unit.runId);
    throw new WorkspaceError(
      409,
      'This session is shutting down its runner. Try again when it has stopped.',
    );
  }
  /**
   * Deletes a session and, for a coordinator, its workers. The tree is claimed before anything
   * awaits, so no turn or background step starts in it while the delete runs. Refusals that do
   * not need a stop come first: a busy tree, then a dirty worktree. Only then are idle runner
   * units asked to exit. Worktrees are discarded (their branches kept) and marked, so a retry
   * after a failure still works.
   */
  app.post('/api/v1/sessions/:id/delete', async (c) => {
    const sessionId = c.req.param('id');
    const { force = false } = sessionDeleteInput.parse(input(c));
    const running = (id: string) => agents.running(id);
    const tree = store.sessionTree(sessionId);
    const release = agents.reserve(tree);
    try {
      store.sessionDeletion(sessionId, running, { runnerUnits: 'ignore' });
      if (orchestrator.busy(tree))
        throw new WorkspaceError(
          409,
          'Background work for this session is still running. Try again when it finishes.',
        );
      const active = tree.flatMap((id) => {
        const worktree = store.agent.session(id).worktree;
        return worktree?.status === 'active' ? [{ sessionId: id, worktree }] : [];
      });
      if (!force)
        for (const { worktree } of active)
          if (await worktrees.dirty(worktree))
            return c.json(
              {
                error: 'A worktree has uncommitted changes. Confirm to delete them.',
                code: 'worktree_dirty',
              },
              409,
            );
      await stopIdleUnits(tree);
      store.sessionDeletion(sessionId, running);
      for (const { sessionId: id, worktree } of active) {
        store.sessionDeletion(sessionId, running);
        await worktrees.discard(worktree, force);
        store.agent.markWorktreeDiscarded(id);
      }
      const deleted = store.deleteSession(sessionId, running);
      agents.forget(deleted);
      orchestrator.forget(deleted);
      // Best effort: the rows are gone, so a leftover scratch folder must not fail the delete.
      await Promise.all(
        deleted.map((id) =>
          rm(join(agents.scratchRoot, id), { recursive: true, force: true }).catch(() => {}),
        ),
      );
      return c.json({ deleted: true, sessionIds: deleted });
    } finally {
      release();
    }
  });
  /** Skills are read-only: the directory of the project, when it has one, is scanned too. */
  const skillScope = (c: Context<Env>) => {
    const { projectId, sessionId } = skillListQuery.parse({
      projectId: c.req.query('projectId'),
      sessionId: c.req.query('sessionId'),
    });
    if (projectId !== undefined && sessionId !== undefined)
      throw new WorkspaceError(400, 'Use projectId or sessionId, not both');
    return {
      environment: skillEnvironment,
      // A session's folder is derived here, from the session, never taken from the caller.
      projectDirectory:
        sessionId !== undefined
          ? agents.skillRoot(sessionId)
          : projectId === undefined
            ? null
            : store.project(projectId).path,
    };
  };
  app.get('/api/v1/skills', async (c) => c.json({ skills: await listSkills(skillScope(c)) }));
  app.get('/api/v1/skills/:id', async (c) => {
    const id = skillIdSchema.parse(c.req.param('id'));
    return c.json({ skill: await readSkillDetail({ ...skillScope(c), id }) });
  });
  app.get('/api/v1/agents', (c) => c.json({ agents: store.orchestration.listing() }));
  // The standing guidance for every coordinator: plain Markdown, edited here or by hand.
  app.get('/api/v1/coordinator-guidance', (c) => c.json(guidance.read()));
  app.post('/api/v1/coordinator-guidance', (c) => c.json(guidance.save(input(c))));
  app.get('/api/v1/agents/:id', (c) => c.json(library.get(c.req.param('id'))));
  app.post('/api/v1/agents', (c) => c.json(library.create(input(c)), 201));
  app.post('/api/v1/agents/:id', (c) => c.json(library.update(c.req.param('id'), input(c))));
  app.post('/api/v1/agents/:id/delete', (c) => {
    input(c);
    library.remove(c.req.param('id'));
    return c.json({ deleted: true });
  });
  app.get('/api/v1/projects/:id/memories', (c) =>
    c.json({ memories: store.orchestration.memories(store.project(c.req.param('id')).id) }),
  );
  app.post('/api/v1/projects/:id/memories', (c) => {
    const { body } = projectMemoryInput.parse(input(c));
    return c.json(
      store.orchestration.saveMemory(store.project(c.req.param('id')).id, null, body),
      201,
    );
  });
  /** Edits a note, or approves a proposal, possibly edited. */
  app.post('/api/v1/projects/:id/memories/:memoryId', (c) => {
    const { body } = projectMemoryInput.parse(input(c));
    return c.json(store.orchestration.saveMemory(c.req.param('id'), c.req.param('memoryId'), body));
  });
  /** Rejects a proposal or deletes a note. */
  app.post('/api/v1/projects/:id/memories/:memoryId/delete', (c) => {
    input(c);
    store.orchestration.deleteMemory(c.req.param('id'), c.req.param('memoryId'));
    return c.json({ deleted: true });
  });
  /** Rejects a pending proposal but keeps it, as a signal for the review pass. */
  app.post('/api/v1/projects/:id/memories/:memoryId/reject', (c) => {
    input(c);
    const rejected = store.orchestration.rejectMemory(c.req.param('id'), c.req.param('memoryId'));
    if (!rejected)
      throw new WorkspaceError(409, 'Only a proposal waiting for review can be rejected');
    return c.json({ rejected: true });
  });
  /** Review passes: an agent reads recent outcomes and proposes changes; nothing applies unseen. */
  app.post('/api/v1/projects/:id/review-passes', async (c) =>
    c.json({ pass: await orchestrator.review.start(c.req.param('id'), input(c)) }, 201),
  );
  app.get('/api/v1/projects/:id/review-passes', (c) =>
    c.json({ passes: orchestrator.review.passes(store.project(c.req.param('id')).id) }),
  );
  app.post('/api/v1/projects/:id/review-passes/:passId/cancel', (c) => {
    input(c);
    return c.json({ pass: orchestrator.review.cancel(c.req.param('id'), c.req.param('passId')) });
  });
  /** A decided proposal's gate runs are stopped: nobody is waiting for their verdict. */
  const decided = <T>(c: { req: { param: (name: string) => string } }, decide: () => T): T => {
    try {
      return decide();
    } finally {
      try {
        orchestrator.evals.stopGate(c.req.param('id'), c.req.param('proposalId'));
      } catch {
        /* No such proposal: the decision itself already said so. */
      }
    }
  };
  app.post('/api/v1/projects/:id/review-proposals/:proposalId/accept', (c) =>
    c.json({
      proposal: decided(c, () =>
        orchestrator.review.accept(
          c.req.param('id'),
          c.req.param('proposalId'),
          reviewDecisionInput.parse(input(c)),
          library,
        ),
      ),
    }),
  );
  app.post('/api/v1/projects/:id/review-proposals/:proposalId/reject', (c) => {
    input(c);
    decided(c, () => orchestrator.review.reject(c.req.param('id'), c.req.param('proposalId')));
    return c.json({ rejected: true });
  });
  /**
   * The eval suite: cases frozen from the project's own tasks. Capture, edits and Validate use
   * no model; Validate runs the case's check, so it needs the team permission Auto.
   */
  app.get('/api/v1/projects/:id/eval-cases', (c) =>
    c.json({ cases: orchestrator.evals.cases(store.project(c.req.param('id')).id) }),
  );
  app.post('/api/v1/projects/:id/eval-cases', async (c) =>
    c.json({ case: await orchestrator.evals.capture(c.req.param('id'), input(c)) }, 201),
  );
  app.post('/api/v1/projects/:id/eval-cases/:caseId', (c) =>
    c.json({
      case: orchestrator.evals.update(c.req.param('id'), c.req.param('caseId'), input(c)),
    }),
  );
  app.post('/api/v1/projects/:id/eval-cases/:caseId/status', (c) =>
    c.json({
      case: orchestrator.evals.setStatus(c.req.param('id'), c.req.param('caseId'), input(c)),
    }),
  );
  app.post('/api/v1/projects/:id/eval-cases/:caseId/validate', async (c) => {
    input(c);
    return c.json({
      case: await orchestrator.evals.validate(c.req.param('id'), c.req.param('caseId')),
    });
  });
  /**
   * Eval runs: the suite replayed in clean copies. A run needs the team permission Auto, starts
   * only when asked and is refused while another run or a review pass is going.
   */
  const evalProject = (c: Context<Env>) => store.project(c.req.param('id') as string).id;
  app.get('/api/v1/projects/:id/eval-runs', (c) =>
    c.json(orchestrator.evals.runList(evalProject(c))),
  );
  app.post('/api/v1/projects/:id/eval-runs/estimate', (c) =>
    c.json(orchestrator.evals.estimate(evalProject(c), input(c))),
  );
  app.post('/api/v1/projects/:id/eval-runs', (c) =>
    c.json({ run: orchestrator.evals.startRun(evalProject(c), input(c)) }, 201),
  );
  app.get('/api/v1/projects/:id/eval-runs/:runId', (c) =>
    c.json(orchestrator.evals.runView(evalProject(c), c.req.param('runId') as string)),
  );
  app.get('/api/v1/projects/:id/eval-runs/:runId/trials/:trialId', (c) =>
    c.json({
      trial: orchestrator.evals.trialView(
        evalProject(c),
        c.req.param('runId') as string,
        c.req.param('trialId') as string,
      ),
    }),
  );
  app.post('/api/v1/projects/:id/eval-runs/:runId/stop', (c) => {
    input(c);
    return c.json({
      run: orchestrator.evals.stopRun(evalProject(c), c.req.param('runId') as string),
    });
  });
  app.post('/api/v1/projects/:id/eval-runs/:runId/resume', (c) => {
    input(c);
    return c.json({
      run: orchestrator.evals.resumeRun(evalProject(c), c.req.param('runId') as string),
    });
  });
  app.post('/api/v1/projects/:id/eval-runs/:runId/delete', async (c) => {
    input(c);
    await orchestrator.evals.deleteRun(evalProject(c), c.req.param('runId') as string);
    return c.json({ deleted: true });
  });
  /** The gate: an agent proposal run against the suite, baseline then candidate. */
  app.get('/api/v1/projects/:id/review-proposals/:proposalId/gate', (c) =>
    c.json({
      gate: orchestrator.evals.gateState(evalProject(c), c.req.param('proposalId') as string),
    }),
  );
  app.post('/api/v1/projects/:id/review-proposals/:proposalId/evaluate/estimate', (c) =>
    c.json(
      orchestrator.evals.gateEstimate(
        evalProject(c),
        c.req.param('proposalId') as string,
        input(c),
      ),
    ),
  );
  app.post('/api/v1/projects/:id/review-proposals/:proposalId/evaluate', (c) =>
    c.json(
      {
        gate: orchestrator.evals.startGate(
          evalProject(c),
          c.req.param('proposalId') as string,
          input(c),
        ),
      },
      201,
    ),
  );
  /**
   * What the project's sessions achieved. Sessions whose integration branch is not yet known
   * to be merged are checked first, read-only, against the project's HEAD.
   */
  app.get('/api/v1/projects/:id/outcomes', async (c) => {
    const project = store.project(c.req.param('id'));
    const repository = project.path;
    // The newest few only, and none checked in the last minute, so a busy page stays cheap.
    const recheckBefore = new Date(Date.now() - MERGE_RECHECK_MS).toISOString();
    for (const session of repository
      ? store.orchestration.unmergedSessions(project.id, MERGE_CHECKS, recheckBefore)
      : []) {
      const id = session.coordinatorSessionId;
      try {
        let head = session.integrationHead;
        const worktree = store.agent.session(id).worktree;
        // The head moves while the session works, so read it while the worktree is there.
        if (worktree?.status === 'active') {
          const current = await worktrees.head(worktree);
          if (current !== worktree.baseRevision && current !== head) {
            // Viewing outcomes is not new activity for the review schedule.
            store.orchestration.recordIntegrationHead(id, current, true);
            head = current;
          }
        }
        store.orchestration.recordMergeCheck(
          id,
          !!head && (await worktrees.isAncestor(repository as string, head, 'HEAD')),
        );
      } catch {
        // Git cannot answer (a moved project, a pruned commit): leave the flag as it was, and
        // try again after the pause.
        store.orchestration.recordMergeCheck(id, false);
      }
    }
    return c.json({
      tasks: store.orchestration.taskOutcomes(project.id, 50),
      sessions: store.orchestration.sessionOutcomes(project.id, 20),
      agents: store.orchestration.agentOutcomes(project.id),
    } satisfies ProjectOutcomes);
  });
  app.get('/api/v1/agent-teams', (c) => c.json({ teams: store.orchestration.teams() }));
  app.get('/api/v1/agent-teams/:id', (c) => c.json(store.orchestration.team(c.req.param('id'))));
  app.post('/api/v1/agent-teams', (c) => c.json(store.orchestration.saveTeam(null, input(c)), 201));
  app.post('/api/v1/agent-teams/:id', (c) =>
    c.json(store.orchestration.saveTeam(c.req.param('id'), input(c))),
  );
  app.post('/api/v1/agent-teams/:id/delete', (c) => {
    input(c);
    store.orchestration.deleteTeam(c.req.param('id'));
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
