import { mkdtemp, rm } from 'node:fs/promises';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import { serve } from '@hono/node-server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';

let directory: string;
let store: Store;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'directory-api-'));
  store = new Store(join(directory, 'state.sqlite'));
  app = createApp({ store });
});
afterEach(async () => {
  store.close();
  await rm(directory, { recursive: true, force: true });
});

it('propagates a real HTTP disconnect to the chooser request', async () => {
  let started = false;
  let aborted = false;
  app = createApp({
    store,
    nativeDirectoryPicker: async (_path, signal) => {
      started = true;
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            resolve();
          },
          { once: true },
        ),
      );
      return { status: 'cancelled' };
    },
  });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  try {
    await vi.waitFor(() => expect(server.address()).not.toBeNull());
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server port');
    const controller = new AbortController();
    const pending = fetch(`http://127.0.0.1:${address.port}/api/v1/directories/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: controller.signal,
    }).catch(() => undefined);
    await vi.waitFor(() => expect(started).toBe(true));
    controller.abort();
    await pending;
    await vi.waitFor(() => expect(aborted).toBe(true));
  } finally {
    if (server instanceof Server) server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('native selection is POST-only with strict body, host, origin and size protections', async () => {
  const picker = vi.fn(async () => ({ status: 'cancelled' as const }));
  app = createApp({ store, nativeDirectoryPicker: picker });
  const post = (body: unknown, headers = {}) =>
    app.request('/api/v1/directories/select', {
      method: 'POST',
      headers: { Host: 'localhost', 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  for (const body of [
    null,
    [],
    { command: 'ls' },
    { env: {} },
    { path: 42 },
    { path: '' },
    { path: 'relative' },
    { path: '/a\0' },
    { path: `/${'a'.repeat(4096)}` },
  ])
    expect((await post(body)).status).toBe(400);
  for (const headers of [
    { Host: 'evil.test' },
    { Origin: 'null' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { Authorization: 'Bearer x' },
  ])
    expect((await post({}, headers)).status).toBe(401);
  expect((await post({}, { 'Content-Length': '99999999' })).status).toBe(413);
  expect(
    (await app.request('/api/v1/directories/select', { headers: { Host: 'localhost' } })).status,
  ).toBe(404);
  expect(
    (await app.request('/api/v1/directories?path=/', { headers: { Host: 'localhost' } })).status,
  ).toBe(404);
  expect(picker).not.toHaveBeenCalled();
  expect(await (await post({ path: directory })).json()).toEqual({ status: 'cancelled' });
  expect(picker).toHaveBeenCalledWith(directory, expect.any(AbortSignal));
});

it('opens only the stored project directory, never a path from the request', async () => {
  const opener = vi.fn(async () => ({ status: 'opened' as const }));
  app = createApp({ store, folderOpener: opener });
  const post = (path: string, body: unknown = {}) =>
    app.request(path, {
      method: 'POST',
      headers: { Host: 'localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const project = await store.createProject({ name: 'Folder', path: directory });
  const container = await store.createProject({ name: 'No folder' });
  const opened = await post(`/api/v1/projects/${project.id}/open-directory`, { path: '/etc' });
  expect(opened.status).toBe(200);
  expect(opener).toHaveBeenCalledExactlyOnceWith(directory);
  expect((await post(`/api/v1/projects/${container.id}/open-directory`)).status).toBe(409);
  expect(
    (
      await app.request(`/api/v1/projects/${project.id}/open-directory`, {
        method: 'POST',
        body: '{}',
      })
    ).status,
  ).toBe(401);
  expect(opener).toHaveBeenCalledOnce();
});
