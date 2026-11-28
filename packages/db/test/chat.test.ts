import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { CHAT_LIMITS } from '@ai-workspace/shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Store } from '../src/index.js';

let directory: string, store: Store;
const models = ['test-model', 'other-model'];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'chat-store-'));
  store = new Store(join(directory, 'db.sqlite'));
});
afterEach(async () => {
  store.close();
  await rm(directory, { recursive: true, force: true });
});
const create = () => store.chat.create({ modelId: models[0] }, models);
const begin = (id: string, content = 'Hello') =>
  store.chat.begin(id, { content, modelId: models[1] }, models);

it('retains transcript, model and identity when moved to an existing project and reopened', async () => {
  const chat = create(),
    project = await store.createProject({ name: 'Notes', instructions: 'Use evidence.' });
  const attempt = begin(chat.id, '  First\nquestion  ');
  const response = store.chat.checkpoint(
    chat.id,
    attempt.assistantMessage.id,
    'Exact\nanswer ☀',
    'complete',
  );
  store.chat.move(chat.id, { projectId: project.id });
  const expected = store.chat.get(chat.id);
  expect(expected.conversation).toMatchObject({
    id: chat.id,
    title: 'First question',
    modelId: models[1],
    projectId: project.id,
  });
  expect(expected.messages[1]).toEqual(response);
  expect(store.state().sessions).toEqual([]);
  store.close();
  store = new Store(join(directory, 'db.sqlite'));
  expect(store.chat.get(chat.id)).toEqual(expected);
  const next = begin(chat.id);
  expect(next.history).toEqual([
    { role: 'system', content: 'Use evidence.' },
    { role: 'user', content: '  First\nquestion  ' },
    { role: 'assistant', content: 'Exact\nanswer ☀' },
    { role: 'user', content: 'Hello' },
  ]);
  await store.updateProject(project.id, { instructions: 'New instructions' });
  expect(next.history[0]?.content).toBe('Use evidence.');
});
it('uses the committed active lock across independent connections; opening never recovers it', () => {
  const chat = create(),
    attempt = begin(chat.id);
  const other = new Store(join(directory, 'db.sqlite'));
  try {
    expect(other.chat.get(chat.id).conversation.activeResponseId).toBe(attempt.assistantMessage.id);
    expect(() =>
      other.chat.begin(chat.id, { content: 'Overlap', modelId: models[0] }, models),
    ).toThrow('active');
    expect(store.chat.get(chat.id).messages).toHaveLength(2);
  } finally {
    other.close();
  }
});
it('guards checkpoints and terminal cleanup by exact response ID and rejects active transfers', async () => {
  const chat = create(),
    attempt = begin(chat.id),
    project = await store.createProject({ name: 'Target' });
  expect(() => store.chat.move(chat.id, { projectId: project.id })).toThrow('active');
  store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Partial', 'interrupted');
  const next = begin(chat.id);
  expect(() =>
    store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Stale', 'complete'),
  ).toThrow('Stale');
  expect(store.chat.get(chat.id).conversation.activeResponseId).toBe(next.assistantMessage.id);
  expect(next.history).toEqual([{ role: 'user', content: 'Hello' }]);
});
it('explicit recovery preserves partial replies and excludes interrupted/failed pairs from history', () => {
  const chat = create(),
    attempt = begin(chat.id);
  store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Durable fragment');
  store.chat.recover();
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({
    content: 'Durable fragment',
    status: 'interrupted',
    errorCode: 'engine_restarted',
  });
  const next = begin(chat.id, 'Next');
  expect(next.history).toEqual([{ role: 'user', content: 'Next' }]);
  store.chat.checkpoint(
    chat.id,
    next.assistantMessage.id,
    'Failed fragment',
    'failed',
    'provider_protocol',
  );
  expect(begin(chat.id, 'Last').history).toEqual([{ role: 'user', content: 'Last' }]);
});
it('rejects bounds, missing config, model and unknown fields without writing user or assistant messages', () => {
  const chat = create();
  for (const input of [
    { content: 'x', modelId: 'unknown' },
    { content: 'x', modelId: models[0], tools: [] },
    { content: 'x'.repeat(16001), modelId: models[0] },
    { content: '界'.repeat(16000), modelId: models[0] },
    { content: '\ud800', modelId: models[0] },
  ])
    expect(() => store.chat.begin(chat.id, input, models)).toThrow();
  expect(() => store.chat.begin(chat.id, { content: 'x', modelId: models[0] }, [])).toThrow(
    'not configured',
  );
  expect(() => store.chat.create({ modelId: models[0] }, [])).toThrow();
  expect(store.chat.get(chat.id).messages).toEqual([]);
});
it('validates serialized history before committing a new pair', () => {
  const chat = create();
  for (let i = 0; i < 4; i++) {
    const attempt = begin(chat.id, 'x'.repeat(1000));
    store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'y'.repeat(64000), 'complete');
  }
  const snapshot = store.chat.get(chat.id);
  expect(() => begin(chat.id, 'z'.repeat(16000))).toThrow('history limit');
  expect(store.chat.get(chat.id)).toEqual(snapshot);
});
it('returns explicit keyset pagination without loading transcripts', () => {
  for (let i = 0; i < 101; i++) create();
  const first = store.chat.list(),
    last = store.chat.list(first.nextCursor ?? undefined);
  expect(first.conversations).toHaveLength(100);
  expect(last.conversations).toHaveLength(1);
  expect(last.nextCursor).toBeNull();
  expect(new Set([...first.conversations, ...last.conversations].map((row) => row.id)).size).toBe(
    101,
  );
});
it('rejects a send over the history message count without silently dropping older pairs', () => {
  const chat = create();
  for (let i = 0; i < 50; i++) {
    const attempt = begin(chat.id, `Question ${i}`);
    store.chat.checkpoint(chat.id, attempt.assistantMessage.id, `Answer ${i}`, 'complete');
  }
  const snapshot = store.chat.get(chat.id);
  expect(() => begin(chat.id)).toThrow('history limit');
  expect(store.chat.get(chat.id)).toEqual(snapshot);
});
it.each(['assistant-insert', 'lock-update'])(
  'rolls back the entire begin transaction on %s failure',
  (stage) => {
    const chat = create(),
      before = store.chat.get(chat.id);
    store.sqlite.exec(
      stage === 'assistant-insert'
        ? "CREATE TRIGGER fail_chat_begin BEFORE INSERT ON chat_messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT,'injected begin failure'); END"
        : "CREATE TRIGGER fail_chat_begin BEFORE UPDATE ON chat_conversations WHEN NEW.active_response_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected begin failure'); END",
    );
    expect(() => begin(chat.id, 'Must not leave half a pair')).toThrow('injected begin failure');
    expect(store.chat.get(chat.id)).toEqual(before);
    store.sqlite.exec('DROP TRIGGER fail_chat_begin');
    expect(begin(chat.id).userMessage.sequence).toBe(1);
  },
);
it.each(['streaming', 'complete'] as const)(
  'rolls back message output and lock together on %s checkpoint failure',
  (status) => {
    const chat = create(),
      attempt = begin(chat.id);
    store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Previous committed output');
    const before = store.chat.get(chat.id);
    store.sqlite.exec(
      "CREATE TRIGGER fail_chat_finish BEFORE UPDATE ON chat_conversations BEGIN SELECT RAISE(ABORT,'injected checkpoint failure'); END",
    );
    expect(() =>
      store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Uncommitted output', status),
    ).toThrow('injected checkpoint failure');
    expect(store.chat.get(chat.id)).toEqual(before);
    store.sqlite.exec('DROP TRIGGER fail_chat_finish');
    store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Final output', 'complete');
    expect(store.chat.conversation(chat.id).activeResponseId).toBeNull();
  },
);
it.each(['begin', 'move'])(
  'serializes begin/%s across workers at a real SQLite immediate-lock barrier',
  async (operation) => {
    const chat = create(),
      project = await store.createProject({ name: 'Contention target' });
    const barrier = new Int32Array(new SharedArrayBuffer(4));
    const workers = [true, false].map(
      (holdLock) =>
        new Worker(new URL('./chat-worker.mjs', import.meta.url), {
          workerData: {
            filename: join(directory, 'db.sqlite'),
            id: chat.id,
            projectId: project.id,
            holdLock,
            operation: holdLock ? 'begin' : operation,
            barrier: barrier.buffer,
          },
        }),
    );
    const [first, second] = workers;
    if (!first || !second) throw new Error('Missing workers');
    const next = (worker: Worker) =>
      new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error('Worker barrier timeout'));
        }, 4000);
        const success = (value: unknown) => {
          cleanup();
          resolve(value);
        };
        const failure = (error: Error) => {
          cleanup();
          reject(error);
        };
        const cleanup = () => {
          clearTimeout(timer);
          worker.off('message', success);
          worker.off('error', failure);
        };
        worker.once('message', success);
        worker.once('error', failure);
      });
    try {
      expect(await Promise.all(workers.map(next))).toEqual([{ type: 'ready' }, { type: 'ready' }]);
      const locked = next(first);
      first.postMessage('go');
      expect(await locked).toEqual({ type: 'locked' });
      expect(store.chat.get(chat.id).messages).toEqual([]);
      const blocked = next(second);
      second.postMessage('go');
      expect(await blocked).toEqual({ type: 'error', code: 'SQLITE_BUSY' });
      const committed = next(first);
      Atomics.store(barrier, 0, 1);
      Atomics.notify(barrier, 0);
      expect(await committed).toEqual({ type: 'committed' });
      const conflict = next(second);
      second.postMessage('go');
      expect(await conflict).toEqual({ type: 'error', code: 409 });
      expect(store.chat.get(chat.id).messages).toHaveLength(2);
      expect(store.chat.conversation(chat.id)).toMatchObject({
        projectId: null,
        activeResponseId: store.chat.get(chat.id).messages[1]?.id,
      });
    } finally {
      Atomics.store(barrier, 0, 1);
      Atomics.notify(barrier, 0);
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  },
);

