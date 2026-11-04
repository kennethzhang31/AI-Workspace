import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import type { Run } from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';

describe('HTTP boundary', () => {
  let directory: string;
  let store: Store;
  let app: ReturnType<typeof createApp>;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-http-'));
    store = new Store(join(directory, 'state.sqlite'));
    app = createApp({ store, allowViteOrigins: true, pollIntervalMs: 5 });
  });
  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
    return app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Host: 'localhost',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function setup(internal = false) {
    const project = (await (
      await request('/api/v1/projects', { name: 'Project', path: directory })
    ).json()) as { id: string };
    const session = (await (
      await request('/api/v1/sessions', { projectId: project.id, title: 'Session' })
    ).json()) as { id: string };
    if (internal) return store.createRun({ sessionId: session.id, runtime: 'codex' });
    const response = await request('/api/v1/runs', { sessionId: session.id, runtime: 'codex' });
    expect(response.status).toBe(201);
    return (await response.json()) as Run;
  }
  it('allows local API access without authentication and exposes no internal runner routes', async () => {
    expect(await (await app.request('/health')).json()).toEqual({ status: 'ok' });
    expect((await request('/api/v1/state')).status).toBe(200);
    expect((await request('/api/v1/internal/events', {})).status).toBe(404);
    expect((await request('/api/v1/runners/register', {})).status).toBe(404);
  });
  it('rejects hostile Origins and Host spoofing, permits only configured browser origins without CORS', async () => {
    for (const origin of ['null', 'https://evil.example', 'http://localhost:9999']) {
      expect((await request('/api/v1/state', undefined, { Origin: origin })).status).toBe(401);
    }
    for (const origin of [
      'http://127.0.0.1:3001',
      'http://127.0.0.1:5173',
      'http://localhost:5173',
    ]) {
      const response = await request('/api/v1/state', undefined, { Origin: origin });
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }
    for (const origin of [
      'https://workspace.example',
      'null',
      'http://127.0.0.1.evil:3001',
      'http://user@localhost:3001',
    ])
      expect(() => createApp({ store, origin })).toThrow();
    const production = createApp({ store, origin: 'http://127.0.0.1:3001' });
    expect(
      (
        await production.request('/api/v1/state', {
          headers: { Host: 'localhost', Origin: 'http://localhost:5173' },
        })
      ).status,
    ).toBe(401);
  });
  it('rejects DNS rebinding, malformed authorities and cross-site requests without trusting proxy headers', async () => {
    for (const host of [
      'evil.example',
      'localhost.evil',
      '127.0.0.1.evil',
      'user@localhost',
      'localhost:0',
      'localhost:65536',
      'localhost:abc',
      'localhost:80:90',
      'localhost.',
      '127.1',
      '[::ffff:127.0.0.1]',
      'localhost,evil.example',
      '',
    ]) {
      expect(
        (
          await request('/api/v1/state', undefined, {
            Host: host,
            Forwarded: 'host=localhost',
            'X-Forwarded-Host': 'localhost',
          })
        ).status,
      ).toBe(401);
    }
    for (const host of ['127.0.0.1:3001', 'localhost:5173', '[::1]:65535', 'localhost']) {
      const response = await app.request(`http://${host}/api/v1/state`, {
        headers: { Host: host },
      });
      expect(response.status).toBe(200);
    }
    expect(
      (await request('/api/v1/state', undefined, { 'Sec-Fetch-Site': 'cross-site' })).status,
    ).toBe(401);
    expect(
      (
        await request('/api/v1/state', undefined, {
          Origin: 'http://127.0.0.1:3001',
          'Sec-Fetch-Site': 'cross-site',
        })
      ).status,
    ).toBe(401);
    expect(
      (await request('/api/v1/state', undefined, { 'Sec-Fetch-Site': 'same-origin' })).status,
    ).toBe(200);
    expect(
      (await app.request('http://evil.example/api/v1/state', { headers: { Host: 'localhost' } }))
        .status,
    ).toBe(401);
  });
  it('bounds both declared and chunked bodies and returns JSON validation errors', async () => {
    const headers = { Host: 'localhost', 'Content-Type': 'application/json' };
    expect(
      (
        await app.request('/api/v1/projects', {
          method: 'POST',
          headers: { ...headers, 'Content-Length': '70000' },
          body: '{}',
        })
      ).status,
    ).toBe(413);
    expect(
      (await request('/api/v1/projects', { name: 'x'.repeat(70000), path: directory })).status,
    ).toBe(413);
    const chunks = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(40000));
        controller.enqueue(new Uint8Array(40000));
        controller.close();
      },
    });
    const raw = new Request('http://localhost/api/v1/projects', {
      method: 'POST',
      headers,
      body: chunks,
      duplex: 'half',
    } as RequestInit);
    expect((await app.fetch(raw)).status).toBe(413);
    for (const body of ['{', '{}', '{"name":"x","path":"relative"}']) {
      const response = await app.request('/api/v1/projects', { method: 'POST', headers, body });
      expect(response.status).toBe(400);
      expect(await response.json()).toHaveProperty('error');
    }
    expect(
      (
        await app.request('/api/v1/projects', {
          method: 'POST',
          headers: { Host: 'localhost' },
          body: '{}',
        })
      ).status,
    ).toBe(400);
  });
  it('persists the frontend contract across engine restart with explicit cancellation', async () => {
    const run = await setup();
    expect(run).toMatchObject({ status: 'runtimeUnavailable', incarnationId: null });
    const state = await (await request('/api/v1/state')).json();
    store.close();
    store = new Store(join(directory, 'state.sqlite'));
    app = createApp({ store });
    expect(await (await request('/api/v1/state')).json()).toEqual(state);
    expect((await request(`/api/v1/runs/${run.id}/cancel`, {})).status).toBe(409);
    const second = await request('/api/v1/runs', { sessionId: run.sessionId, runtime: 'claude' });
    expect(second.status).toBe(201);
    expect(await second.json()).toMatchObject({ status: 'runtimeUnavailable' });
    expect(
      (
        await request('/api/v1/sessions', {
          projectId: '00000000-0000-4000-8000-000000000000',
          title: 'Missing',
        })
      ).status,
    ).toBe(404);
  });
  it('creates directory-free containers and updates bounded settings through the authenticated boundary', async () => {
    const created = await request('/api/v1/projects', {
      name: 'Container',
      instructions: 'Private instructions',
    });
    expect(created.status).toBe(201);
    const project = (await created.json()) as { id: string };
    const path = `/api/v1/projects/${project.id}/settings`;
    expect((await app.request(path, { method: 'POST', body: '{}' })).status).toBe(401);
    expect(
      (await request(path, { instructions: '' }, { Origin: 'https://evil.example' })).status,
    ).toBe(401);
    expect(
      await (await request(path, { path: directory, instructions: 'Exact\ntext' })).json(),
    ).toMatchObject({ path: directory, instructions: 'Exact\ntext' });
    const before = store.state();
    for (const input of [
      { instructions: 'x'.repeat(8001) },
      { path: '.', instructions: '' },
      { path: directory, instructions: '', tools: true },
      {},
    ])
      expect((await request(path, input)).status).toBe(400);
    const forbidden = await app.request(path, {
      method: 'POST',
      headers: { Host: 'localhost', 'Content-Type': 'application/json' },
      body: '{"instructions":"","__proto__":{}}',
    });
    expect(forbidden.status).toBe(400);
    expect((await request(path, { instructions: 'x'.repeat(70000) })).status).toBe(413);
    expect(store.state()).toEqual(before);
    expect(await (await request(path, { path: null, instructions: '' })).json()).toMatchObject({
      path: null,
      instructions: '',
    });
    expect(store.state().runs).toEqual([]);
    expect(JSON.stringify(store.state().activity)).not.toContain('Private instructions');
  });
  it('reads and saves workstation appearance through the authenticated boundary', async () => {
    const path = '/api/v1/settings/appearance';
    expect(await (await request(path)).json()).toEqual({ theme: 'zen', mode: 'system' });
    expect((await app.request(path, { method: 'POST', body: '{}' })).status).toBe(401);
    for (const input of [{ theme: 'neon', mode: 'dark' }, { theme: 'warm' }, {}])
      expect((await request(path, input)).status).toBe(400);
    expect(await (await request(path, { theme: 'warm', mode: 'dark' })).json()).toEqual({
      theme: 'zen',
      mode: 'dark',
    });
    expect(await (await request(path, { theme: 'editorial', mode: 'light' })).json()).toEqual({
      theme: 'editorial',
      mode: 'light',
    });
    expect(await (await request(path)).json()).toEqual({ theme: 'editorial', mode: 'light' });
  });
  it('reports durable storage failures as unavailable without leaking database details', async () => {
    const spy = vi.spyOn(store, 'state').mockImplementation(() => {
      throw Object.assign(new Error('private database path'), { code: 'SQLITE_FULL' });
    });
    try {
      const response = await request('/api/v1/state');
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'Storage unavailable' });
    } finally {
      spy.mockRestore();
    }
  });
  it('cancels unlaunched internal attempts locally but keeps running cancellation pending', async () => {
    const unlaunched = await setup(true);
    expect(await (await request(`/api/v1/runs/${unlaunched.id}/cancel`, {})).json()).toMatchObject({
      status: 'cancelled',
    });
    const running = store.createRun({ sessionId: unlaunched.sessionId, runtime: 'claude' });
    store.registerIncarnation(running.id);
    const response = await request(`/api/v1/runs/${running.id}/cancel`, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'cancelPending' });
    expect(
      (await request('/api/v1/runs', { sessionId: running.sessionId, runtime: 'claude' })).status,
    ).toBe(409);
  });
  it('rejects forbidden JSON keys at root and nested array objects before persistence', async () => {
    const before = store.state();
    for (const extra of ['"__proto__":{}', '"extra":{"items":[{"__proto__":null}]}']) {
      const response = await app.request('/api/v1/projects', {
        method: 'POST',
        headers: { Host: 'localhost', 'Content-Type': 'application/json' },
        body: `{"name":"Project","path":${JSON.stringify(directory)},${extra}}`,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Forbidden JSON key: __proto__' });
    }
    expect(store.state()).toEqual(before);
  });
  it('accepts only exact human approval decisions and replays durable SSE by cursor', async () => {
    const run = await setup(true);
    const registered = store.registerIncarnation(run.id);
    const incarnationId = registered.incarnationId;
    assert(incarnationId);
    const approval = store.createApproval({
      runId: run.id,
      incarnationId,
      requestId: 'http-request-1',
      operation: { tool: 'write', content: 'exact' },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    });
    const decision = {
      runId: run.id,
      incarnationId,
      fingerprint: approval.fingerprint,
      decision: 'approve',
    };
    expect(
      (
        await request(`/api/v1/approvals/${approval.id}/decision`, {
          ...decision,
          fingerprint: 'wrong',
        })
      ).status,
    ).toBe(409);
    expect((await request(`/api/v1/approvals/${approval.id}/decision`, decision)).status).toBe(200);
    const activities = store.state().activity;
    const previous = activities.at(-2);
    const last = activities.at(-1);
    assert(previous && last);
    const cursor = previous.id;
    const controller = new AbortController();
    const response = await app.request('/api/v1/events', {
      headers: { Host: 'localhost', 'Last-Event-ID': String(cursor) },
      signal: controller.signal,
    });
    expect(response.headers.get('Content-Type')).toContain('text/event-stream');
    assert(response.body);
    const reader = response.body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain(`id: ${last.id}`);
    controller.abort();
    await reader.cancel();
    expect((await request('/api/v1/events', undefined, { 'Last-Event-ID': '-1' })).status).toBe(
      400,
    );
  });
});
