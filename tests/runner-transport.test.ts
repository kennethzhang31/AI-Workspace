import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { serve } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../packages/db/src/index.js';
import { createApp } from '../packages/engine/src/index.js';
import { RunnerClient, RunnerOutbox, RunnerTransportError } from '../packages/runner/src/index.js';
import type { RunnerScope } from '../packages/shared/src/index.js';

describe('runner handoff over real HTTP', () => {
  let directory: string;
  let store: Store;
  let outbox: RunnerOutbox;
  let server: ReturnType<typeof serve> | undefined;
  let scope: RunnerScope;
  let token: string;
  let expiresAt: string;

  async function start(port = 0): Promise<string> {
    const app = createApp({ store });
    const boundPort = await new Promise<number>((resolve, reject) => {
      server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, (info) =>
        resolve(info.port),
      );
      server.once('error', reject);
    });
    return `http://127.0.0.1:${boundPort}`;
  }

  async function stop(): Promise<void> {
    const current = server;
    server = undefined;
    if (!current) return;
    await new Promise<void>((resolve, reject) => {
      current.close((error) => (error ? reject(error) : resolve()));
      if ('closeAllConnections' in current) current.closeAllConnections();
    });
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-handoff-'));
    store = new Store(join(directory, 'engine.sqlite'));
    const project = await store.createProject({ name: 'Transport fixture', path: directory });
    const session = store.createSession({ projectId: project.id, title: 'No vendor execution' });
    const run = store.createRun({ sessionId: session.id, runtime: 'codex' });
    scope = { runId: run.id, incarnationId: randomUUID() };
    store.registerIncarnation(scope.runId, scope.incarnationId);
    expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    token = store.provisionRunnerCredential({ ...scope, expiresAt }).token;
    outbox = new RunnerOutbox({ filename: join(directory, 'outbox.sqlite'), scope });
  });

  afterEach(async () => {
    await stop();
    outbox.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('reopens an offline queue and engine, then delivers events and approval on one cursor', async () => {
    const engineUrl = await start();
    await stop();
    const client = new RunnerClient({ engineUrl, token, scope, timeoutMs: 500 });
    outbox.enqueue({ type: 'event', event: { kind: 'progress', data: { step: 1 } } });
    outbox.enqueue({
      type: 'approvalRequested',
      request: { requestId: 'offline-request', operation: { tool: 'test-only' }, expiresAt },
    });
    outbox.enqueue({ type: 'event', event: { kind: 'progress', data: { step: 2 } } });
    await expect(outbox.deliver(client)).rejects.toThrow();
    expect(outbox.pendingCount).toBe(3);
    outbox.close();
    store.close();
    outbox = RunnerOutbox.openExisting(join(directory, 'outbox.sqlite'));
    store = new Store(join(directory, 'engine.sqlite'));
    await start(Number(new URL(engineUrl).port));
    expect(await outbox.deliver(client)).toEqual({ delivered: 3, remaining: 0 });
    expect(store.state().runs[0]?.status).toBe('running');
    const request = store.state().approvals[0];
    expect(request).toMatchObject({ requestId: 'offline-request', status: 'pending' });
    expect(
      store.sqlite.prepare('SELECT sequence FROM runner_events ORDER BY sequence').all(),
    ).toEqual([{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }]);
    expect(outbox.enqueue({ type: 'event', event: { kind: 'progress', data: {} } }).sequence).toBe(
      4,
    );
  });

  it('retains a terminal record after commit/response loss and deduplicates it after restart', async () => {
    const engineUrl = await start();
    const message = outbox.enqueue({ type: 'event', event: { kind: 'completed', data: {} } });
    const lossyClient = new RunnerClient({
      engineUrl,
      token,
      scope,
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        expect(response.status).toBe(200);
        await response.arrayBuffer();
        throw new Error('Simulated lost acknowledgement after commit');
      },
    });
    await expect(outbox.deliver(lossyClient)).rejects.toThrow();
    expect(outbox.peek()).toEqual(message);
    expect(store.state().runs[0]?.status).toBe('completed');
    const before = store.state();
    await stop();
    store.close();
    outbox.close();
    store = new Store(join(directory, 'engine.sqlite'));
    outbox = RunnerOutbox.openExisting(join(directory, 'outbox.sqlite'));
    await start(Number(new URL(engineUrl).port));
    const client = new RunnerClient({ engineUrl, token, scope });
    expect(await outbox.deliver(client)).toEqual({ delivered: 1, remaining: 0 });
    expect(store.state()).toEqual(before);
    expect(await client.send(message)).toEqual({ ...scope, acceptedSequence: 1, duplicate: true });
  });
  async function approveRequest() {
    const approval = store.createApproval({
      ...scope,
      requestId: 'one-shot',
      operation: { tool: 'test-only', secret: 'not-in-consumption-audit' },
      expiresAt,
    });
    store.decideApproval(approval.id, {
      ...scope,
      fingerprint: approval.fingerprint,
      decision: 'approve',
    });
    return approval;
  }
  it('loses a successful consume response after real commit; reopen and replay never grant again', async () => {
    const approval = await approveRequest();
    const engineUrl = await start();
    let calls = 0;
    const lossy = new RunnerClient({
      engineUrl,
      token,
      scope,
      fetch: async (input, init) => {
        calls++;
        const response = await fetch(input, init);
        expect(response.status).toBe(200);
        await response.arrayBuffer();
        throw new Error('Lost response after commit');
      },
    });
    await expect(
      lossy.consumeApproval(approval.requestId, approval.fingerprint),
    ).rejects.toBeInstanceOf(RunnerTransportError);
    expect(calls).toBe(1);
    const before = store.state();
    await stop();
    store.close();
    store = new Store(join(directory, 'engine.sqlite'));
    await start(Number(new URL(engineUrl).port));
    const client = new RunnerClient({ engineUrl, token, scope });
    await expect(
      client.consumeApproval(approval.requestId, approval.fingerprint),
    ).rejects.toBeInstanceOf(RunnerTransportError);
    expect(await client.observeApproval(approval.requestId, approval.fingerprint)).toMatchObject({
      status: 'unavailable',
      reason: 'consumed',
    });
    expect(store.state()).toEqual(before);
    const audit = before.activity.filter((a) => a.type === 'approval.consumed');
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain('not-in-consumption-audit');
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(outbox.pendingCount).toBe(0);
  });
  it('grants exactly one of competing HTTP consumers', async () => {
    const approval = await approveRequest();
    const engineUrl = await start();
    const consume = () =>
      new RunnerClient({ engineUrl, token, scope }).consumeApproval(
        approval.requestId,
        approval.fingerprint,
      );
    const results = await Promise.allSettled([consume(), consume()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(store.state().activity.filter((a) => a.type === 'approval.consumed')).toHaveLength(1);
  });
  it('rolls back a failed consumption transaction over HTTP before a later explicit safe attempt', async () => {
    const approval = await approveRequest();
    const engineUrl = await start();
    const client = new RunnerClient({ engineUrl, token, scope });
    const before = store.state();
    store.sqlite.exec(
      "CREATE TRIGGER reject_consume BEFORE INSERT ON activity WHEN NEW.type='approval.consumed' BEGIN SELECT RAISE(ABORT, 'storage failure'); END",
    );
    await expect(
      client.consumeApproval(approval.requestId, approval.fingerprint),
    ).rejects.toBeInstanceOf(RunnerTransportError);
    expect(store.state()).toEqual(before);
    store.sqlite.exec('DROP TRIGGER reject_consume');
    expect((await client.consumeApproval(approval.requestId, approval.fingerprint)).status).toBe(
      'consumed',
    );
    expect(store.state().activity.filter((a) => a.type === 'approval.consumed')).toHaveLength(1);
  });

  it.each(['.', '..', 'request/a?b#c%+ 雪', '😀', '\uFFFD'])(
    'observes exact request %s without URL normalization',
    async (requestId) => {
      const engineUrl = await start();
      const client = new RunnerClient({ engineUrl, token, scope });
      outbox.enqueue({
        type: 'approvalRequested',
        request: { requestId, operation: { tool: 'transport-test-only' }, expiresAt },
      });
      await outbox.deliver(client);
      const approval = store.state().approvals[0];
      if (!approval) throw new Error('Expected approval');
      expect(await client.observeApproval(requestId, approval.fingerprint)).toMatchObject({
        status: 'pending',
        requestId,
      });
      const result = await fetch(`${engineUrl}/api/v1/approvals/${approval.id}/decision`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...scope, fingerprint: approval.fingerprint, decision: 'approve' }),
      });
      expect(result.status).toBe(200);
      expect(await client.observeApproval(requestId, approval.fingerprint)).toMatchObject({
        ...scope,
        requestId,
        status: 'decided',
        decision: 'approve',
        fingerprint: approval.fingerprint,
      });
      store.cancelRun(scope.runId);
      expect(await client.observeApproval(requestId, approval.fingerprint)).toMatchObject({
        status: 'unavailable',
        reason: 'inactive',
      });
      store.revokeRunnerCredential(scope);
      await expect(client.observeApproval(requestId, approval.fingerprint)).rejects.toThrow();
    },
  );

  it.each(['\uD800', '\uDC00'])(
    'rejects lone surrogate request IDs %# without consuming a sequence',
    async (requestId) => {
      const engineUrl = await start();
      const record = {
        type: 'approvalRequested' as const,
        request: { requestId, operation: { tool: 'test-only' }, expiresAt },
      };
      expect(() => outbox.enqueue(record)).toThrow();
      expect(outbox.pendingCount).toBe(0);
      const before = store.state();
      const response = await fetch(`${engineUrl}/runner/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...record, ...scope, sequence: 1 }),
      });
      expect(response.status).toBe(400);
      expect(store.state()).toEqual(before);
      expect(store.sqlite.prepare('SELECT sequence FROM runner_events').all()).toEqual([]);
      const client = new RunnerClient({ engineUrl, token, scope });
      await expect(client.observeApproval(requestId, 'a'.repeat(64))).rejects.toThrow();
      expect(
        outbox.enqueue({ type: 'event', event: { kind: 'progress', data: {} } }).sequence,
      ).toBe(1);
      expect(await outbox.deliver(client)).toEqual({ delivered: 1, remaining: 0 });
    },
  );

  it('drains existing records with the finite CLI only when a runner credential is configured', async () => {
    const engineUrl = await start();
    outbox.enqueue({ type: 'event', event: { kind: 'progress', data: {} } });
    const args = [
      '--import',
      'tsx',
      fileURLToPath(new URL('../packages/runner/src/main.ts', import.meta.url)),
      '--db',
      join(directory, 'outbox.sqlite'),
      '--engine',
      engineUrl,
    ];
    const environment = {
      ...process.env,
      AI_WORKSPACE_RUNNER_TOKEN: '',
    };
    await expect(
      promisify(execFile)(process.execPath, args, {
        env: environment,
        timeout: 5000,
        maxBuffer: 4096,
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(outbox.pendingCount).toBe(1);
    const result = await promisify(execFile)(process.execPath, args, {
      env: { ...environment, AI_WORKSPACE_RUNNER_TOKEN: token },
      timeout: 5000,
      maxBuffer: 4096,
    });
    expect(JSON.parse(result.stdout)).toEqual({ delivered: 1, remaining: 0 });
    expect(result.stderr).toBe('');
    expect(outbox.pendingCount).toBe(0);
    expect(result.stdout).not.toContain(token);
  });
});
