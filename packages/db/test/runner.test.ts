import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { approvalObservationInput, type RunnerScope, runnerAckInput } from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../src/index.js';

describe('runner durable protocol', () => {
  let directory: string;
  let filename: string;
  let store: Store;
  let clock: Date;
  let scope: RunnerScope;
  let token: string;
  const expiry = '2026-10-24T12:01:00.000Z';
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-runner-'));
    filename = join(directory, 'state.sqlite');
    clock = new Date('2026-10-24T12:00:00.000Z');
    store = new Store(filename, () => clock);
    const project = await store.createProject({ name: 'Runner', path: directory });
    const session = store.createSession({ projectId: project.id, title: 'Transport' });
    const run = store.createRun({ sessionId: session.id, runtime: 'codex' });
    scope = { runId: run.id, incarnationId: randomUUID() };
    store.registerIncarnation(scope.runId, scope.incarnationId);
  });
  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  function event(sequence: number, kind = 'progress') {
    return { ...scope, sequence, type: 'event', event: { kind, data: { value: 1 } } };
  }
  function request(sequence = 1, requestId = 'request/with ? unicode 雪') {
    return {
      ...scope,
      sequence,
      type: 'approvalRequested',
      request: {
        requestId,
        operation: { tool: 'write', arguments: { content: 'exact' } },
        expiresAt: expiry,
      },
    };
  }
  function observe(requestId = request().request.requestId) {
    const observation = store.observeApproval(scope, requestId);
    expect(approvalObservationInput.parse(observation)).toEqual(observation);
    return observation;
  }
  function reopen() {
    store.close();
    store = new Store(filename, () => clock);
  }
  function approved() {
    token = store.provisionRunnerCredential({
      ...scope,
      expiresAt: '2026-10-24T13:00:00.000Z',
    }).token;
    store.ingestRunnerMessage(request());
    const approval = store.state().approvals[0];
    if (!approval) throw new Error('Expected approval');
    const input = { requestId: approval.requestId, fingerprint: approval.fingerprint };
    const decision = { ...scope, fingerprint: approval.fingerprint, decision: 'approve' };
    store.decideApproval(approval.id, decision);
    expect(store.decideApproval(approval.id, decision).status).toBe('approved');
    return { approval, input, decision };
  }
  it('consumes once, persists across reopen, and never recreates authority through replay or decisions', () => {
    const { approval, input, decision } = approved();
    expect(store.consumeApproval(token, input)).toEqual({
      ...scope,
      ...input,
      expiresAt: expiry,
      consumedAt: clock.toISOString(),
      status: 'consumed',
    });
    const before = store.state();
    reopen();
    expect(observe()).toMatchObject({ status: 'unavailable', reason: 'consumed' });
    expect(() => store.consumeApproval(token, input)).toThrow('unavailable');
    expect(() => store.decideApproval(approval.id, decision)).toThrow('consumed');
    expect(() => store.decideApproval(approval.id, { ...decision, decision: 'deny' })).toThrow(
      'consumed',
    );
    expect(store.ingestRunnerMessage(request()).duplicate).toBe(true);
    store.ingestRunnerMessage(request(2));
    expect(store.state().approvals).toEqual(before.approvals);
    expect(store.state().activity).toEqual(before.activity);
    expect(store.state().activity.filter((a) => a.type === 'approval.consumed')).toEqual([
      expect.objectContaining({
        runId: scope.runId,
        data: {
          approvalId: approval.id,
          incarnationId: scope.incarnationId,
          requestId: input.requestId,
          fingerprint: input.fingerprint,
        },
      }),
    ]);
  });
  it.each([
    'pending',
    'denied',
    'invalidated',
    'expired',
    'replaced',
    'cancelPending',
    'cancelled',
    'completed',
    'failed',
    'mismatch',
    'unknown',
    'otherScope',
  ] as const)('fails closed for consumption: %s', (condition) => {
    const { approval, input } = approved();
    if (['pending', 'denied', 'invalidated'].includes(condition))
      store.sqlite.prepare('UPDATE approvals SET status=?').run(condition);
    if (condition === 'expired') clock = new Date(expiry);
    if (condition === 'replaced') store.registerIncarnation(scope.runId);
    if (condition === 'otherScope') {
      const other = store.registerIncarnation(scope.runId);
      token = store.provisionRunnerCredential({
        runId: scope.runId,
        incarnationId: other.incarnationId ?? '',
        expiresAt: '2026-10-24T13:00:00.000Z',
      }).token;
    }
    if (condition === 'cancelPending' || condition === 'cancelled') store.cancelRun(scope.runId);
    if (condition === 'cancelled') store.confirmCancellation(scope.runId, scope.incarnationId);
    if (condition === 'completed' || condition === 'failed')
      store.ingestRunnerMessage(event(2, condition));
    const before = store.state();
    expect(() =>
      store.consumeApproval(token, {
        ...input,
        ...(condition === 'mismatch' ? { fingerprint: 'b'.repeat(64) } : {}),
        ...(condition === 'unknown' ? { requestId: 'unknown' } : {}),
      }),
    ).toThrow();
    expect(store.state()).toEqual(before);
    expect(store.state().approvals.find((a) => a.id === approval.id)?.consumedAt).toBeNull();
  });
  it('rolls consumption back if audit persistence fails and permits a later safe attempt', () => {
    const { input } = approved();
    const before = store.state();
    store.sqlite.exec(
      "CREATE TRIGGER reject_consumption BEFORE INSERT ON activity WHEN NEW.type='approval.consumed' BEGIN SELECT RAISE(ABORT, 'audit failure'); END",
    );
    expect(() => store.consumeApproval(token, input)).toThrow('audit failure');
    expect(store.state()).toEqual(before);
    reopen();
    expect(store.state()).toEqual(before);
    store.sqlite.exec('DROP TRIGGER reject_consumption');
    store.sqlite.pragma('query_only = ON');
    expect(() => store.consumeApproval(token, input)).toThrow();
    store.sqlite.pragma('query_only = OFF');
    expect(store.consumeApproval(token, input).status).toBe('consumed');
  });
  it('grants once with separate workers overlapping at the SQLite write lock', async () => {
    const { input } = approved();
    const barrier = new Int32Array(new SharedArrayBuffer(4));
    const workers = [true, false].map(
      (holdLock) =>
        new Worker(new URL('./consume-worker.mjs', import.meta.url), {
          workerData: {
            filename,
            token,
            input,
            now: clock.toISOString(),
            holdLock,
            barrier: barrier.buffer,
          },
        }),
    );
    const [first, second] = workers;
    if (!first || !second) throw new Error('Expected workers');
    function next(
      worker: Worker,
    ): Promise<{ status?: string; code?: string | number; type: string }> {
      return new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      });
    }
    try {
      expect(await Promise.all(workers.map(next))).toEqual([{ type: 'ready' }, { type: 'ready' }]);
      const locked = next(first);
      first.postMessage('consume');
      expect(await locked).toEqual({ type: 'locked' });
      const blocked = next(second);
      second.postMessage('consume');
      expect(await blocked).toEqual({ type: 'error', code: 'SQLITE_BUSY' });
      const granted = next(first);
      Atomics.store(barrier, 0, 1);
      Atomics.notify(barrier, 0);
      expect(await granted).toEqual({ type: 'receipt', status: 'consumed' });
      const replay = next(second);
      second.postMessage('consume');
      expect(await replay).toEqual({ type: 'error', code: 409 });
      expect(store.state().activity.filter((a) => a.type === 'approval.consumed')).toHaveLength(1);
      expect(store.state().approvals[0]?.consumedAt).toBe(clock.toISOString());
    } finally {
      Atomics.store(barrier, 0, 1);
      Atomics.notify(barrier, 0);
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  });
  it('provisions once, stores only a hash, persists authentication without exposing secrets', async () => {
    const credential = store.provisionRunnerCredential({ ...scope, expiresAt: expiry });
    expect(credential).toEqual({
      ...scope,
      expiresAt: expiry,
      token: expect.stringMatching(/^aw_runner_[a-f0-9]{64}$/),
    });
    expect(store.sqlite.prepare('SELECT * FROM runner_credentials').get()).toEqual({
      run_id: scope.runId,
      incarnation_id: scope.incarnationId,
      expires_at: expiry,
      revoked_at: null,
      token_hash: createHash('sha256').update(credential.token).digest('hex'),
    });
    expect(JSON.stringify(store.state())).not.toContain(credential.token);
    expect(() => store.provisionRunnerCredential({ ...scope, expiresAt: expiry })).toThrow(
      'already provisioned',
    );
    reopen();
    expect(store.authenticateRunnerCredential(credential.token)).toEqual(scope);
    expect((await readFile(filename)).includes(Buffer.from(credential.token))).toBe(false);
    for (const invalid of ['', 'aw_runner_unknown', 'browser-token'])
      expect(() => store.authenticateRunnerCredential(invalid)).toThrow('Unauthorized');
    clock = new Date(expiry);
    expect(() => store.authenticateRunnerCredential(credential.token)).toThrow('Unauthorized');
  });
  it('requires a current running scope and a future expiry within 24 hours', () => {
    for (const expiresAt of [clock.toISOString(), '2026-10-25T12:00:00.001Z', 'invalid'])
      expect(() => store.provisionRunnerCredential({ ...scope, expiresAt })).toThrow();
    expect(() =>
      store.provisionRunnerCredential({ ...scope, incarnationId: randomUUID(), expiresAt: expiry }),
    ).toThrow();
    store.cancelRun(scope.runId);
    expect(() => store.provisionRunnerCredential({ ...scope, expiresAt: expiry })).toThrow(
      'running',
    );
    expect(store.sqlite.prepare('SELECT * FROM runner_credentials').all()).toEqual([]);
  });
  it('shares one cursor with legacy events and detects gaps and type/content conflicts', () => {
    const first = event(1);
    const second = request(2);
    expect(() => store.ingestRunnerMessage(second)).toThrow('gap');
    expect(runnerAckInput.parse(store.ingestRunnerMessage(first))).toEqual({
      ...scope,
      acceptedSequence: 1,
      duplicate: false,
    });
    expect(store.ingestEvent({ ...scope, sequence: 1, ...first.event })).toEqual({
      duplicate: true,
    });
    expect(store.ingestRunnerMessage(second).duplicate).toBe(false);
    expect(store.ingestRunnerMessage(second).duplicate).toBe(true);
    expect(() => store.ingestRunnerMessage(request(1))).toThrow('conflict');
    expect(() => store.ingestRunnerMessage(event(2))).toThrow('conflict');
    expect(() =>
      store.ingestRunnerMessage({
        ...second,
        request: { ...second.request, expiresAt: '2026-10-24T12:02:00.000Z' },
      }),
    ).toThrow('conflict');
    expect(() =>
      store.ingestRunnerMessage({
        ...second,
        request: { ...second.request, operation: { tool: 'delete' } },
      }),
    ).toThrow('conflict');
    expect(() => store.ingestRunnerMessage({ ...first, runId: randomUUID() })).toThrow('conflict');
    expect(store.ingestEvent({ ...scope, sequence: 3, kind: 'progress', data: {} })).toEqual({
      duplicate: false,
    });
    expect(
      store.ingestRunnerMessage({ ...event(3), event: { kind: 'progress', data: {} } }).duplicate,
    ).toBe(true);
    const before = store.state();
    reopen();
    expect(store.state()).toEqual(before);
    expect(store.state().runs[0]?.status).toBe('running');
    expect(store.ingestRunnerMessage(second).duplicate).toBe(true);
    expect(store.ingestRunnerMessage(event(4, 'completed')).duplicate).toBe(false);
    expect(store.ingestRunnerMessage(first).duplicate).toBe(true);
    expect(store.ingestRunnerMessage(second).duplicate).toBe(true);
    expect(() => store.ingestRunnerMessage(event(5))).toThrow('inactive');
  });
  it.each(['expired', 'cancelPending'] as const)(
    'records %s queued approvals as invalidated without wedging the sequence',
    (condition) => {
      if (condition === 'expired') clock = new Date(expiry);
      else store.cancelRun(scope.runId);
      const message = request();
      expect(store.ingestRunnerMessage(message).duplicate).toBe(false);
      const approval = store.state().approvals[0];
      expect(approval).toMatchObject({ status: 'invalidated', expiresAt: expiry });
      expect(observe()).toMatchObject({
        status: 'unavailable',
        reason: condition === 'expired' ? 'expired' : 'inactive',
      });
      expect(store.ingestRunnerMessage(message).duplicate).toBe(true);
      expect(() =>
        store.decideApproval(approval?.id ?? '', {
          ...scope,
          fingerprint: approval?.fingerprint,
          decision: 'approve',
        }),
      ).toThrow();
      expect(store.ingestRunnerMessage(event(2)).duplicate).toBe(false);
      if (condition === 'expired') store.cancelRun(scope.runId);
      expect(store.ingestRunnerMessage(event(3, 'cancellationConfirmed')).duplicate).toBe(false);
      expect(store.state().runs[0]?.status).toBe('cancelled');
    },
  );
  it.each(['approve', 'deny'] as const)(
    'observes pending and committed %s decisions read-only, then fails closed at expiry',
    (decision) => {
      store.ingestRunnerMessage(request());
      const before = store.state();
      expect(observe()).toMatchObject({ status: 'pending', ...scope, expiresAt: expiry });
      expect(store.state()).toEqual(before);
      const approval = before.approvals[0];
      expect(approval).toBeDefined();
      store.decideApproval(approval?.id ?? '', {
        ...scope,
        fingerprint: approval?.fingerprint,
        decision,
      });
      const decided = store.state();
      reopen();
      expect(observe()).toMatchObject({ status: 'decided', decision });
      expect(store.state()).toEqual(decided);
      clock = new Date(expiry);
      expect(observe()).toMatchObject({ status: 'unavailable', reason: 'expired' });
      expect(store.state()).toEqual(decided);
    },
  );
  it.each(['cancel', 'replace', 'complete'] as const)(
    'never reports an approval grant after %s, and scopes lookup exactly',
    (change) => {
      store.ingestRunnerMessage(request());
      const approval = store.state().approvals[0];
      store.decideApproval(approval?.id ?? '', {
        ...scope,
        fingerprint: approval?.fingerprint,
        decision: 'approve',
      });
      expect(() =>
        store.observeApproval({ ...scope, runId: randomUUID() }, request().request.requestId),
      ).toThrow('not found');
      expect(() => observe('unknown')).toThrow('not found');
      if (change === 'cancel') store.cancelRun(scope.runId);
      else if (change === 'replace') store.registerIncarnation(scope.runId);
      else store.ingestRunnerMessage(event(2, 'completed'));
      const before = store.state();
      expect(observe()).toMatchObject({ status: 'unavailable', reason: 'inactive' });
      expect(store.state()).toEqual(before);
    },
  );
  it('authenticates superseded and terminal scopes for exact lost-ack replay until revoked', () => {
    const credential = store.provisionRunnerCredential({ ...scope, expiresAt: expiry });
    const message = request();
    store.ingestRunnerMessage(message);
    store.registerIncarnation(scope.runId);
    expect(store.authenticateRunnerCredential(credential.token)).toEqual(scope);
    expect(store.ingestRunnerMessage(message).duplicate).toBe(true);
    expect(() => store.ingestRunnerMessage(event(2))).toThrow('Stale');
    store.revokeRunnerCredential(scope);
    reopen();
    expect(() => store.authenticateRunnerCredential(credential.token)).toThrow('Unauthorized');
    expect(() => store.provisionRunnerCredential({ ...scope, expiresAt: expiry })).toThrow();
  });
  it('rolls approval, activity, receipt and cursor back together if receipt persistence fails', () => {
    const before = store.state();
    store.sqlite.exec(
      "CREATE TRIGGER reject_receipt BEFORE INSERT ON runner_events BEGIN SELECT RAISE(ABORT, 'receipt failure'); END",
    );
    expect(() => store.ingestRunnerMessage(request())).toThrow('receipt failure');
    expect(store.state()).toEqual(before);
    expect(
      store.sqlite
        .prepare('SELECT last_sequence FROM incarnations WHERE id=?')
        .get(scope.incarnationId),
    ).toEqual({ last_sequence: 0 });
    expect(store.sqlite.prepare('SELECT * FROM runner_events').all()).toEqual([]);
    store.sqlite.exec('DROP TRIGGER reject_receipt');
    expect(store.ingestRunnerMessage(request()).duplicate).toBe(false);
    store.sqlite.pragma('query_only = ON');
    expect(observe()).toMatchObject({ status: 'pending' });
    expect(() => store.ingestRunnerMessage(event(2))).toThrow();
    store.sqlite.pragma('query_only = OFF');
    expect(store.ingestRunnerMessage(event(2)).duplicate).toBe(false);
  });
  it('rejects malformed, oversized and prototype-bearing records without consuming sequence', () => {
    const message = request();
    const before = store.state();
    for (const invalid of [
      { ...message, unknown: true },
      { ...message, type: 'approval.decided' },
      { ...message, sequence: 0 },
      { ...message, sequence: Number.MAX_SAFE_INTEGER + 1 },
      { ...message, request: { ...message.request, decision: 'approve' } },
      { ...event(1), event: { kind: 'progress', data: {}, extra: true } },
      { ...message, request: { ...message.request, requestId: '' } },
      { ...message, request: { ...message.request, operation: { text: 'x'.repeat(17000) } } },
      JSON.parse(JSON.stringify(message).replace('"operation":{', '"operation":{"__proto__":{},')),
      JSON.parse(JSON.stringify(message).replace('"type":', '"__proto__":{},"type":')),
    ])
      expect(() => store.ingestRunnerMessage(invalid)).toThrow();
    expect(store.state()).toEqual(before);
    expect(store.ingestRunnerMessage(message).duplicate).toBe(false);
  });
});
