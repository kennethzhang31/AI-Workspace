import type { AgentRuntime, Project, TokenUsageBucket, WorkspaceState } from '@ai-workspace/shared';
import { useState } from 'react';
import { runtimeLabel } from './agent';

/** Token usage on the project page: pure bucketing and formatting, then the chart and rows. */
export type UsageRange = '24h' | '7d' | '30d';
export const USAGE_RANGES: UsageRange[] = ['24h', '7d', '30d'];
const RANGE_NAME: Record<UsageRange, string> = {
  '24h': 'the last 24 hours',
  '7d': 'the last 7 days',
  '30d': 'the last 30 days',
};
const HOUR = 3600_000;

export interface UsageBucketOut {
  /** Start of the bucket, in epoch milliseconds. */
  start: number;
  label: string;
  codex: number;
  claude: number;
  opencode: number;
  /** New tokens: input plus output. */
  total: number;
  /** Cache reads plus cache writes. */
  cached: number;
}

/** Usage rows that belong to this project's sessions, including its workers and coordinator. */
export function projectUsage(state: WorkspaceState, project: Project): TokenUsageBucket[] {
  const ids = new Set(
    state.sessions.filter((session) => session.projectId === project.id).map((s) => s.id),
  );
  return (state.tokenUsage ?? []).filter((row) => ids.has(row.sessionId));
}

/**
 * Bucket start times for a range, oldest first: 24 hourly buckets for 24h, otherwise one per
 * local calendar day. Days are built from calendar fields, so a 23- or 25-hour day is one bucket.
 */
function bucketStarts(range: UsageRange, now: number): number[] {
  if (range === '24h') {
    const first = Math.floor(now / HOUR) * HOUR - 23 * HOUR;
    return Array.from({ length: 24 }, (_, index) => first + index * HOUR);
  }
  const days = range === '7d' ? 7 : 30;
  const today = new Date(now);
  return Array.from({ length: days }, (_, index) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1 - index)).getTime(),
  );
}
function bucketLabel(range: UsageRange, start: number) {
  const date = new Date(start);
  return range === '24h'
    ? date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric' })
    : date.toLocaleDateString(undefined, {
        ...(range === '7d' ? { weekday: 'short' } : {}),
        month: 'short',
        day: 'numeric',
      });
}
/** A row is hourly (UTC); it belongs to the bucket its hour starts in. */
export function bucketUsage(
  rows: TokenUsageBucket[],
  range: UsageRange,
  now: number,
): UsageBucketOut[] {
  const starts = bucketStarts(range, now);
  const buckets: UsageBucketOut[] = starts.map((start) => ({
    start,
    label: bucketLabel(range, start),
    codex: 0,
    claude: 0,
    opencode: 0,
    total: 0,
    cached: 0,
  }));
  const end = range === '24h' ? (starts.at(-1) ?? 0) + HOUR : now + 1;
  for (const row of rows) {
    const at = Date.parse(row.hour);
    if (Number.isNaN(at) || at < (starts[0] ?? 0) || at >= end) continue;
    // Last bucket whose start is not after the row.
    let index = starts.length - 1;
    while (index > 0 && (starts[index] ?? 0) > at) index--;
    const bucket = buckets[index];
    if (!bucket) continue;
    const fresh = row.input + row.output;
    bucket[row.runtime] += fresh;
    bucket.total += fresh;
    bucket.cached += row.cacheRead + row.cacheWrite;
  }
  return buckets;
}

/** 842, 12.4k, 1.24M: three significant digits. */
export function compactTokens(value: number): string {
  let n = Math.max(0, Math.round(value));
  if (n < 1000) return String(n);
  const units = ['k', 'M', 'B'];
  let unit = 0;
  let scaled = n / 1000;
  const text = (v: number) => (v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : v.toFixed(0));
  while (Number(text(scaled)) >= 1000 && unit < units.length - 1) {
    scaled /= 1000;
    unit++;
  }
  n = scaled;
  return `${text(n)
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '')}${units[unit]}`;
}

/** The largest 1, 2 or 5 times a power of ten that the data reaches; null when there is none. */
export function gridValue(max: number): number | null {
  if (max < 1) return null;
  const power = 10 ** Math.floor(Math.log10(max));
  return ([5, 2, 1] as const).map((step) => step * power).find((value) => value <= max) ?? null;
}

