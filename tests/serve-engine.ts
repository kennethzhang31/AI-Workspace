import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeChatProvider } from './fake-chat-provider.js';

// Exercise the real engine entrypoint with an isolated, disposable database.
const directory = mkdtempSync(join(tmpdir(), 'ai-workspace-e2e-'));
const fake = await startFakeChatProvider();
const child = spawn(process.execPath, ['--import', 'tsx', 'packages/engine/src/main.ts'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    DISPLAY: '',
    WAYLAND_DISPLAY: '',
    AI_WORKSPACE_DB: join(directory, 'workspace.sqlite'),
    AI_WORKSPACE_CHAT_BASE_URL: fake.baseUrl,
    AI_WORKSPACE_CHAT_API_KEY: 'fake-test-only',
    AI_WORKSPACE_CHAT_MODELS: 'fake-model,fake-other',
  },
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code) => {
  fake.server.closeAllConnections();
  fake.server.close();
  rmSync(directory, { recursive: true, force: true });
  process.exit(code ?? 0);
});
