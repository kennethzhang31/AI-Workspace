import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import { MAX_BODY_BYTES, type RunnerScope } from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';

describe('runner HTTP role boundary', () => {
  const unrelatedCredential = 'unrelated-credential-with-no-runner-authority';
  let directory: string;
  let store: Store;
  let app: ReturnType<typeof createApp>;
  let scope: RunnerScope;
  let token: string;
  let clock: Date;
  const expiresAt = '2026-10-24T13:00:00.000Z';
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-runner-http-'));
    clock = new Date('2026-10-24T12:00:00.000Z');
    store = new Store(join(directory, 'state.sqlite'), () => clock);
    const project = await store.createProject({ name: 'Runner', path: directory });
    const session = store.createSession({ projectId: project.id, title: 'Runner' });
    const run = store.createRun({ sessionId: session.id, runtime: 'claude' });
    scope = { runId: run.id, incarnationId: randomUUID() };
    store.registerIncarnation(scope.runId, scope.incarnationId);
    token = store.provisionRunnerCredential({ ...scope, expiresAt }).token;
    app = createApp({ store });
  });
  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  function event(sequence = 1, kind = 'progress') {
    return { ...scope, sequence, type: 'event', event: { kind, data: {} } };
  }
  function approval() {
    return {
      ...scope,
      sequence: 1,
      type: 'approvalRequested',
      request: {
        requestId: 'request/with ?#% 雪',
        operation: { tool: 'write' },
        expiresAt,
      },
    };
  }
  function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
    return app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Host: 'localhost',
        ...(path.startsWith('/runner/') ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  it('consumes only with scoped runner authority and strict bounded input, then returns 409', async () => {
    store.ingestRunnerMessage(approval());
    const stored = store.state().approvals[0];
    if (!stored) throw new Error('Expected approval');
    store.decideApproval(stored.id, {
      ...scope,
      fingerprint: stored.fingerprint,
      decision: 'approve',
    });
    const input = { requestId: stored.requestId, fingerprint: stored.fingerprint };
    const path = '/runner/v1/approvals/consume';
    const before = store.state();
    for (const Authorization of ['', `Bearer ${unrelatedCredential}`, 'Bearer unknown'])
      expect((await request(path, input, { Authorization })).status).toBe(401);
    for (const Origin of ['', 'null', 'http://127.0.0.1:3001'])
      expect((await request(path, input, { Origin })).status).toBe(401);
    for (const extra of [
      { runId: scope.runId },
      { incarnationId: scope.incarnationId },
      { extra: true },
    ])
      expect((await request(path, { ...input, ...extra })).status).toBe(400);
    for (const body of [
      '{',
      JSON.stringify(input).replace('{', '{"__proto__":{},'),
      'x'.repeat(MAX_BODY_BYTES + 1),
    ])
      expect(
        (
          await app.request(path, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body,
          })
        ).status,
      ).toBe(body.length > MAX_BODY_BYTES ? 413 : 400);
    expect((await request(path, input, { 'Content-Type': 'text/plain' })).status).toBe(400);
    expect((await request(path, { ...input, fingerprint: 'b'.repeat(64) })).status).toBe(409);
    expect((await request(path, { ...input, requestId: 'unknown' })).status).toBe(409);
    expect(store.state()).toEqual(before);
    expect(await (await request(path, input)).json()).toEqual({
      ...scope,
      ...input,
      expiresAt,
      consumedAt: clock.toISOString(),
      status: 'consumed',
    });
    expect((await request(path, input)).status).toBe(409);
    expect(
      await (
        await request(`/runner/v1/approvals?${new URLSearchParams({ requestId: input.requestId })}`)
      ).json(),
    ).toMatchObject({ status: 'unavailable', reason: 'consumed' });
  });
  it.each(['expired', 'revoked'] as const)(
    'rejects a credential %s after the final HTTP auth but before the consumption transaction',
    async (change) => {
      const stored = store.createApproval({
        ...scope,
        requestId: 'transaction-auth',
        operation: { tool: 'test-only' },
        expiresAt: '2026-10-24T14:00:00.000Z',
      });
      store.decideApproval(stored.id, {
        ...scope,
        fingerprint: stored.fingerprint,
        decision: 'approve',
      });
      clock = new Date(Date.parse(expiresAt) - 1);
      const before = store.state();
      const authenticate = store.authenticateRunnerCredential.bind(store);
      let checks = 0;
      const spy = vi.spyOn(store, 'authenticateRunnerCredential').mockImplementation((value) => {
        const result = authenticate(value);
        if (++checks === 2) {
          if (change === 'expired') clock = new Date(expiresAt);
          else store.revokeRunnerCredential(scope);
        }
        return result;
      });
      try {
        const response = await request('/runner/v1/approvals/consume', {
          requestId: stored.requestId,
          fingerprint: stored.fingerprint,
        });
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: 'Unauthorized' });
        expect(checks).toBe(2);
        expect(store.state()).toEqual(before);
        expect(store.state().approvals[0]?.consumedAt).toBeNull();
        expect(store.state().activity.filter((a) => a.type === 'approval.consumed')).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    },
  );
  it('isolates roles, rejects every Origin header and exposes no provisioning or registration routes', async () => {
    const before = store.state();
    for (const Authorization of [
      '',
      'Bearer unknown',
      `Bearer ${unrelatedCredential}`,
      `Basic ${token}`,
    ]) {
      const response = await request('/runner/v1/messages', event(), { Authorization });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
    }
    for (const Origin of ['', 'null', 'http://127.0.0.1:3001', 'https://evil.example']) {
      expect((await request('/runner/v1/messages', event(), { Origin })).status).toBe(401);
    }
    expect((await request('/api/v1/state')).status).toBe(200);
    for (const path of ['/api/v1/state', '/api/v1/events', '/api/v1/runs'])
      expect(
        (
          await request(path, path.endsWith('/runs') ? {} : undefined, {
            Authorization: `Bearer ${token}`,
          })
        ).status,
      ).toBe(401);
    for (const path of [
      '/runner/v1/register',
      '/runner/v1/credentials',
      '/runner/v1/provision',
      '/api/v1/runners/register',
      '/api/v1/runner-credentials',
      '/api/v1/approvals/consume',
    ]) {
      expect((await request(path, {})).status).toBe(404);
    }
    expect(store.state()).toEqual(before);
  });
  it('rejects crossing run or incarnation scope before receipt processing', async () => {
    for (const message of [
      { ...event(), runId: randomUUID() },
      { ...event(), incarnationId: randomUUID() },
    ])
      expect((await request('/runner/v1/messages', message)).status).toBe(403);
    expect((await request('/runner/v1/messages', event())).status).toBe(200);
    expect((await request('/runner/v1/messages', { ...event(), runId: randomUUID() })).status).toBe(
      403,
    );
  });
  it('acknowledges only ordered durable messages, including exact duplicates after terminal and restart', async () => {
    expect((await request('/runner/v1/messages', event(2))).status).toBe(409);
    expect(await (await request('/runner/v1/messages', approval())).json()).toEqual({
      ...scope,
      acceptedSequence: 1,
      duplicate: false,
    });
    expect((await request('/runner/v1/messages', event())).status).toBe(409);
    const completed = event(2, 'completed');
    expect((await request('/runner/v1/messages', completed)).status).toBe(200);
    store.close();
    store = new Store(join(directory, 'state.sqlite'), () => clock);
    app = createApp({ store });
    expect(await (await request('/runner/v1/messages', approval())).json()).toEqual({
      ...scope,
      acceptedSequence: 1,
      duplicate: true,
    });
    expect(await (await request('/runner/v1/messages', completed)).json()).toEqual({
      ...scope,
      acceptedSequence: 2,
      duplicate: true,
    });
    expect((await request('/runner/v1/messages', event(3))).status).toBe(409);
    store.revokeRunnerCredential(scope);
    expect(await (await request('/runner/v1/messages', completed)).json()).toEqual({
      error: 'Unauthorized',
    });
    expect((await request('/runner/v1/messages', completed)).status).toBe(401);
  });
  it('derives observation scope from credentials and safely handles encoded request IDs', async () => {
    const message = approval();
    expect((await request('/runner/v1/messages', message)).status).toBe(200);
    const path = `/runner/v1/approvals?requestId=${encodeURIComponent(message.request.requestId)}`;
    const response = await request(path);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ...scope,
      requestId: message.request.requestId,
      status: 'pending',
      expiresAt,
    });
    expect((await request('/runner/v1/approvals?requestId=unknown')).status).toBe(404);
    const stored = store.state().approvals[0];
    expect(stored).toBeDefined();
    const decision = await request(`/api/v1/approvals/${stored?.id}/decision`, {
      ...scope,
      fingerprint: stored?.fingerprint,
      decision: 'approve',
    });
    expect(decision.status).toBe(200);
    expect(await (await request(path)).json()).toMatchObject({
      status: 'decided',
      decision: 'approve',
    });
    store.cancelRun(scope.runId);
    expect(await (await request(path)).json()).toMatchObject({
      status: 'unavailable',
      reason: 'inactive',
    });
  });
  it.each(['.', '..', 'a/b?c#d%+ 雪'])(
    'observes request ID %s through the query without pathname normalization',
    async (requestId) => {
      const message = approval();
      message.request.requestId = requestId;
      expect((await request('/runner/v1/messages', message)).status).toBe(200);
      const response = await request(
        `/runner/v1/approvals?requestId=${encodeURIComponent(requestId)}`,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ...scope, requestId, status: 'pending' });
    },
  );
  it('requires exactly one bounded requestId query parameter and drops the path route', async () => {
    const before = store.state();
    for (const query of [
      '',
      '?requestId=',
      '?requestId=a&requestId=b',
      '?requestId=a&request%49d=a',
      '?requestId=a&extra=b',
      '?runId=other',
      `?requestId=${'a'.repeat(201)}`,
    ]) {
      expect((await request(`/runner/v1/approvals${query}`)).status).toBe(400);
    }
    expect((await request('/runner/v1/approvals/old-path')).status).toBe(404);
    expect(store.state()).toEqual(before);
  });
  it.each([
    ['messages', 'revoked'],
    ['messages', 'expired'],
    ['approvals', 'revoked'],
    ['approvals', 'expired'],
    ['consume', 'revoked'],
    ['consume', 'expired'],
  ] as const)(
    'reauthenticates %s after a streamed body when the credential becomes %s',
    async (endpoint, change) => {
      if (endpoint !== 'messages') store.ingestRunnerMessage(approval());
      const before = store.state();
      const receipts = store.sqlite.prepare('SELECT * FROM runner_events').all();
      const cursor = store.sqlite
        .prepare('SELECT last_sequence FROM incarnations WHERE id=?')
        .get(scope.incarnationId);
      const authenticate = vi.spyOn(store, 'authenticateRunnerCredential');
      const ingest = vi.spyOn(store, 'ingestRunnerMessage');
      const observe = vi.spyOn(store, 'observeApproval');
      const consume = vi.spyOn(store, 'consumeApproval');
      let finish!: () => void;
      let reading!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const bodyReading = new Promise<void>((resolve) => {
        reading = resolve;
      });
      const bytes = Buffer.from(JSON.stringify(approval()));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, -1));
        },
        async pull(controller) {
          reading();
          await held;
          controller.enqueue(bytes.subarray(-1));
          controller.close();
        },
      });
      const path =
        endpoint === 'messages'
          ? '/runner/v1/messages'
          : endpoint === 'consume'
            ? '/runner/v1/approvals/consume'
            : `/runner/v1/approvals?requestId=${encodeURIComponent(approval().request.requestId)}`;
      const raw = new Request(`http://localhost${path}`, {
        method: 'POST',
        body,
        duplex: 'half',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      } as RequestInit);
      // Fetch constructors disallow GET bodies, but direct Hono requests can carry one.
      if (endpoint === 'approvals') Object.defineProperty(raw, 'method', { value: 'GET' });
      const responsePending = app.fetch(raw);
      await bodyReading;
      expect(authenticate).toHaveBeenCalledExactlyOnceWith(token);
      if (change === 'revoked') store.revokeRunnerCredential(scope);
      else clock = new Date(expiresAt);
      finish();
      const response = await responsePending;
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
      expect(authenticate).toHaveBeenCalledTimes(2);
      expect(authenticate).toHaveBeenLastCalledWith(token);
      expect(ingest).not.toHaveBeenCalled();
      expect(observe).not.toHaveBeenCalled();
      expect(consume).not.toHaveBeenCalled();
      expect(store.state()).toEqual(before);
      expect(store.sqlite.prepare('SELECT * FROM runner_events').all()).toEqual(receipts);
      expect(
        store.sqlite
          .prepare('SELECT last_sequence FROM incarnations WHERE id=?')
          .get(scope.incarnationId),
      ).toEqual(cursor);
      authenticate.mockRestore();
      ingest.mockRestore();
      observe.mockRestore();
      consume.mockRestore();
    },
  );
  it.each(['runner', 'browser'] as const)(
    'rejects malformed UTF-8 on %s bodies without replacing it with U+FFFD',
    async (role) => {
      const message = {
        ...approval(),
        request: { ...approval().request, operation: { text: 'MARKER' } },
      };
      const project = { name: 'MARKER', path: directory };
      const input = role === 'runner' ? message : project;
      const path = role === 'runner' ? '/runner/v1/messages' : '/api/v1/projects';
      const headers: Record<string, string> = {
        Host: 'localhost',
        'Content-Type': 'application/json',
        ...(role === 'runner' ? { Authorization: `Bearer ${token}` } : {}),
      };
      const [prefix, suffix] = JSON.stringify(input).split('MARKER');
      const before = store.state();
      const response = await app.request(path, {
        method: 'POST',
        headers,
        body: Buffer.concat([
          Buffer.from(prefix ?? ''),
          Buffer.from([0xff]),
          Buffer.from(suffix ?? ''),
        ]),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid UTF-8' });
      expect(store.state()).toEqual(before);
      expect(store.sqlite.prepare('SELECT * FROM runner_events').all()).toEqual([]);
      expect(
        store.sqlite
          .prepare('SELECT last_sequence FROM incarnations WHERE id=?')
          .get(scope.incarnationId),
      ).toEqual({ last_sequence: 0 });
      const valid = await app.request(path, {
        method: 'POST',
        headers,
        body: JSON.stringify(input).replace('MARKER', '\uFFFD'),
      });
      expect(valid.status).toBe(role === 'runner' ? 200 : 201);
      if (role === 'runner') {
        expect(await valid.json()).toMatchObject({ acceptedSequence: 1, duplicate: false });
        expect(store.state().approvals[0]?.operation).toEqual({ text: '\uFFFD' });
      } else expect(store.state().projects.at(-1)?.name).toBe('\uFFFD');
    },
  );
  it('uses generic 401 for expiry and revocation and allows no observation through another run credential', async () => {
    await request('/runner/v1/messages', approval());
    const next = store.registerIncarnation(scope.runId);
    const other = store.provisionRunnerCredential({
      runId: scope.runId,
      incarnationId: next.incarnationId ?? '',
      expiresAt,
    });
    expect(
      (
        await request(
          `/runner/v1/approvals?requestId=${encodeURIComponent(approval().request.requestId)}`,
          undefined,
          { Authorization: `Bearer ${other.token}` },
        )
      ).status,
    ).toBe(404);
    expect((await request('/runner/v1/messages', approval())).status).toBe(200);
    clock = new Date(expiresAt);
    expect((await request('/runner/v1/messages', approval())).status).toBe(401);
    expect(await (await request('/runner/v1/approvals?requestId=unknown')).json()).toEqual({
      error: 'Unauthorized',
    });
  });
  it('applies the same JSON and body boundaries to runner routes', async () => {
    const before = store.state();
    for (const invalid of [
      { ...event(), extra: true },
      { ...event(), event: { kind: 'progress', data: {}, extra: true } },
      { ...approval(), request: { ...approval().request, extra: true } },
      { ...event(), type: 'constructor' },
    ])
      expect((await request('/runner/v1/messages', invalid)).status).toBe(400);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    for (const body of [
      '{',
      JSON.stringify(event()).replace('"data":{}', '"data":{"__proto__":{}}'),
      JSON.stringify(event()).replace('"type":', '"__proto__":{},"type":'),
    ]) {
      expect(
        (await app.request('/runner/v1/messages', { method: 'POST', headers, body })).status,
      ).toBe(400);
    }
    expect(
      (await request('/runner/v1/messages', event(), { 'Content-Type': 'text/plain' })).status,
    ).toBe(400);
    expect(
      (
        await request('/runner/v1/messages', event(), {
          'Content-Length': String(MAX_BODY_BYTES + 1),
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await request('/runner/v1/messages', {
          ...event(),
          event: { kind: 'progress', data: { text: 'x'.repeat(17000) } },
        })
      ).status,
    ).toBe(413);
    const chunks = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(40000));
        controller.enqueue(new Uint8Array(40000));
        controller.close();
      },
    });
    const raw = new Request('http://localhost/runner/v1/messages', {
      method: 'POST',
      headers,
      body: chunks,
      duplex: 'half',
    } as RequestInit);
    expect((await app.fetch(raw)).status).toBe(413);
    expect(store.state()).toEqual(before);
  });
  it('returns storage unavailable with no ack on full or readonly storage and permits safe retry', async () => {
    const message = approval();
    const spy = vi.spyOn(store, 'ingestRunnerMessage').mockImplementationOnce(() => {
      throw Object.assign(new Error('private path and token'), { code: 'SQLITE_FULL' });
    });
    const full = await request('/runner/v1/messages', message);
    expect(full.status).toBe(503);
    expect(await full.json()).toEqual({ error: 'Storage unavailable' });
    spy.mockRestore();
    const prepare = store.sqlite.prepare.bind(store.sqlite);
    const receiptFailure = vi.spyOn(store.sqlite, 'prepare').mockImplementation((source) => {
      const statement = prepare(source);
      if (source === 'INSERT INTO runner_events VALUES (?,?,?)') {
        vi.spyOn(statement, 'run').mockImplementation(() => {
          throw Object.assign(new Error('receipt disk full'), { code: 'SQLITE_FULL' });
        });
      }
      return statement;
    });
    const failedCommit = await request('/runner/v1/messages', message);
    expect(failedCommit.status).toBe(503);
    expect(await failedCommit.json()).toEqual({ error: 'Storage unavailable' });
    receiptFailure.mockRestore();
    expect(store.state().approvals).toEqual([]);
    expect(
      store.sqlite
        .prepare('SELECT last_sequence FROM incarnations WHERE id=?')
        .get(scope.incarnationId),
    ).toEqual({ last_sequence: 0 });
    store.sqlite.pragma('query_only = ON');
    const readonly = await request('/runner/v1/messages', message);
    expect(readonly.status).toBe(503);
    expect(await readonly.json()).toEqual({ error: 'Storage unavailable' });
    store.sqlite.pragma('query_only = OFF');
    expect(store.state().approvals).toEqual([]);
    expect(store.sqlite.prepare('SELECT * FROM runner_events').all()).toEqual([]);
    expect(await (await request('/runner/v1/messages', message)).json()).toMatchObject({
      duplicate: false,
      acceptedSequence: 1,
    });
  });
});
