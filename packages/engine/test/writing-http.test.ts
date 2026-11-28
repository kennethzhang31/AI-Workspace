import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import type { WritingEvent, WritingProposal } from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatProvider } from '../src/chat.js';
import { createApp } from '../src/index.js';
import { createLibraryEngine, type LibraryEngine } from '../src/library.js';
import { createWritingAi } from '../src/writing.js';

const sse = (...chunks: unknown[]) =>
  new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
const delta = (value: unknown, finish: string | null = null) => ({
  choices: [{ index: 0, delta: value, finish_reason: finish }],
});
const answer = (...text: string[]) =>
  sse(...text.map((part) => delta({ content: part })), delta({}, 'stop'));

let dir: string;
let store: Store;
let lib: LibraryEngine;
let app: ReturnType<typeof createApp>;
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
let runtimes: { runtime: string; available: boolean; detail: string }[];

const FIC = 'Naruto/Fics/Dawn';
const CH = `${FIC}/Chapters/01 One.md`;
const NOTE = '## Valley\n> gist: The fight\n\nHe stood.\n\nSecond paragraph.\n';
const put = (path: string, content: string) => {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), content);
};
const call = (path: string, body?: unknown) =>
  app.request(`http://127.0.0.1:3001${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Host: '127.0.0.1:3001', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const json = async <T>(response: Response) => (await response.json()) as T;
const events = async (response: Response): Promise<WritingEvent[]> =>
  (await response.text())
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const data = block.split('\n').find((line) => line.startsWith('data: '));
      return JSON.parse((data ?? '').slice(6)) as WritingEvent;
    });
const version = () => lib.read(CH).version;
const run = (extra: Record<string, unknown> = {}) =>
  call('/api/v1/library/ai/run', {
    action: 'continue',
    path: CH,
    offset: NOTE.length,
    baseVersion: version(),
    ...extra,
  });
const last = (list: WritingEvent[]) =>
  list[list.length - 1] as Extract<WritingEvent, { proposal: WritingProposal }>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'writing-http-'));
  store = new Store(':memory:');
  lib = createLibraryEngine({ store, watch: false });
  lib.setRoot({ root: dir });
  put(`${FIC}/Fic.md`, '---\nfandoms: [Naruto]\nrating: T\n---\n## Style\nDry.\n');
  put(CH, NOTE);
  lib.setRoot({ root: dir });
  fetcher = vi.fn<typeof fetch>(async () => answer('Then ', 'he ran.'));
  const chatProvider: ChatProvider = {
    baseUrl: 'https://provider.invalid/v1',
    apiKey: 'key',
    models: ['m1', 'm2'],
    fetch: fetcher,
  };
  runtimes = [
    { runtime: 'claude', available: false, detail: 'Claude Code not found' },
    { runtime: 'codex', available: true, detail: '' },
  ];
  app = createApp({
    store,
    writing: lib,
    writingAi: createWritingAi({
      store,
      library: lib,
      chatProvider,
      runtimes: async () => runtimes,
      createAgent: () => ({
        turn: async (options) => {
          options.handlers.delta('m', 'assistant', 'From codex.');
          return { status: 'completed', error: null };
        },
        close: async () => {},
      }),
    }),
  });
});
afterEach(() => {
  lib.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('settings', () => {
  it('defaults to the first Chat model and round-trips', async () => {
    const config = await json<{
      settings: { actions: Record<string, { backend: string; model: string | null }> };
      backends: { backend: string; available: boolean; models: string[] }[];
    }>(await call('/api/v1/library/ai/config'));
    expect(config.settings.actions.draft).toEqual({ backend: 'chat', model: 'm1' });
    expect(config.backends.map((item) => [item.backend, item.available])).toEqual([
      ['chat', true],
      ['claude', false],
      ['codex', true],
      ['opencode', false],
    ]);
    expect(config.backends[0]?.models).toEqual(['m1', 'm2']);
    const choice = { backend: 'codex', model: null };
    const next = { actions: { draft: choice, improve: choice, check: choice, extract: choice } };
    expect((await call('/api/v1/library/ai/settings', next)).status).toBe(200);
    const again = await json<{ settings: typeof next }>(await call('/api/v1/library/ai/config'));
    expect(again.settings).toEqual(next);
    const bad = { actions: { ...next.actions, draft: { backend: 'chat', model: 'nope' } } };
    expect((await call('/api/v1/library/ai/settings', bad)).status).toBe(400);
    expect((await call('/api/v1/library/ai/settings', { actions: {} })).status).toBe(400);
  });
});

describe('running an action', () => {
  it('streams a proposal, saves it, and applies it on accept', async () => {
    const response = await run();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const list = await events(response);
    expect(list.map((event) => event.event)).toEqual([
      'proposal.started',
      'proposal.delta',
      'proposal.delta',
      'proposal.completed',
    ]);
    const done = last(list).proposal;
    expect(done).toMatchObject({
      status: 'ready',
      output: 'Then he ran.',
      backend: 'chat',
      model: 'm1',
      baseVersion: version(),
    });
    expect(done.context.map((section) => section.label)).toContain('Scene card');
    expect(existsSync(join(dir, '.studio', 'proposals', `${done.id}.json`))).toBe(true);
    const sent = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(sent.messages[0].content).toContain('Rating: T');
    expect(sent.tools.map((tool: { function: { name: string } }) => tool.function.name)).toContain(
      'read_note',
    );
    const listed = await json<{ proposals: WritingProposal[] }>(
      await call(`/api/v1/library/ai/proposals?path=${encodeURIComponent(CH)}`),
    );
    expect(listed.proposals.map((item) => item.id)).toEqual([done.id]);

    const accepted = await call('/api/v1/library/ai/accept', {
      proposalId: done.id,
      text: 'Then he ran.',
      baseVersion: version(),
    });
    expect(accepted.status).toBe(200);
    expect(lib.read(CH).content).toBe(`${NOTE}\nThen he ran.`);
    expect((await json<{ version: string }>(accepted)).version).toBe(version());
    // The proposal is used up, and the note's history keeps the earlier text.
    expect(
      (
        await call('/api/v1/library/ai/accept', {
          proposalId: done.id,
          text: 'x',
          baseVersion: version(),
        })
      ).status,
    ).toBe(409);
    expect(lib.history(CH)).toHaveLength(1);
  });
  it('refuses an accept when the note changed, and a run on stale text', async () => {
    const stale = version();
    const done = last(await events(await run())).proposal;
    put(CH, `${NOTE}Edited elsewhere.\n`);
    const refused = await call('/api/v1/library/ai/accept', {
      proposalId: done.id,
      text: 'Then he ran.',
      baseVersion: version(),
    });
    expect(refused.status).toBe(409);
    expect((await json<{ code: string }>(refused)).code).toBe('conflict');
    expect(readFileSync(join(dir, CH), 'utf8')).toBe(`${NOTE}Edited elsewhere.\n`);
    expect((await run({ baseVersion: stale })).status).toBe(409);
  });
  it('replaces the selection on improve, and inserts beats under the card', async () => {
    fetcher.mockImplementationOnce(async () => answer('Better words.'));
    const from = NOTE.indexOf('He stood.');
    const improved = last(
      await events(
        await run({ action: 'improve', offset: from, selection: { from, to: from + 9 } }),
      ),
    ).proposal;
    expect(improved.original).toBe('He stood.');
    expect(improved.range).toEqual({ from, to: from + 9 });
    await call('/api/v1/library/ai/accept', {
      proposalId: improved.id,
      text: 'Better words.',
      baseVersion: version(),
    });
    expect(lib.read(CH).content).toBe(NOTE.replace('He stood.', 'Better words.'));

    fetcher.mockImplementationOnce(async () => answer('1. He arrives\n2. He fights'));
    const beats = last(
      await events(await run({ action: 'draft', mode: 'beats', offset: 0 })),
    ).proposal;
    const accepted = await call('/api/v1/library/ai/accept', {
      proposalId: beats.id,
      text: beats.output,
      baseVersion: version(),
    });
    expect(accepted.status).toBe(200);
    expect(
      lib
        .read(CH)
        .content.startsWith(
          '## Valley\n> gist: The fight\n> beats:\n> - He arrives\n> - He fights\n\nBetter words.',
        ),
    ).toBe(true);
  });
  it('allows one run per note, and stops it on request', async () => {
    fetcher.mockImplementationOnce(
      async (_url, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(`data: ${JSON.stringify(delta({ content: 'Half' }))}\n\n`),
              );
              init?.signal?.addEventListener(
                'abort',
                () => controller.error(new Error('stopped')),
                {
                  once: true,
                },
              );
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    );
    const first = await run();
    const reader = first.body?.getReader();
    const chunk = await reader?.read();
    const started = JSON.parse(
      new TextDecoder().decode(chunk?.value).split('data: ')[1] ?? '{}',
    ) as {
      proposal: WritingProposal;
    };
    expect(started.proposal.status).toBe('streaming');
    const second = await run();
    expect(second.status).toBe(409);
    expect((await json<{ code: string }>(second)).code).toBe('busy');
    expect(
      (await call('/api/v1/library/ai/stop', { proposalId: started.proposal.id })).status,
    ).toBe(200);
    let rest = '';
    for (let part = await reader?.read(); part && !part.done; part = await reader?.read())
      rest += new TextDecoder().decode(part.value);
    expect(rest).toContain('proposal.failed');
    expect(rest).toContain('"status":"interrupted"');
    expect(
      (await call('/api/v1/library/ai/stop', { proposalId: started.proposal.id })).status,
    ).toBe(404);
    // Free again, and the stopped text can still be discarded.
    expect(
      (await call('/api/v1/library/ai/discard', { proposalId: started.proposal.id })).status,
    ).toBe(200);
    expect((await run()).status).toBe(200);
  });
  it('shows a refusal as a result and discards a proposal', async () => {
    fetcher.mockImplementationOnce(async () => answer());
    const refused = last(await events(await run())).proposal;
    expect(refused.status).toBe('refused');
    expect(
      (
        await call('/api/v1/library/ai/accept', {
          proposalId: refused.id,
          text: 'x',
          baseVersion: version(),
        })
      ).status,
    ).toBe(409);
    const ready = last(await events(await run())).proposal;
    expect((await call('/api/v1/library/ai/discard', { proposalId: ready.id })).status).toBe(200);
    const listed = await json<{ proposals: WritingProposal[] }>(
      await call(`/api/v1/library/ai/proposals?path=${encodeURIComponent(CH)}`),
    );
    expect(listed.proposals.find((item) => item.id === ready.id)?.status).toBe('discarded');
    expect(
      (
        await call('/api/v1/library/ai/accept', {
          proposalId: ready.id,
          text: 'x',
          baseVersion: version(),
        })
      ).status,
    ).toBe(409);
  });
  it('uses the backend picked for one run, and refuses an unavailable one', async () => {
    const codex = last(
      await events(await run({ backend: { backend: 'codex', model: null } })),
    ).proposal;
    expect(codex).toMatchObject({ backend: 'codex', output: 'From codex.', status: 'ready' });
    expect(fetcher).not.toHaveBeenCalled();
    const missing = await run({ backend: { backend: 'claude', model: null } });
    expect(missing.status).toBe(503);
    expect((await json<{ code: string }>(missing)).code).toBe('backend_unavailable');
    expect((await run({ backend: { backend: 'chat', model: 'zzz' } })).status).toBe(503);
  });
  it('rejects bad requests', async () => {
    expect((await run({ path: 'Naruto/Canon/x.md' })).status).toBeGreaterThanOrEqual(400);
    expect((await run({ action: 'rewrite' })).status).toBe(400);
    expect((await run({ action: 'nope' })).status).toBe(400);
    expect((await run({ extra: 1 })).status).toBe(400);
    expect((await call('/api/v1/library/ai/discard', { proposalId: 'not-a-uuid' })).status).toBe(
      400,
    );
  });

  it('puts drafted prose before the next heading with a blank line between', async () => {
    const note = '## One\n\n## Two\n\nLater.\n';
    put(CH, note);
    fetcher.mockImplementationOnce(async () => answer('Prose for one.'));
    const draft = last(
      await events(await run({ action: 'draft', mode: 'prose', offset: 0 })),
    ).proposal;
    await call('/api/v1/library/ai/accept', {
      proposalId: draft.id,
      text: draft.output,
      baseVersion: version(),
    });
    expect(lib.read(CH).content).toBe('## One\n\nProse for one.\n\n## Two\n\nLater.\n');
  });
  it('continues inside a paragraph on the same line, matching the preview', async () => {
    put(CH, '## S\n\nHe stood here and left.\n\nNext.\n');
    const offset = '## S\n\nHe stood'.length;
    fetcher.mockImplementationOnce(async () => answer('quietly'));
    const proposal = last(await events(await run({ offset }))).proposal;
    expect(proposal.lead).toBe(' ');
    await call('/api/v1/library/ai/accept', {
      proposalId: proposal.id,
      text: proposal.output,
      baseVersion: version(),
    });
    expect(lib.read(CH).content).toBe('## S\n\nHe stood quietly here and left.\n\nNext.\n');
  });
  it('applies the range the person saw in a CRLF note', async () => {
    const crlf = '## S\r\n\r\nHe stood.\r\n\r\nSecond paragraph.\r\n';
    put(CH, crlf);
    const lf = crlf.replace(/\r\n/g, '\n');
    const from = lf.indexOf('Second');
    fetcher.mockImplementationOnce(async () => answer('Second, better.'));
    const proposal = last(
      await events(
        await run({
          action: 'improve',
          offset: from,
          selection: { from, to: from + 'Second paragraph.'.length },
        }),
      ),
    ).proposal;
    expect(proposal.original).toBe('Second paragraph.');
    const accepted = await call('/api/v1/library/ai/accept', {
      proposalId: proposal.id,
      text: 'Second, better.',
      baseVersion: version(),
    });
    expect(accepted.status).toBe(200);
    expect(lib.read(CH).content).toBe('## S\n\nHe stood.\n\nSecond, better.\n');
  });
  it('keeps the whitespace around a replaced selection', async () => {
    put(CH, 'Intro\n\n## S\n\nHe stood.\n');
    const content = lib.read(CH).content;
    const from = content.indexOf('\n\nHe stood.');
    fetcher.mockImplementationOnce(async () => answer('He sat.'));
    const proposal = last(
      await events(
        await run({
          action: 'improve',
          offset: from,
          selection: { from, to: content.length - 1 },
        }),
      ),
    ).proposal;
    await call('/api/v1/library/ai/accept', {
      proposalId: proposal.id,
      text: 'He sat.',
      baseVersion: version(),
    });
    expect(lib.read(CH).content).toBe('Intro\n\n## S\n\nHe sat.\n');
  });
  it('frees the note when the client disconnects', async () => {
    fetcher.mockImplementationOnce(
      async (_url, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(`data: ${JSON.stringify(delta({ content: 'Half' }))}\n\n`),
              );
              init?.signal?.addEventListener('abort', () => controller.error(new Error('gone')), {
                once: true,
              });
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    );
    const gone = new AbortController();
    const response = await app.request('http://127.0.0.1:3001/api/v1/library/ai/run', {
      method: 'POST',
      headers: { Host: '127.0.0.1:3001', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'continue', path: CH, offset: 0, baseVersion: version() }),
      signal: gone.signal,
    });
    await response.body?.getReader().read();
    expect((await run()).status).toBe(409);
    gone.abort();
    let status = 409;
    for (let i = 0; i < 100 && status === 409; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      status = (await run()).status;
    }
    expect(status).toBe(200);
  });
  it('does not keep the note locked when the proposal cannot be saved', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    symlinkSync(outside, join(dir, '.studio'));
    expect((await run()).status).toBe(403);
    rmSync(join(dir, '.studio'));
    rmSync(outside, { recursive: true, force: true });
    expect((await run()).status).toBe(200);
  });
  it('checks the model for a runtime backend', async () => {
    for (const model of ['--dangerously-skip-permissions', '-m', 'a b', 'x;y']) {
      const refused = await run({ backend: { backend: 'codex', model } });
      expect(refused.status, model).toBe(400);
    }
    const good = last(
      await events(await run({ backend: { backend: 'codex', model: 'gpt-5.1-codex:high' } })),
    ).proposal;
    expect(good.model).toBe('gpt-5.1-codex:high');
    const choice = { backend: 'codex', model: '--bad' };
    const settings = {
      actions: { draft: choice, improve: choice, check: choice, extract: choice },
    };
    expect((await call('/api/v1/library/ai/settings', settings)).status).toBe(400);
  });
});
