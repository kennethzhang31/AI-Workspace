import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '@ai-workspace/db';
import { expect, it, vi } from 'vitest';
import { type ChatProvider, providerReply } from '../src/chat.js';

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
async function reply(config: ChatProvider) {
  for await (const _text of providerReply(
    config,
    'fake-model',
    [{ role: 'user', content: 'Test' }],
    new AbortController(),
  )) {
  }
}
it('native fetch rejects a loopback redirect without forwarding credentials or requesting the target', async () => {
  let targetRequests = 0,
    sourceRequests = 0;
  const target = createServer((_req, res) => {
    targetRequests++;
    res.end('unexpected');
  });
  const targetUrl = await listen(target);
  const source = createServer((req, res) => {
    sourceRequests++;
    expect(req.headers.authorization).toBe('Bearer fake-native-only');
    res.writeHead(307, { Location: `${targetUrl}/target` }).end();
  });
  const baseUrl = await listen(source);
  try {
    await expect(
      reply({ baseUrl, apiKey: 'fake-native-only', models: ['fake-model'], totalMs: 1000 }),
    ).rejects.toThrow('provider_protocol');
    expect(sourceRequests).toBe(1);
    expect(targetRequests).toBe(0);
  } finally {
    await close(source);
    await close(target);
  }
});
it('native fetch aborts a provider that never sends response headers within the deadline', async () => {
  let arrived = false,
    disconnected = false;
  const server = createServer((_req, res) => {
    arrived = true;
    res.once('close', () => {
      disconnected = true;
    });
  });
  const baseUrl = await listen(server);
  try {
    await expect(
      reply({
        baseUrl,
        apiKey: 'fake-native-only',
        models: ['fake-model'],
        idleMs: 1000,
        totalMs: 200,
      }),
    ).rejects.toThrow('provider_timeout');
    expect(arrived).toBe(true);
    await vi.waitFor(() => expect(disconnected).toBe(true));
  } finally {
    await close(server);
  }
});
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Test engine shutdown timed out'));
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}
it('the real entrypoint recovers a seeded partial response once without contacting its configured provider', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-main-recovery-'));
  const filename = join(directory, 'db.sqlite');
  const seeded = new Store(filename);
  const chat = seeded.chat.create({ modelId: 'fake-model' }, ['fake-model']);
  const attempt = seeded.chat.begin(chat.id, { content: 'Do not replay', modelId: 'fake-model' }, [
    'fake-model',
  ]);
  seeded.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Committed partial reply');
  const before = seeded.chat.get(chat.id);
  seeded.close();
  let providerCalls = 0;
  const provider = createServer((_req, res) => {
    providerCalls++;
    res.writeHead(500).end();
  });
  const baseUrl = await listen(provider);
  const lease = createServer();
  const engineUrl = await listen(lease);
  await close(lease);
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('../src/main.ts', import.meta.url))],
    {
      stdio: 'ignore',
      env: {
        ...process.env,
        PORT: new URL(engineUrl).port,
        AI_WORKSPACE_ORIGIN: engineUrl,
        AI_WORKSPACE_DB: filename,
        AI_WORKSPACE_CHAT_BASE_URL: baseUrl,
        AI_WORKSPACE_CHAT_API_KEY: 'fake-native-only',
        AI_WORKSPACE_CHAT_MODELS: 'fake-model',
      },
    },
  );
  try {
    await vi.waitFor(
      async () => {
        expect(child.exitCode).toBeNull();
        const response = await fetch(`${engineUrl}/health`, { signal: AbortSignal.timeout(300) });
        expect(response.ok).toBe(true);
      },
      { timeout: 8000, interval: 50 },
    );
    const result = await fetch(`${engineUrl}/api/v1/chat/conversations/${chat.id}`, {
      signal: AbortSignal.timeout(1000),
    });
    const transcript = await result.json();
    expect(transcript.messages).toHaveLength(2);
    expect(transcript.messages[0]).toEqual(before.messages[0]);
    expect(transcript.messages[1]).toMatchObject({
      id: attempt.assistantMessage.id,
      content: 'Committed partial reply',
      status: 'interrupted',
      errorCode: 'engine_restarted',
    });
    expect(transcript.conversation).toMatchObject({ id: chat.id, activeResponseId: null });
    expect(providerCalls).toBe(0);
    await stop(child);
    const reopened = new Store(filename);
    try {
      expect(reopened.chat.get(chat.id)).toEqual(transcript);
    } finally {
      reopened.close();
    }
  } finally {
    await stop(child);
    await close(provider);
    await rm(directory, { recursive: true, force: true });
  }
}, 12_000);
