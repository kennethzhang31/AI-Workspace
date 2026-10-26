import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunnerMessage, RunnerRecord } from '@ai-workspace/shared';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OutboxUnavailable,
  RunnerClient,
  RunnerOutbox,
  RunnerTransportError,
} from '../src/index.js';

const scope = {
  runId: '11111111-1111-4111-8111-111111111111',
  incarnationId: '22222222-2222-4222-8222-222222222222',
};
const otherScope = { ...scope, runId: '33333333-3333-4333-8333-333333333333' };
const record: RunnerRecord = {
  type: 'event',
  event: { kind: 'progress', data: { text: 'unchanged', nested: [1, null, true] } },
};
const message: RunnerMessage = { ...record, ...scope, sequence: 1 };
const ack = (sequence = 1, duplicate = false) => ({
  ...scope,
  acceptedSequence: sequence,
  duplicate,
});
const dirs: string[] = [];
const boxes: RunnerOutbox[] = [];
function filename() {
  const dir = mkdtempSync(join(tmpdir(), 'runner-test-'));
  dirs.push(dir);
  return join(dir, 'outbox.sqlite');
}
function box(options: Partial<ConstructorParameters<typeof RunnerOutbox>[0]> = {}) {
  const value = new RunnerOutbox({ filename: filename(), scope, ...options });
  boxes.push(value);
  return value;
}
function client(
  fetcher: typeof fetch,
  options: Partial<ConstructorParameters<typeof RunnerClient>[0]> = {},
) {
  return new RunnerClient({
    engineUrl: 'http://127.0.0.1:3333',
    token: 'secret-test-token',
    scope,
    fetch: fetcher,
    ...options,
  });
}
function response(value: unknown) {
  return Response.json(value);
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const value of boxes.splice(0)) {
    try {
      value.close();
    } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('durable outbox', () => {
  it('snapshots exact JSON offline, persists scope and sequence through delivery and reopen', async () => {
    const path = filename();
    let value = box({ filename: path });
    const input = structuredClone(record);
    const before = JSON.stringify(input);
    const queued = value.enqueue(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(queued).toEqual(message);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    if (input.type === 'event') input.event.data.text = 'mutated';
    if (queued.type === 'event') queued.event.data.text = 'also mutated';
    value.close();
    value = RunnerOutbox.openExisting(path);
    boxes.push(value);
    expect(value.peek()).toEqual(message);
    await value.deliver(client(async () => response(ack())));
    expect(value.pendingCount).toBe(0);
    value.close();
    value = box({ filename: path });
    expect(value.enqueue(record).sequence).toBe(2);
  });

  it('persists and delivers the last safe sequence while exhausted enqueue fails closed', async () => {
    const path = filename();
    let value = box({ filename: path });
    const db = new Database(path);
    db.prepare("UPDATE runner_metadata SET payload=json_set(payload,'$.nextSequence',?)").run(
      BigInt(Number.MAX_SAFE_INTEGER),
    );
    db.close();
    const last = value.enqueue(record);
    expect(last.sequence).toBe(Number.MAX_SAFE_INTEGER);
    value.close();
    value = RunnerOutbox.openExisting(path);
    boxes.push(value);
    expect(() => value.enqueue(record)).toThrow(OutboxUnavailable);
    expect(value.peek()).toEqual(last);
    expect(value.pendingCount).toBe(1);
    expect(await value.deliver(client(async () => response(ack(Number.MAX_SAFE_INTEGER))))).toEqual(
      {
        delivered: 1,
        remaining: 0,
      },
    );
    value.close();
    value = RunnerOutbox.openExisting(path);
    boxes.push(value);
    expect(value.pendingCount).toBe(0);
    expect(() => value.enqueue(record)).toThrow(OutboxUnavailable);
    expect(value.pendingCount).toBe(0);
  });

  it('pins scope and capacities, refuses foreign DBs, missing files, symlinks and unsafe permissions', () => {
    const path = filename();
    box({ filename: path }).close();
    expect(() => box({ filename: path, scope: otherScope })).toThrow(OutboxUnavailable);
    expect(() => box({ filename: path, maxMessages: 1 })).toThrow(OutboxUnavailable);
    expect(() => RunnerOutbox.openExisting(filename())).toThrow(OutboxUnavailable);
    const link = filename();
    symlinkSync(path, link);
    expect(() => box({ filename: link })).toThrow(OutboxUnavailable);
    chmodSync(path, 0o644);
    expect(() => box({ filename: path })).toThrow(OutboxUnavailable);
    const foreign = filename();
    const db = new Database(foreign);
    db.exec('CREATE TABLE foreign_table (id INTEGER)');
    db.close();
    chmodSync(foreign, 0o600);
    expect(() => box({ filename: foreign })).toThrow(OutboxUnavailable);
  });

  it('enforces count and UTF-8 byte limits without consuming sequences', async () => {
    for (const limits of [
      { maxMessages: 1 },
      { maxBytes: Buffer.byteLength(JSON.stringify(message)) },
    ]) {
      const value = box(limits);
      value.enqueue(record);
      expect(() => value.enqueue(record)).toThrow(OutboxUnavailable);
      expect(value.pendingCount).toBe(1);
      await value.deliver(client(async () => response(ack())));
      expect(value.enqueue(record).sequence).toBe(2);
    }
    expect(() => box({ maxBytes: 1 }).enqueue(record)).toThrow(OutboxUnavailable);
    expect(() =>
      box().enqueue({
        type: 'event',
        event: { kind: 'progress', data: { unicode: '😀'.repeat(5000) } },
      }),
    ).toThrow(OutboxUnavailable);
  });

  it('rolls back real SQLITE_FULL and read-only failures with no sequence advance', async () => {
    const path = filename();
    const value = box({ filename: path, maxPages: 4 });
    const large: RunnerRecord = {
      type: 'event',
      event: { kind: 'progress', data: { text: 'x'.repeat(12000) } },
    };
    expect(() => value.enqueue(large)).toThrow(OutboxUnavailable);
    expect(value.pendingCount).toBe(0);
    expect(value.enqueue(record).sequence).toBe(1);
    await value.deliver(client(async () => response(ack())));
    // A real SQLite write barrier avoids chmod's root-user exception.
    const internal = value as unknown as { db: Database.Database };
    internal.db.pragma('query_only = ON');
    expect(() => value.enqueue(record)).toThrow(OutboxUnavailable);
    internal.db.pragma('query_only = OFF');
    expect(value.enqueue(record).sequence).toBe(2);
    expect(statSync(path).size).toBeLessThanOrEqual(4 * 4096);
  });

  it('fails closed on payload and metadata corruption on peek and reopen', () => {
    const path = filename();
    const value = box({ filename: path });
    value.enqueue(record);
    const db = new Database(path);
    db.prepare('UPDATE runner_messages SET payload=?').run(
      JSON.stringify({ ...message, ...otherScope }),
    );
    expect(() => value.peek()).toThrow(OutboxUnavailable);
    value.close();
    expect(() => RunnerOutbox.openExisting(path)).toThrow(OutboxUnavailable);
    db.close();
  });

  it('rejects forbidden keys and invalid input without mutation', () => {
    const value = box();
    const malicious = JSON.parse(
      '{"type":"event","event":{"kind":"progress","data":{"__proto__":{"polluted":true}}}}',
    );
    const before = JSON.stringify(malicious);
    expect(() => value.enqueue(malicious)).toThrow(OutboxUnavailable);
    expect(JSON.stringify(malicious)).toBe(before);
    expect(value.enqueue(record).sequence).toBe(1);
  });
});

describe('finite delivery', () => {
  it('retains a lost acknowledgement then removes a duplicate receipt once', async () => {
    const path = filename();
    let value = box({ filename: path });
    value.enqueue(record);
    value.enqueue(record);
    const sent: number[] = [];
    await expect(
      value.deliver(
        client(async (_url, init) => {
          sent.push(JSON.parse(String(init?.body)).sequence);
          throw new Error('secret-test-token');
        }),
      ),
    ).rejects.toThrow('Runner message was not acknowledged');
    expect(value.pendingCount).toBe(2);
    value.close();
    value = RunnerOutbox.openExisting(path);
    boxes.push(value);
    expect(
      await value.deliver(
        client(async (_url, init) => {
          const sequence = JSON.parse(String(init?.body)).sequence;
          sent.push(sequence);
          return response(ack(sequence, sequence === 1));
        }),
        { maxMessages: 1 },
      ),
    ).toEqual({ delivered: 1, remaining: 1 });
    expect(sent).toEqual([1, 1]);
    expect(value.peek()?.sequence).toBe(2);
    expect(await value.deliver(client(async () => response(ack(2))))).toEqual({
      delivered: 1,
      remaining: 0,
    });
  });

  it.each([
    () => response({ ...ack(), ...otherScope }),
    () => response(ack(2)),
    () => response({ ...ack(), extra: true }),
    () => response({ ...ack(), duplicate: 'yes' }),
    () => new Response('{broken'),
    () => new Response('failure', { status: 503 }),
    () => new Response(null, { status: 302, headers: { location: 'http://example.com' } }),
    () => new Response('x'.repeat(65537)),
  ])('never removes a record for invalid responses %#', async (makeResponse) => {
    const value = box();
    value.enqueue(record);
    const fetcher = vi.fn(async () => makeResponse());
    await expect(value.deliver(client(fetcher))).rejects.toBeInstanceOf(RunnerTransportError);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(value.peek()).toEqual(message);
  });

  it('bounds hung headers and body reading, including noncooperative fetch', async () => {
    for (const fetcher of [
      async () => new Promise<Response>(() => {}),
      async () => new Response(new ReadableStream({ start() {} })),
    ]) {
      const value = box();
      value.enqueue(record);
      await expect(value.deliver(client(fetcher, { timeoutMs: 20 }))).rejects.toBeInstanceOf(
        RunnerTransportError,
      );
      expect(value.pendingCount).toBe(1);
    }
  });

  it('bounds the entire drain and aborts requests on cancellation', async () => {
    const value = box();
    value.enqueue(record);
    await expect(
      value.deliver(
        client(async () => new Promise<Response>(() => {})),
        { deadlineMs: 20 },
      ),
    ).rejects.toBeInstanceOf(RunnerTransportError);
    const controller = new AbortController();
    const promise = value.deliver(
      client(async () => {
        controller.abort();
        return new Promise<Response>(() => {});
      }),
      { signal: controller.signal },
    );
    await expect(promise).rejects.toBeInstanceOf(RunnerTransportError);
    expect(value.pendingCount).toBe(1);
  });

  it('prevents same-instance and cross-connection drains and writes from reordering', async () => {
    const path = filename();
    const first = box({ filename: path });
    first.enqueue(record);
    const second = box({ filename: path });
    let finish: ((response: Response) => void) | undefined;
    const active = first.deliver(
      client(
        async () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      ),
    );
    await expect(first.deliver(client(async () => response(ack())))).rejects.toBeInstanceOf(
      OutboxUnavailable,
    );
    const fetcher = vi.fn(async () => response(ack()));
    await expect(second.deliver(client(fetcher))).rejects.toBeInstanceOf(OutboxUnavailable);
    expect(fetcher).not.toHaveBeenCalled();
    expect(() => second.enqueue(record)).toThrow(OutboxUnavailable);
    finish?.(response(ack()));
    await active;
    expect(second.pendingCount).toBe(0);
    expect(second.enqueue(record).sequence).toBe(2);
  });

  it('rejects a foreign scoped client before network activity', async () => {
    const value = box();
    value.enqueue(record);
    const fetcher = vi.fn(async () => response(ack()));
    await expect(value.deliver(client(fetcher, { scope: otherScope }))).rejects.toBeInstanceOf(
      OutboxUnavailable,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('client trust boundary', () => {
  it('consumes through exactly one bounded POST with no scope in the body', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const receipt = {
      ...scope,
      requestId: 'req',
      fingerprint: 'a'.repeat(64),
      expiresAt: new Date(now + 60000).toISOString(),
      consumedAt: new Date(now).toISOString(),
      status: 'consumed',
    };
    const fetcher = vi.fn<typeof fetch>(async () => response(receipt));
    expect(await client(fetcher).consumeApproval('req', receipt.fingerprint)).toEqual(receipt);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe('http://127.0.0.1:3333/runner/v1/approvals/consume');
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ requestId: 'req', fingerprint: receipt.fingerprint }),
    });
  });
  it('rejects wrong, stale, malformed and uncertain consumption receipts without retry', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const receipt = {
      ...scope,
      requestId: 'req',
      fingerprint: 'a'.repeat(64),
      expiresAt: new Date(now + 60000).toISOString(),
      consumedAt: new Date(now).toISOString(),
      status: 'consumed',
    };
    const invalid = [
      { ...receipt, ...otherScope },
      { ...receipt, incarnationId: otherScope.runId },
      { ...receipt, requestId: 'wrong' },
      { ...receipt, fingerprint: 'b'.repeat(64) },
      { ...receipt, status: 'approved' },
      { ...receipt, extra: true },
      { ...receipt, consumedAt: 'bad' },
      { ...receipt, expiresAt: '9999-01-01T00:00:00Z' },
      { ...receipt, consumedAt: new Date(now + 1).toISOString() },
      { ...receipt, consumedAt: new Date(now - 1).toISOString() },
      { ...receipt, expiresAt: new Date(now).toISOString() },
    ];
    const fetchers: (typeof fetch)[] = [
      ...invalid.map((value) => async () => response(value)),
      async () => new Response('{broken'),
      async () => new Response(JSON.stringify(receipt).replace('{', '{"__proto__":{},')),
      async () => new Response('x'.repeat(65537)),
      ...[401, 409, 500, 503].map((status) => async () => new Response('', { status })),
      async () => {
        throw new Error('secret-test-token');
      },
      async () => new Promise<Response>(() => {}),
      async () => new Response(new ReadableStream({ start() {} })),
    ];
    for (const fetcher of fetchers) {
      const spy = vi.fn(fetcher);
      await expect(
        client(spy, { timeoutMs: 20 }).consumeApproval('req', receipt.fingerprint),
      ).rejects.toBeInstanceOf(RunnerTransportError);
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });
  it('rejects a consume receipt that expires while its body is read, without retry', async () => {
    const started = Date.parse('2030-01-01T00:00:00Z');
    let now = started;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const fingerprint = 'a'.repeat(64);
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              now = started + 1000;
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    ...scope,
                    requestId: 'req',
                    fingerprint,
                    consumedAt: new Date(started).toISOString(),
                    expiresAt: new Date(now).toISOString(),
                    status: 'consumed',
                  }),
                ),
              );
              controller.close();
            },
          }),
        ),
    );
    await expect(client(fetcher).consumeApproval('req', fingerprint)).rejects.toBeInstanceOf(
      RunnerTransportError,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([
    'https://localhost',
    'http://example.com',
    'http://user:pass@localhost',
    'http://localhost/?token=x',
    'http://localhost/#x',
    'http://localhost/path',
  ])('rejects endpoint %s', (engineUrl) => {
    expect(() => client(async () => response(ack()), { engineUrl })).toThrow(RunnerTransportError);
  });

  it('sets bearer auth, forbids redirects, encodes request identity, and observes decisions only', async () => {
    const fingerprint = 'a'.repeat(64);
    const fetcher = vi.fn<typeof fetch>(async () =>
      response({
        ...scope,
        requestId: 'req /?#',
        fingerprint,
        expiresAt: '2099-01-01T00:00:00.000Z',
        status: 'decided',
        decision: 'approve',
      }),
    );
    const observation = await client(fetcher).observeApproval('req /?#', fingerprint);
    expect(observation.status).toBe('decided');
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:3333/runner/v1/approvals?requestId=req+%2F%3F%23',
    );
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: { authorization: 'Bearer secret-test-token' },
    });
  });

  it.each(['.', '..'])('preserves request ID %s through URL normalization', async (requestId) => {
    const fingerprint = 'a'.repeat(64);
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/runner/v1/approvals');
      expect([...url.searchParams]).toEqual([['requestId', requestId]]);
      return response({
        ...scope,
        requestId: url.searchParams.get('requestId'),
        fingerprint,
        expiresAt: '2099-01-01T00:00:00.000Z',
        status: 'pending',
      });
    });
    await expect(client(fetcher).observeApproval(requestId, fingerprint)).resolves.toMatchObject({
      requestId,
      status: 'pending',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('checks expiry against the fresh clock after reading the response body', async () => {
    const fingerprint = 'a'.repeat(64);
    const expiresAt = '2030-01-01T00:00:00.000Z';
    let now = Date.parse(expiresAt) - 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const observer = client(
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              now = Date.parse(expiresAt);
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    ...scope,
                    requestId: 'req',
                    fingerprint,
                    expiresAt,
                    status: 'decided',
                    decision: 'approve',
                  }),
                ),
              );
              controller.close();
            },
          }),
        ),
    );
    await expect(observer.observeApproval('req', fingerprint)).resolves.toEqual({
      ...scope,
      requestId: 'req',
      fingerprint,
      expiresAt,
      status: 'unavailable',
      reason: 'expired',
    });
  });

  it('converts expired decisions to unavailable and rejects mismatches, invalid shapes and offline', async () => {
    const fingerprint = 'a'.repeat(64);
    const observation = {
      ...scope,
      requestId: 'req',
      fingerprint,
      expiresAt: '2099-01-01T00:00:00.000Z',
      status: 'decided',
      decision: 'approve',
    };
    await expect(
      client(async () =>
        response({
          ...scope,
          requestId: 'req',
          fingerprint,
          expiresAt: '2000-01-01T00:00:00.000Z',
          status: 'unavailable',
          reason: 'consumed',
        }),
      ).observeApproval('req', fingerprint),
    ).resolves.toMatchObject({ status: 'unavailable', reason: 'consumed' });
    await expect(
      client(async () =>
        response({ ...observation, expiresAt: '2000-01-01T00:00:00.000Z' }),
      ).observeApproval('req', fingerprint),
    ).resolves.toMatchObject({ status: 'unavailable', reason: 'expired' });
    for (const invalid of [
      { ...observation, ...otherScope },
      { ...observation, requestId: 'wrong' },
      { ...observation, fingerprint: 'b'.repeat(64) },
      { ...observation, decision: 'execute' },
      { ...observation, expiresAt: 'invalid' },
      { ...observation, extra: true },
    ]) {
      await expect(
        client(async () => response(invalid)).observeApproval('req', fingerprint),
      ).rejects.toBeInstanceOf(RunnerTransportError);
    }
    await expect(
      client(async () => {
        throw new Error('secret-test-token');
      }).observeApproval('req', fingerprint),
    ).rejects.toThrow('Approval observation unavailable');
  });

  it('has no imports of engine/db packages or process launching APIs', () => {
    for (const name of ['index', 'client', 'outbox', 'main', 'errors']) {
      const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
      expect(source).not.toMatch(/@ai-workspace\/(engine|db)|node:child_process/);
    }
  });
});
