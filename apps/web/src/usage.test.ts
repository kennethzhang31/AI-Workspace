import type { TokenUsageBucket, WorkspaceState } from '@ai-workspace/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentNamer,
  bucketUsage,
  compactTokens,
  gridValue,
  projectUsage,
  usageByAgent,
} from './usage';

const row = (hour: string, over: Partial<TokenUsageBucket> = {}): TokenUsageBucket => ({
  sessionId: 's1',
  runtime: 'codex',
  hour,
  input: 100,
  output: 20,
  cacheRead: 7,
  cacheWrite: 3,
  ...over,
});
const original = process.env.TZ;
afterEach(() => {
  if (original === undefined) delete process.env.TZ;
  else process.env.TZ = original;
});
const total = (rows: ReturnType<typeof bucketUsage>) =>
  rows.reduce((sum, bucket) => sum + bucket.total, 0);

describe('compactTokens', () => {
  it('uses three significant digits', () => {
    expect(compactTokens(0)).toBe('0');
    expect(compactTokens(842)).toBe('842');
    expect(compactTokens(12_400)).toBe('12.4k');
    expect(compactTokens(1_240_000)).toBe('1.24M');
    expect(compactTokens(1000)).toBe('1k');
    expect(compactTokens(999_999)).toBe('1M');
    expect(compactTokens(123_456)).toBe('123k');
  });
});

describe('gridValue', () => {
  it('picks a round value the data reaches', () => {
    expect(gridValue(0)).toBeNull();
    expect(gridValue(7)).toBe(5);
    expect(gridValue(1900)).toBe(1000);
    expect(gridValue(2000)).toBe(2000);
    expect(gridValue(48_000)).toBe(20_000);
  });
});

describe('bucketUsage', () => {
  it('makes 24 hourly buckets ending at the current hour, with empty ones', () => {
    const now = Date.parse('2026-11-03T10:30:00Z');
    const buckets = bucketUsage(
      [
        row('2026-11-03T10:00:00.000Z'),
        row('2026-11-03T10:00:00.000Z', { runtime: 'claude', input: 5, output: 5 }),
        row('2026-11-03T10:00:00.000Z', { runtime: 'opencode', input: 2, output: 1 }),
        row('2026-11-02T11:00:00.000Z'),
        row('2026-11-02T10:00:00.000Z'),
      ],
      '24h',
      now,
    );
    expect(buckets).toHaveLength(24);
    expect(buckets[23]).toMatchObject({
      codex: 120,
      claude: 10,
      opencode: 3,
      total: 133,
      cached: 30,
    });
    expect(buckets[0]).toMatchObject({ total: 120 });
    expect(total(buckets)).toBe(253);
    expect(buckets[1]?.total).toBe(0);
  });

  it('buckets 7d and 30d by local day and counts only rows in range', () => {
    process.env.TZ = 'America/Los_Angeles';
    const now = new Date(2026, 10, 3, 9, 0).getTime();
    // 07:00Z is 23:00 on Nov 2 in Los Angeles; 08:00Z is Nov 3 00:00 local.
    const week = bucketUsage(
      [row('2026-11-03T07:00:00.000Z'), row('2026-11-03T08:00:00.000Z')],
      '7d',
      now,
    );
    expect(week).toHaveLength(7);
    expect(week[5]?.total).toBe(120);
    expect(week[6]?.total).toBe(120);
    // 30 days back from Nov 3 starts on Oct 5 local: Oct 4 is out, Oct 5 is in.
    const month = bucketUsage(
      [row('2026-10-04T12:00:00.000Z'), row('2026-10-05T12:00:00.000Z')],
      '30d',
      now,
    );
    expect(month).toHaveLength(30);
    expect(month[0]?.total).toBe(120);
    expect(total(month)).toBe(120);
  });

  it('keeps one bucket per calendar day across a daylight-saving change', () => {
    process.env.TZ = 'America/New_York';
    // 2026-11-01 has 25 hours in New York; 2026-03-08 has 23.
    const fall = bucketUsage([], '7d', new Date(2026, 10, 3, 12).getTime());
    expect(fall.map((bucket) => new Date(bucket.start).getDate())).toEqual([
      28, 29, 30, 31, 1, 2, 3,
    ]);
    const spring = bucketUsage([], '30d', new Date(2026, 2, 10, 12).getTime());
    expect(spring).toHaveLength(30);
    expect(new Set(spring.map((bucket) => bucket.start)).size).toBe(30);
    expect(spring.every((bucket) => new Date(bucket.start).getHours() === 0)).toBe(true);
    const week = bucketUsage(
      [row('2026-03-08T06:00:00.000Z')],
      '7d',
      new Date(2026, 2, 10, 12).getTime(),
    );
    expect(total(week)).toBe(120);
  });
});

describe('project usage and by-agent grouping', () => {
  const state = {
    projects: [],
    sessions: [
      { id: 's1', projectId: 'p1', title: 'a', createdAt: '' },
      { id: 's2', projectId: 'p1', title: 'b', createdAt: '', parentSessionId: 's1' },
      { id: 's3', projectId: 'p2', title: 'c', createdAt: '' },
    ],
    runs: [],
    approvals: [],
    activity: [],
    agents: [
      { sessionId: 's1', agentName: 'Reviewer' },
      { sessionId: 's2', agentName: 'Reviewer' },
    ],
    tokenUsage: [
      row('2026-11-03T10:00:00.000Z', { sessionId: 's1' }),
      row('2026-11-03T10:00:00.000Z', { sessionId: 's2', input: 50, output: 0 }),
      row('2026-11-03T10:00:00.000Z', { sessionId: 's3' }),
      row('2026-11-03T09:00:00.000Z', { sessionId: 's1', runtime: 'claude', input: 1, output: 1 }),
    ],
  } as unknown as WorkspaceState;
  it('keeps only the project sessions, and groups them by agent', () => {
    const rows = projectUsage(state, { id: 'p1' } as never);
    expect(rows.map((item) => item.sessionId)).toEqual(['s1', 's2', 's1']);
    const now = Date.parse('2026-11-03T11:00:00Z');
    const items = usageByAgent(rows, '7d', now, agentNamer(state));
    expect(items.map((item) => [item.runtime, item.name, item.total])).toEqual([
      ['codex', 'Reviewer', 170],
      ['claude', 'Reviewer', 2],
    ]);
    const plain = usageByAgent(rows, '24h', now, () => null);
    expect(plain.map((item) => item.name)).toEqual(['Codex', 'Claude Code']);
  });
});
