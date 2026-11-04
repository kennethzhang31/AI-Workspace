import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TokenUsage } from '@ai-workspace/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Store } from '../src/index.js';

let directory: string;
let store: Store;
let clock: Date;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aiws-usage-'));
  clock = new Date('2026-11-03T10:30:00.000Z');
  store = new Store(join(directory, 'state.sqlite'), () => clock);
});
afterEach(async () => {
  store.close();
  await rm(directory, { recursive: true, force: true });
});

const thread = (input: number, output: number, cacheRead = 0, cacheWrite = 0): TokenUsage => ({
  scope: 'thread',
  input,
  output,
  cacheRead,
  cacheWrite,
});
async function session() {
  const project = await store.createProject({ name: 'Repo', path: directory });
  const created = store.createSession({ projectId: project.id, title: 'S' });
  return created.id;
}
function turn(
  id: string,
  runtime: 'codex' | 'claude',
  threadId: string,
  usage?: TokenUsage,
  outcome: 'completed' | 'interrupted' = 'completed',
) {
  store.agent.beginTurn(id, { text: 'go', runtime, permission: 'auto' });
  store.agent.updateSession(id, { threadId });
  store.agent.finishTurn(id, outcome, null, usage);
}
const rows = () =>
  store.sqlite
    .prepare(
      'SELECT input_tokens AS input, output_tokens AS output, cache_read_tokens AS cacheRead, cache_write_tokens AS cacheWrite FROM agent_token_usage ORDER BY rowid',
    )
    .all();

it('records Codex totals as per-turn deltas, clamped per field, and a late update in the next turn', async () => {
  const id = await session();
  turn(id, 'codex', 't1', thread(100, 10, 40));
  // The second turn's total includes an update that arrived after the first turn ended.
  turn(id, 'codex', 't1', thread(300, 50, 40, 8));
  // A smaller total (compaction or reset) clamps to zero rather than going negative.
  turn(id, 'codex', 't1', thread(280, 70, 60, 8));
  expect(rows()).toEqual([
    { input: 100, output: 10, cacheRead: 40, cacheWrite: 0 },
    { input: 200, output: 40, cacheRead: 0, cacheWrite: 8 },
    { input: 0, output: 20, cacheRead: 20, cacheWrite: 0 },
  ]);
  // A new thread starts from zero again.
  turn(id, 'codex', 't2', thread(5, 1));
  expect(rows().at(-1)).toEqual({ input: 5, output: 1, cacheRead: 0, cacheWrite: 0 });
});

it('records Claude turn usage as is, and writes no row without usage', async () => {
  const id = await session();
  turn(id, 'claude', 'c1', { scope: 'turn', input: 7, output: 9, cacheRead: 3, cacheWrite: 2 });
  turn(id, 'claude', 'c1', { scope: 'turn', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
  turn(id, 'claude', 'c1', undefined, 'interrupted');
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toEqual({ input: 7, output: 9, cacheRead: 3, cacheWrite: 2 });
});

it('sums by UTC hour, session and runtime for 31 days, and deletes with the session', async () => {
  const id = await session();
  turn(id, 'claude', 'c1', { scope: 'turn', input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
  turn(id, 'claude', 'c1', { scope: 'turn', input: 3, output: 4, cacheRead: 5, cacheWrite: 6 });
  clock = new Date('2026-11-03T11:05:00.000Z');
  turn(id, 'claude', 'c1', { scope: 'turn', input: 10, output: 10, cacheRead: 0, cacheWrite: 0 });
  expect(store.state().tokenUsage).toEqual([
    {
      sessionId: id,
      runtime: 'claude',
      hour: '2026-11-03T10:00:00.000Z',
      input: 4,
      output: 6,
      cacheRead: 5,
      cacheWrite: 6,
    },
    {
      sessionId: id,
      runtime: 'claude',
      hour: '2026-11-03T11:00:00.000Z',
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
    },
  ]);
  clock = new Date('2026-12-10T00:00:00.000Z');
  expect(store.state().tokenUsage).toEqual([]);
  store.deleteSession(id, () => false);
  expect(rows()).toEqual([]);
});
