import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  approvalConsumptionInput,
  approvalConsumptionReceiptInput,
  approvalObservationInput,
  liveEventInput,
  runnerAckInput,
  runnerMessageInput,
  runnerRecordInput,
} from '../src/index.js';

describe('runner wire schemas', () => {
  const scope = { runId: randomUUID(), incarnationId: randomUUID() };
  const record = {
    type: 'approvalRequested',
    request: {
      requestId: 'request',
      operation: { tool: 'write', arguments: [1, null, true] },
      expiresAt: '2026-10-24T13:00:00.000Z',
    },
  };
  const message = { ...scope, sequence: 1, ...record };
  const identity = {
    ...scope,
    requestId: 'request',
    fingerprint: 'a'.repeat(64),
    expiresAt: record.request.expiresAt,
  };
  it('accepts only exact consumption inputs and strict bounded, ordered receipt timestamps', () => {
    const input = { requestId: identity.requestId, fingerprint: identity.fingerprint };
    expect(approvalConsumptionInput.parse(input)).toEqual(input);
    for (const extra of [
      { runId: scope.runId },
      { incarnationId: scope.incarnationId },
      { status: 'approved' },
      { extra: true },
    ])
      expect(approvalConsumptionInput.safeParse({ ...input, ...extra }).success).toBe(false);
    const receipt = { ...identity, consumedAt: '2026-10-24T12:00:00.000Z', status: 'consumed' };
    expect(approvalConsumptionReceiptInput.parse(receipt)).toEqual(receipt);
    for (const invalid of [
      { ...receipt, extra: true },
      { ...receipt, status: 'approved' },
      { ...receipt, consumedAt: identity.expiresAt },
      { ...receipt, consumedAt: 'bad' },
      { ...receipt, expiresAt: '9999-01-01T00:00:00Z' },
      { ...receipt, consumedAt: '2026-02-30T00:00:00Z' },
    ])
      expect(approvalConsumptionReceiptInput.safeParse(invalid).success).toBe(false);
  });
  it('accepts exactly the contracted record variants and scoped ordered messages', () => {
    expect(runnerRecordInput.parse(record)).toEqual(record);
    expect(runnerMessageInput.parse(message)).toEqual(message);
    for (const kind of ['progress', 'completed', 'failed', 'cancellationConfirmed']) {
      const event = { type: 'event', event: { kind, data: {} } };
      expect(runnerRecordInput.parse(event)).toEqual(event);
      expect(
        runnerMessageInput.parse({ ...scope, sequence: Number.MAX_SAFE_INTEGER, ...event }),
      ).toEqual({ ...scope, sequence: Number.MAX_SAFE_INTEGER, ...event });
    }
    for (const invalid of [
      { ...record, extra: true },
      { ...record, request: { ...record.request, extra: true } },
      { type: 'event', event: { kind: 'progress', data: {}, extra: true } },
      { type: 'event', event: { kind: 'approvalGranted', data: {} } },
      { type: '__proto__' },
      { ...record, request: { ...record.request, requestId: 'x'.repeat(201) } },
      { ...record, request: { ...record.request, expiresAt: 'tomorrow' } },
    ])
      expect(runnerRecordInput.safeParse(invalid).success).toBe(false);
    for (const invalid of [
      { ...message, sequence: 0 },
      { ...message, sequence: 1.5 },
      { ...message, sequence: Number.MAX_SAFE_INTEGER + 1 },
      { ...message, runId: 'wrong' },
      { ...message, incarnationId: 'wrong' },
      { ...message, extra: true },
    ])
      expect(runnerMessageInput.safeParse(invalid).success).toBe(false);
  });
  it('validates strict acknowledgements and every observation variant including exact fingerprints', () => {
    const ack = { ...scope, acceptedSequence: 1, duplicate: false };
    expect(runnerAckInput.parse(ack)).toEqual(ack);
    expect(runnerAckInput.safeParse({ ...ack, extra: true }).success).toBe(false);
    expect(runnerAckInput.safeParse({ ...ack, acceptedSequence: 0 }).success).toBe(false);
    for (const variant of [
      { status: 'pending' },
      { status: 'decided', decision: 'approve' },
      { status: 'decided', decision: 'deny' },
      { status: 'unavailable', reason: 'expired' },
      { status: 'unavailable', reason: 'invalidated' },
      { status: 'unavailable', reason: 'inactive' },
      { status: 'unavailable', reason: 'consumed' },
    ]) {
      const observation = { ...identity, ...variant };
      expect(approvalObservationInput.parse(observation)).toEqual(observation);
      expect(approvalObservationInput.safeParse({ ...observation, extra: true }).success).toBe(
        false,
      );
    }
    for (const fingerprint of ['a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)])
      expect(
        approvalObservationInput.safeParse({ ...identity, fingerprint, status: 'pending' }).success,
      ).toBe(false);
    expect(
      approvalObservationInput.safeParse({ ...identity, status: 'pending', decision: 'approve' })
        .success,
    ).toBe(false);
    expect(approvalObservationInput.safeParse({ ...identity, status: 'decided' }).success).toBe(
      false,
    );
  });
});

describe('turnEnded usage', () => {
  const turnId = '00000000-0000-4000-8000-000000000009';
  it('parses an old turnEnded without usage, and one with usage', () => {
    const base = { type: 'turnEnded', turnId, outcome: 'completed', error: null };
    expect(liveEventInput.parse(base)).toEqual(base);
    const usage = { scope: 'thread', input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
    expect(liveEventInput.parse({ ...base, usage })).toEqual({ ...base, usage });
    expect(() => liveEventInput.parse({ ...base, usage: { ...usage, input: -1 } })).toThrow();
    expect(() => liveEventInput.parse({ ...base, usage: { ...usage, extra: 1 } })).toThrow();
  });
});