export interface AgentUsage {
  key: string;
  runtime: AgentRuntime;
  name: string;
  total: number;
}
/** New tokens in the range, grouped by agent (runtime and name), largest first. */
export function usageByAgent(
  rows: TokenUsageBucket[],
  range: UsageRange,
  now: number,
  describe: (sessionId: string, runtime: AgentRuntime) => string | null,
): AgentUsage[] {
  const starts = bucketStarts(range, now);
  const first = starts[0] ?? 0;
  const end = range === '24h' ? (starts.at(-1) ?? 0) + HOUR : now + 1;
  const groups = new Map<string, AgentUsage>();
  for (const row of rows) {
    const at = Date.parse(row.hour);
    if (Number.isNaN(at) || at < first || at >= end) continue;
    const name = describe(row.sessionId, row.runtime) ?? runtimeLabel(row.runtime);
    const key = `${row.runtime}:${name}`;
    const group = groups.get(key) ?? { key, runtime: row.runtime, name, total: 0 };
    group.total += row.input + row.output;
    groups.set(key, group);
  }
  return [...groups.values()].filter((group) => group.total > 0).sort((a, b) => b.total - a.total);
}
/** The agent name of a session, from the state summaries. */
export function agentNamer(state: WorkspaceState) {
  const names = new Map(state.agents?.map((agent) => [agent.sessionId, agent.agentName]) ?? []);
  return (sessionId: string) => names.get(sessionId) ?? null;
}

export function UsageRangeToggle({
  range,
  onChange,
}: {
  range: UsageRange;
  onChange: (range: UsageRange) => void;
}) {
  return (
    <fieldset className="mode-toggle usage-range">
      <legend className="visually-hidden">Range</legend>
      {USAGE_RANGES.map((value) => (
        <label key={value}>
          <input
            type="radio"
            name="usage-range"
            checked={range === value}
            onChange={() => onChange(value)}
          />
          <span>{value}</span>
        </label>
      ))}
    </fieldset>
  );
}

const EMPTY_COPY =
  "No token usage yet. Usage is recorded from the next turn on; earlier turns weren't measured.";

