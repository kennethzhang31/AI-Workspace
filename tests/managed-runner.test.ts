import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Store } from '../packages/db/src/index.js';
import { createApp } from '../packages/engine/src/index.js';
import { readHostFile, runHost } from '../packages/runner/src/host.js';
import type { startCodexTurn } from '../packages/runtimes/src/index.js';
import { CodexRuntimeError } from '../packages/runtimes/src/index.js';

let root: string, directory: string, store: Store, runId: string, invocationId: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'aiws-host-'));
  store = new Store(join(root, 'main.sqlite'));
  const project = await store.createProject({
    name: 'Text runtime',
    instructions: 'Saved instructions',
  });
  const session = store.createSession({ projectId: project.id, title: 'Task' });
  runId = store.createManagedRun({ sessionId: session.id, prompt: 'Only text' }).id;
  const job = store.listManagedJobs()[0];
  if (!job) throw new Error('Expected job');
  invocationId = 'a'.repeat(32);
  const credential = store.registerManagedRunner(runId, {
    incarnationId: job.incarnationId,
    unitName: job.unitName,
    invocationId,
  });
  directory = join(root, job.incarnationId);
  await mkdir(directory, { mode: 0o700 });
  await writeFile(
    join(directory, 'task.json'),
    JSON.stringify({
      runId,
      incarnationId: job.incarnationId,
      prompt: job.prompt,
      instructions: job.instructions,
      engineUrl: 'http://127.0.0.1:3001',
    }),
    { mode: 0o600 },
  );
  await writeFile(
    join(directory, 'credential.json'),
    JSON.stringify({ ...credential, invocationId }),
    { mode: 0o600 },
  );
  const app = createApp({ store });
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => app.request(input, init));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  store.close();
  const { rm } = await import('node:fs/promises');
  await rm(root, { recursive: true, force: true });
});
const result = {
  status: 'completed' as const,
  threadId: 'thread',
  turnId: 'turn',
  model: 'model',
  text: '',
};

it('persists streamed plain text and completes via the scoped runner protocol', async () => {
  const runTurn: typeof startCodexTurn = async (options) => {
    expect(options.cwd).toBe(join(directory, 'scratch'));
    expect(options.prompt).toContain('Saved instructions');
    expect(options.prompt).toContain('Only text');
    await options.onText?.('<script>plain text</script>');
    return result;
  };
  await runHost({ directory, invocationId, runTurn });
  expect(store.state().runs.find((run) => run.id === runId)?.status).toBe('completed');
  const progress = store.state().activity.find((event) => event.type === 'runner.progress');
  expect(progress?.data.data).toEqual({ text: '<script>plain text</script>' });
  expect(JSON.stringify(store.state())).not.toContain('aw_runner_');
  await expect(runHost({ directory, invocationId, runTurn })).rejects.toThrow();
});
it('confirms Stop only after the runtime has terminated', async () => {
  let terminated = false;
  const runTurn: typeof startCodexTurn = async (options) => {
    store.cancelRun(runId);
    await writeFile(join(directory, 'stop.json'), '{}', { mode: 0o600 });
    expect(store.state().runs[0]?.status).toBe('cancelPending');
    await new Promise<void>((resolve) =>
      options.signal?.addEventListener('abort', () => resolve(), { once: true }),
    );
    expect(store.state().runs[0]?.status).toBe('cancelPending');
    terminated = true;
    return { ...result, status: 'interrupted' };
  };
  await runHost({ directory, invocationId, runTurn });
  expect(terminated).toBe(true);
  expect(store.state().runs[0]?.status).toBe('cancelled');
});
it('queues output during an engine outage without replaying the turn', async () => {
  const fetcher = globalThis.fetch;
  let offline = true;
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    if (offline) throw new Error('offline');
    return fetcher(...args);
  });
  let calls = 0;
  const runTurn: typeof startCodexTurn = async (options) => {
    calls++;
    await options.onText?.('Saved offline output');
    return result;
  };
  const pending = runHost({ directory, invocationId, runTurn });
  await delay(300);
  expect(store.state().runs[0]?.status).toBe('running');
  offline = false;
  await pending;
  expect(calls).toBe(1);
  expect(store.state().runs[0]?.status).toBe('completed');
  expect(JSON.stringify(store.state())).toContain('Saved offline output');
});
it('rejects wrong invocation, permissive descriptors and symlinks before a model turn', async () => {
  const runTurn = vi.fn<typeof startCodexTurn>();
  await expect(runHost({ directory, invocationId: 'b'.repeat(32), runTurn })).rejects.toThrow();
  expect(runTurn).not.toHaveBeenCalled();
  await chmod(join(directory, 'task.json'), 0o644);
  await expect(readHostFile(directory, 'task.json')).rejects.toThrow();
  const target = join(root, randomUUID());
  await writeFile(target, '{}', { mode: 0o600 });
  await symlink(target, join(directory, 'linked.json'));
  await expect(readHostFile(directory, 'linked.json')).rejects.toThrow();
});
it('keeps uncertain runtime termination pending rather than confirming Stop', async () => {
  const runTurn: typeof startCodexTurn = async (options) => {
    store.cancelRun(runId);
    await writeFile(join(directory, 'stop.json'), '{}', { mode: 0o600 });
    await new Promise<void>((resolve) =>
      options.signal?.addEventListener('abort', () => resolve(), { once: true }),
    );
    throw new CodexRuntimeError('termination');
  };
  await expect(runHost({ directory, invocationId, runTurn })).rejects.toThrow('termination');
  expect(store.state().runs[0]?.status).toBe('cancelPending');
  expect(
    store.state().activity.some((event) => event.type === 'runner.cancellationConfirmed'),
  ).toBe(false);
});
it('confirms a Stop racing the completed receipt after the runtime has exited', async () => {
  const fetcher = globalThis.fetch;
  let raced = false;
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    if (body?.event?.kind === 'completed' && !raced) {
      raced = true;
      store.cancelRun(runId);
    }
    return fetcher(input, init);
  });
  await runHost({ directory, invocationId, runTurn: async () => result });
  expect(raced).toBe(true);
  expect(store.state().runs[0]?.status).toBe('cancelled');
  expect(store.state().activity.some((event) => event.type === 'run.cancellationRace')).toBe(true);
});
it('splits one large escaped Unicode output callback into bounded durable events', async () => {
  const output = '\u0001雪😀'.repeat(3000);
  await runHost({
    directory,
    invocationId,
    runTurn: async (options) => {
      await options.onText?.(output);
      return result;
    },
  });
  const chunks = store
    .state()
    .activity.filter((event) => event.type === 'runner.progress')
    .map((event) => {
      expect(Buffer.byteLength(JSON.stringify(event.data))).toBeLessThan(16 * 1024);
      return (event.data.data as { text: string }).text;
    });
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.join('')).toBe(output);
  expect(store.state().runs[0]?.status).toBe('completed');
});