it('deletes a conversation with its messages, refuses while a response is active, and reports unknown chats', () => {
  const chat = create(),
    other = create();
  const attempt = begin(chat.id, 'Still here?');
  expect(() => store.chat.delete(chat.id)).toThrow('Chat response active');
  store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Yes', 'complete');
  expect(store.chat.get(chat.id).messages).toHaveLength(2);
  store.chat.delete(chat.id);
  expect(() => store.chat.conversation(chat.id)).toThrow('Chat not found');
  expect(store.sqlite.prepare('SELECT COUNT(*) AS n FROM chat_messages').get()).toEqual({ n: 0 });
  expect(store.chat.conversation(other.id).id).toBe(other.id);
  expect(() => store.chat.delete(chat.id)).toThrow('Chat not found');
});

it('stores thinking beside the answer on checkpoint and enforces its own byte cap', () => {
  const chat = create(),
    attempt = begin(chat.id);
  const saved = store.chat.checkpoint(
    chat.id,
    attempt.assistantMessage.id,
    'Answer',
    'complete',
    null,
    'Reasoning ☀',
  );
  expect(saved).toMatchObject({ content: 'Answer', thinking: 'Reasoning ☀' });
  expect(store.chat.get(chat.id).messages[1]).toEqual(saved);
  expect(() =>
    store.chat.checkpoint(
      chat.id,
      attempt.assistantMessage.id,
      'Answer',
      'complete',
      null,
      'x'.repeat(256 * 1024 + 1),
    ),
  ).toThrow('Response limit');
  expect(store.chat.get(chat.id).messages[1]).toEqual(saved);
});
it('leaves saved thinking untouched when a checkpoint omits it', () => {
  const chat = create(),
    attempt = begin(chat.id);
  store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Partial', 'streaming', null, 'Kept');
  store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Done', 'complete');
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({
    content: 'Done',
    status: 'complete',
    thinking: 'Kept',
  });
});
it('saves tool calls, leaves them untouched when omitted, bounds their size and keeps them out of history', () => {
  const chat = create(),
    attempt = begin(chat.id);
  expect(attempt.userMessage.tools).toEqual([]);
  const call = {
    id: 'call_1',
    name: 'get_current_time',
    arguments: '{}',
    status: 'ok' as const,
    result: '2026-01-01T00:00:00.000Z',
  };
  store.chat.checkpoint(
    chat.id,
    attempt.assistantMessage.id,
    'Partial',
    'streaming',
    null,
    undefined,
    [call],
  );
  expect(store.chat.get(chat.id).messages[1]?.tools).toEqual([call]);
  expect(() =>
    store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'x', 'streaming', null, undefined, [
      { ...call, result: 'x'.repeat(CHAT_LIMITS.toolsBytes) },
    ]),
  ).toThrow('Response limit');
  store.chat.checkpoint(chat.id, attempt.assistantMessage.id, 'Done', 'complete');
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({ content: 'Done', tools: [call] });
  expect(begin(chat.id, 'Next').history).toEqual([
    { role: 'user', content: 'Hello' },
    { role: 'assistant', content: 'Done' },
    { role: 'user', content: 'Next' },
  ]);
});
it('keeps streamed thinking through recovery as interrupted', () => {
  const chat = create(),
    attempt = begin(chat.id);
  store.chat.checkpoint(
    chat.id,
    attempt.assistantMessage.id,
    'Partial',
    'streaming',
    null,
    'Thought so far',
  );
  store.chat.recover();
  expect(store.chat.get(chat.id).messages[1]).toMatchObject({
    status: 'interrupted',
    errorCode: 'engine_restarted',
    content: 'Partial',
    thinking: 'Thought so far',
  });
});
it('migrates existing chat messages with empty thinking and keeps their content', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-thinking-migration-'));
  try {
    const migrations = join(directory, 'before-0027');
    await mkdir(join(migrations, 'meta'), { recursive: true });
    const source = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(source)).filter((name) => name.endsWith('.sql')))
      await copyFile(new URL(file, source), join(migrations, file));
    const journal = JSON.parse(await readFile(new URL('meta/_journal.json', source), 'utf8')) as {
      entries: { tag: string }[];
    };
    expect(journal.entries.at(-1)?.tag).toBe('0036_opencode_live_runs');
    await writeFile(
      join(migrations, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, -8) }),
    );
    const filename = join(directory, 'legacy.sqlite');
    const legacy = new Database(filename);
    migrate(drizzle(legacy), { migrationsFolder: migrations });
    const time = '2026-11-01T00:00:00.000Z';
    legacy.exec(
      `INSERT INTO chat_conversations VALUES ('c1', NULL, 'Old', 'test-model', NULL, '${time}', '${time}');
       INSERT INTO chat_messages (id, conversation_id, sequence, role, status, content, model_id, error_code, created_at, updated_at)
         VALUES ('m1', 'c1', 1, 'user', 'complete', 'Question', 'test-model', NULL, '${time}', '${time}'),
                ('m2', 'c1', 2, 'assistant', 'complete', 'Old answer', 'test-model', NULL, '${time}', '${time}');`,
    );
    legacy.close();
    store.close();
    store = new Store(filename);
    expect(store.chat.get('c1').messages).toEqual([
      expect.objectContaining({ id: 'm1', content: 'Question', thinking: '', tools: [] }),
      expect.objectContaining({ id: 'm2', content: 'Old answer', thinking: '', tools: [] }),
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