export function UsageSection({
  rows,
  range,
  onRange,
  now,
}: {
  rows: TokenUsageBucket[];
  range: UsageRange;
  onRange: (range: UsageRange) => void;
  now: number;
}) {
  const [active, setActive] = useState<number | null>(null);
  const buckets = bucketUsage(rows, range, now);
  const max = Math.max(...buckets.map((bucket) => bucket.total), 0);
  const grid = gridValue(max);
  const sum = (pick: (bucket: UsageBucketOut) => number) =>
    buckets.reduce((all, bucket) => all + pick(bucket), 0);
  const chosen = active === null ? undefined : buckets[active];
  const shown = chosen ?? {
    label: `Last ${RANGE_NAME[range].replace('the last ', '')}`,
    total: sum((b) => b.total),
    cached: sum((b) => b.cached),
  };
  const peak = buckets.reduce((best, bucket) => (bucket.total > best.total ? bucket : best));
  const summary = `Use the left and right arrow keys to read each period. New tokens over ${RANGE_NAME[range]}: ${compactTokens(sum((b) => b.total))}, Codex ${compactTokens(sum((b) => b.codex))}, Claude Code ${compactTokens(sum((b) => b.claude))}, OpenCode ${compactTokens(sum((b) => b.opencode))}${peak.total ? `. Highest: ${peak.label}, ${compactTokens(peak.total)}` : ''}.`;
  const touch = (index: number) => setActive((current) => (current === index ? null : index));
  if (rows.length === 0) return <p className="empty compact">{EMPTY_COPY}</p>;
  return (
    <div className="usage">
      <div className="usage-head">
        <p className="usage-figure" aria-live="off">
          <strong>{compactTokens(shown.total)}</strong> <span>new tokens</span>
          <span className="usage-cached">{compactTokens(shown.cached)} cached</span>
        </p>
        <p className="usage-when">{shown.label}</p>
        <UsageRangeToggle
          range={range}
          onChange={(next) => {
            setActive(null);
            onRange(next);
          }}
        />
      </div>
      <div className="usage-chart">
        <div className="usage-axis" aria-hidden="true">
          {grid !== null && (
            <span style={{ bottom: `${(grid / max) * 100}%` }}>{compactTokens(grid)}</span>
          )}
        </div>
        <div
          className="usage-plot"
          role="img"
          aria-label={summary}
          data-active={active === null ? undefined : ''}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: arrow keys read out each column.
          tabIndex={0}
          onKeyDown={(event) => {
            const last = buckets.length - 1;
            const next =
              event.key === 'ArrowRight'
                ? Math.min((active ?? -1) + 1, last)
                : event.key === 'ArrowLeft'
                  ? Math.max((active ?? last + 1) - 1, 0)
                  : event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? last
                      : undefined;
            if (next === undefined) {
              if (event.key === 'Escape') setActive(null);
              return;
            }
            event.preventDefault();
            setActive(next);
          }}
          onBlur={() => setActive(null)}
          onPointerLeave={(event) => {
            if (event.pointerType === 'mouse') setActive(null);
          }}
        >
          {grid !== null && (
            <span className="usage-grid" style={{ bottom: `${(grid / max) * 100}%` }} />
          )}
          {buckets.map((bucket, index) => (
            // biome-ignore lint/a11y/noStaticElementInteractions: pointer readout; keys are on the plot.
            // biome-ignore lint/a11y/useKeyWithClickEvents: the plot handles the keyboard for all columns.
            <div
              key={bucket.start}
              className="usage-col"
              data-active={active === index ? '' : undefined}
              onPointerEnter={(event) => {
                if (event.pointerType === 'mouse') setActive(index);
              }}
              // A click, not a press: starting a page scroll on the chart must not select.
              onClick={(event) => {
                if ((event.nativeEvent as PointerEvent).pointerType !== 'mouse') touch(index);
              }}
            >
              <div
                className="usage-stack"
                style={{ height: `${(bucket.total / (max || 1)) * 100}%` }}
              >
                {bucket.codex > 0 && (
                  <span
                    className="usage-seg"
                    data-runtime="codex"
                    style={{ flexGrow: bucket.codex }}
                  />
                )}
                {bucket.claude > 0 && (
                  <span
                    className="usage-seg"
                    data-runtime="claude"
                    style={{ flexGrow: bucket.claude }}
                  />
                )}
                {bucket.opencode > 0 && (
                  <span
                    className="usage-seg"
                    data-runtime="opencode"
                    style={{ flexGrow: bucket.opencode }}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="usage-dates" aria-hidden="true">
        <span>{buckets[0]?.label}</span>
        <span>{buckets.at(-1)?.label}</span>
      </div>
      <div className="visually-hidden">
        <table>
          <caption>New tokens and cached tokens over {RANGE_NAME[range]}</caption>
          <thead>
            <tr>
              <th scope="col">Period</th>
              <th scope="col">Codex</th>
              <th scope="col">Claude Code</th>
              <th scope="col">OpenCode</th>
              <th scope="col">Cached</th>
            </tr>
          </thead>
          <tbody>
            {buckets.map((bucket) => (
              <tr key={bucket.start}>
                <th scope="row">{bucket.label}</th>
                <td>{bucket.codex}</td>
                <td>{bucket.claude}</td>
                <td>{bucket.opencode}</td>
                <td>{bucket.cached}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="usage-legend">
        <span className="runtime-mark" data-runtime="codex">
          Codex
        </span>
        <span className="runtime-mark" data-runtime="claude">
          Claude Code
        </span>
        <span className="runtime-mark" data-runtime="opencode">
          OpenCode
        </span>
      </div>
    </div>
  );
}

/** Rows for the side card: each agent's new tokens as a share of the largest. */
export function AgentUsageRows({ items }: { items: AgentUsage[] }) {
  const top = items[0]?.total ?? 1;
  return (
    <ul className="usage-agents">
      {items.map((item) => (
        <li key={item.key}>
          <span className="runtime-mark" data-runtime={item.runtime}>
            {item.name}
          </span>
          <span className="usage-agent-total">{compactTokens(item.total)}</span>
          <span className="usage-agent-bar" aria-hidden="true">
            <span data-runtime={item.runtime} style={{ width: `${(item.total / top) * 100}%` }} />
          </span>
        </li>
      ))}
    </ul>
  );
}
