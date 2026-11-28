import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '@ai-workspace/db';
import { serve } from '@hono/node-server';
import { createAgentHost } from './agent.js';
import { createAgentLibrary } from './agents.js';
import { chatProviderFromEnv } from './chat.js';
import { createCoordinatorGuidance } from './coordinator-guidance.js';
import { createApp } from './index.js';
import { createLibraryEngine } from './library.js';
import { createMailEngine } from './mail.js';
import { createOrchestrator } from './orchestrator.js';
import { createWorktrees } from './worktrees.js';

const port = Number(process.env.PORT ?? 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
process.umask(0o077);
const chatProvider = chatProviderFromEnv(process.env);
const dataDirectory = join(
  process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'),
  'ai-workspace',
);
let filename = process.env.AI_WORKSPACE_DB;
if (!filename) {
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  filename = join(dataDirectory, 'workspace.sqlite');
}
const store = new Store(filename);
store.chat.recover();
store.agent.recover();
store.orchestration.recover();
// Sessions in projects without a directory work in a private per-session scratch folder.
// Turns run in runner units only when asked and a supervisor can start them.
const liveHost =
  process.env.AI_WORKSPACE_LIVE_HOST === 'runner' && process.env.AI_WORKSPACE_SUPERVISOR_TOKEN
    ? 'runner'
    : 'engine';
const agentHost = createAgentHost({
  store,
  scratchRoot: join(dataDirectory, 'agent-scratch'),
  liveHost,
});
const worktrees = createWorktrees(join(dataDirectory, 'worktrees'));
// One Markdown file per agent, next to the database.
const agentLibrary = createAgentLibrary({ store, directory: join(dirname(filename), 'agents') });
agentLibrary.init();
// One plain Markdown file of standing guidance for every coordinator, next to the agents folder.
const coordinatorGuidance = createCoordinatorGuidance(join(dirname(filename), 'coordinator.md'));
const orchestrator = createOrchestrator({
  store,
  host: agentHost,
  worktrees,
  coordinatorGuidance,
});
const mail = createMailEngine({ store, chatProvider });
const writing = createLibraryEngine({ store });
const app = createApp({
  supervisorToken: process.env.AI_WORKSPACE_SUPERVISOR_TOKEN,
  chatProvider,
  store,
  agentHost,
  worktrees,
  agentLibrary,
  orchestrator,
  coordinatorGuidance,
  mail,
  writing,
  webDist:
    process.env.AI_WORKSPACE_WEB_DIST ??
    fileURLToPath(new URL('../../../apps/web/dist', import.meta.url)),
  origin: process.env.AI_WORKSPACE_ORIGIN ?? `http://127.0.0.1:${port}`,
  allowViteOrigins: process.env.NODE_ENV !== 'production',
});
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
// Workers in runner units may have finished while the engine was down.
orchestrator.resume();
// Trial copies left by an engine restart are not used again.
void orchestrator.evals.cleanup();
// Opt-in nightly review passes: the first check is an hour from now, not at boot.
orchestrator.startReviewSchedule();
// Linked mail accounts sync in the background and watch their inboxes.
mail.start();
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    server.close(() => {
      orchestrator.close();
      agentLibrary.close();
      mail.stop();
      writing.close();
      void agentHost.close().finally(() => {
        store.close();
        process.exit(0);
      });
    });
    if ('closeAllConnections' in server) server.closeAllConnections();
  });
