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
import type {
  CheckIssue,
  ExtractReportOp,
  WritingAcceptOpsResult,
  WritingChapterSummary,
  WritingEvent,
  WritingProposal,
} from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatProvider } from '../src/chat.js';
import { createApp } from '../src/index.js';
import { createLibraryEngine, type LibraryEngine } from '../src/library.js';
import { createWritingAi } from '../src/writing.js';
import {
  assemble,
  canonPoint,
  chapterTitle,
  ficScope,
  filterStateLines,
  hiddenStateLine,
} from '../src/writing-context.js';
import {
  addAlias,
  appendToSection,
  applyExtractOps,
  extractJson,
  parseCheck,
  parseExtract,
} from '../src/writing-continuity.js';
import { vaultTools } from '../src/writing-tools.js';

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
let reply: string;
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;

const FIC = 'Naruto/Fics/Dawn';
const CH1 = `${FIC}/Chapters/01 One.md`;
const CH2 = `${FIC}/Chapters/02 Two.md`;
const SASUKE = 'Naruto/Canon/Characters/Sasuke.md';
const OVERRIDE = `${FIC}/Characters/Sasuke.md`;
const SCENE = '## Valley\n> characters: [[Sasuke]]\n\nSasuke stood with his left arm bare.\n';
const put = (path: string, content: string) => {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), content);
  lib.setRoot({ root: dir });
};
const read = (path: string) => readFileSync(join(dir, path), 'utf8');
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
const run = async (extra: Record<string, unknown>, path = CH1) => {
  const list = await events(
    await call('/api/v1/library/ai/run', {
      action: 'check',
      path,
      offset: 5,
      baseVersion: lib.read(path).version,
      ...extra,
    }),
  );
  return (list[list.length - 1] as Extract<WritingEvent, { proposal: WritingProposal }>).proposal;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'writing-continuity-'));
  store = new Store(':memory:');
  lib = createLibraryEngine({ store, watch: false });
  lib.setRoot({ root: dir });
  put(
    SASUKE,
    '---\ntype: character\naliases: [Uchiha]\n---\n## Personality\nTerse.\n## State\n- left arm: whole\n- left arm: lost — since [[Valley II]]\n',
  );
  put('Naruto/Canon/Timeline/Valley I.md', '---\ntype: event\norder: 10\n---\nThey met.\n');
  put('Naruto/Canon/Timeline/Valley II.md', '---\ntype: event\norder: 20\n---\nHe lost the arm.\n');
  put('Naruto/Canon/Timeline/Epilogue.md', '---\ntype: event\norder: 30\n---\nSECRET-ENDING.\n');
  put('Naruto/Canon/Places/Konoha.md', '---\ntype: place\n---\n## Description\nA village.\n');
  put('Bleach/Canon/Characters/Ichigo.md', '---\ntype: character\n---\n## Personality\nLoud.\n');
  put(
    `${FIC}/Fic.md`,
    '---\nfandoms: [Naruto]\nrating: T\ncanon_point: "[[Valley I]]"\n---\n## Style\nDry.\n',
  );
  put(CH1, SCENE);
  put(CH2, '## Later\n\nHe walked on.\n');
  lib.setRoot({ root: dir });
  reply = '{"issues":[]}';
  fetcher = vi.fn<typeof fetch>(async () => answer(reply));
  const chatProvider: ChatProvider = {
    baseUrl: 'https://provider.invalid/v1',
    apiKey: 'key',
    models: ['m1'],
    fetch: fetcher,
  };
  app = createApp({
    store,
    writing: lib,
    writingAi: createWritingAi({ store, library: lib, chatProvider, runtimes: async () => [] }),
  });
});
afterEach(() => {
  lib.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('canon_point', () => {
  const prompt = (action: 'check' | 'draft' = 'draft', scene = SCENE) => {
    put(CH1, scene);
    return assemble({ library: lib, path: CH1, offset: 5, action, mode: 'prose' });
  };
  it('hides State lines and events after the cut-off, and keeps earlier ones', () => {
    const { prompt: text } = prompt();
    expect(text).toContain('left arm: whole');
    expect(text).not.toContain('lost');
    const linked = prompt('draft', `${SCENE}\n[[Epilogue]] and [[Valley I]] and [[Valley II]]`);
    expect(linked.prompt).not.toContain('SECRET-ENDING');
    expect(linked.prompt).not.toContain('He lost the arm');
    expect(linked.sections.find((section) => section.label === 'Notes')?.sources).toContain(
      'Naruto/Canon/Timeline/Valley I.md',
    );
  });
  it('never hides notes of the fic itself', () => {
    put(`${FIC}/Characters/Mira.md`, '---\ntype: event\norder: 99\n---\nMira-note.\n');
    const text = prompt('draft', `${SCENE}\n[[Mira]]`).prompt;
    expect(text).toContain('Mira-note.');
  });
  it('moves the cut-off along with the canon point', () => {
    put(`${FIC}/Fic.md`, '---\nfandoms: [Naruto]\ncanon_point: "[[Valley II]]"\n---\n');
    expect(prompt().prompt).toContain('lost');
    expect(prompt().prompt).not.toContain('SECRET-ENDING');
  });
  it('passes free text through without filtering', () => {
    put(`${FIC}/Fic.md`, '---\nfandoms: [Naruto]\ncanon_point: after the war\n---\n');
    const result = prompt();
    expect(result.system).toContain('Canon point: after the war');
    expect(result.prompt).toContain('lost');
    expect(canonPoint(lib, FIC).cutoffs.size).toBe(0);
    // A link that is not a dated event is free text too.
    put(`${FIC}/Fic.md`, '---\nfandoms: [Naruto]\ncanon_point: "[[Konoha]]"\n---\n');
    expect(canonPoint(lib, FIC).cutoffs.size).toBe(0);
    expect(prompt().prompt).toContain('lost');
  });
  it('cuts each fandom of a crossover at its own event', () => {
    put('Bleach/Canon/Timeline/Arc A.md', '---\ntype: event\norder: 5\n---\n');
    put('Bleach/Canon/Timeline/Arc B.md', '---\ntype: event\norder: 15\n---\n');
    const fic = 'Crossovers/Both';
    put(
      `${fic}/Fic.md`,
      '---\nfandoms: [Naruto, Bleach]\ncanon_point:\n  - "[[Valley II]]"\n  - "[[Arc A]]"\n---\n',
    );
    const point = canonPoint(lib, fic);
    expect(Object.fromEntries(point.cutoffs)).toEqual({ Naruto: 20, Bleach: 5 });
    const scope = ficScope(lib, fic);
    expect(scope.has('Naruto/Canon/Timeline/Valley II.md')).toBe(true);
    expect(scope.has('Naruto/Canon/Timeline/Epilogue.md')).toBe(false);
    expect(scope.has('Bleach/Canon/Timeline/Arc A.md')).toBe(true);
    expect(scope.has('Bleach/Canon/Timeline/Arc B.md')).toBe(false);
  });
  it('makes the vault tools refuse hidden events', async () => {
    const tools = vaultTools(lib, CH1);
    const tool = (name: string) => tools.find((item) => item.name === name);
    const signal = new AbortController().signal;
    await expect(
      tool('read_note')?.run({ path: 'Naruto/Canon/Timeline/Epilogue.md' }, signal),
    ).rejects.toThrow('after this fic');
    await expect(
      tool('backlinks')?.run({ path: 'Naruto/Canon/Timeline/Epilogue.md' }, signal),
    ).rejects.toThrow('Hidden');
    expect(await tool('search_vault')?.run({ query: 'SECRET' }, signal)).toBe('No matching notes.');
    const listed = await tool('list_notes')?.run({ folder: 'Naruto/Canon/Timeline' }, signal);
    expect(listed).toContain('Valley I.md');
    expect(listed).not.toContain('Epilogue');
  });
});

describe('timeline template', () => {
  it('has an order field for events only', () => {
    const event = lib.create({
      kind: 'canon-note',
      fandom: 'Naruto',
      title: 'Arc',
      type: 'Timeline',
    });
    expect(read(event.path)).toContain('type: event\norder:\n');
    const place = lib.create({
      kind: 'canon-note',
      fandom: 'Naruto',
      title: 'Spot',
      type: 'Places',
    });
    expect(read(place.path)).not.toContain('order');
  });
});

describe('canon check', () => {
  it('reads JSON leniently', () => {
    expect(extractJson('Sure!\n```json\n{"a": {"b": "}"}}\n```\nDone.')).toEqual({ a: { b: '}' } });
    expect(extractJson('{nope} then {"ok": 1}')).toEqual({ ok: 1 });
    expect(extractJson('no json')).toBeNull();
  });
  it('keeps issues whose quote is not in the passage, marked unlocated', () => {
    const issues = parseCheck(
      JSON.stringify({
        issues: [
          {
            quote: 'left arm bare',
            problem: 'Arm',
            notes: ['Sasuke', 'Nowhere'],
            severity: 'error',
          },
          { quote: 'not there', problem: 'Other', severity: 'odd', suggestion: 'Fix' },
          { problem: '' },
        ],
      }),
      'his left arm bare',
      (name) => (name === 'Sasuke' ? SASUKE : null),
    ) as CheckIssue[];
    expect(issues).toHaveLength(2);
    expect(issues[0]).toEqual({
      quote: 'left arm bare',
      problem: 'Arm',
      notes: [SASUKE],
      severity: 'error',
    });
    expect(issues[1]).toMatchObject({ severity: 'warning', suggestion: 'Fix', unlocated: true });
    expect(parseCheck('{"issues": 3}', '', () => null)).toBeNull();
  });
  it('runs through the API, tells the model divergences are intentional, and cannot be accepted', async () => {
    reply = `Here you go:\n\`\`\`json\n{"issues":[{"quote":"left arm bare","problem":"Canon says lost","notes":["${SASUKE}"],"severity":"error"}]}\n\`\`\``;
    const proposal = await run({ scope: 'chapter' });
    expect(proposal.status).toBe('ready');
    expect(proposal.report).toEqual({
      issues: [
        {
          quote: 'left arm bare',
          problem: 'Canon says lost',
          notes: [SASUKE],
          severity: 'error',
        },
      ],
    });
    const sent = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(sent.messages[0].content).toContain('Canon point: [[Valley I]]');
    expect(sent.messages[1].content).toContain('intentional, not errors');
    expect(sent.messages[1].content).toContain(`Path: ${SASUKE}`);
    const refused = await call('/api/v1/library/ai/accept', {
      proposalId: proposal.id,
      text: 'x',
      baseVersion: lib.read(CH1).version,
    });
    expect(refused.status).toBe(400);
    expect(
      (await call('/api/v1/library/ai/accept', { proposalId: proposal.id, ops: [0] })).status,
    ).toBe(400);
    expect((await call('/api/v1/library/ai/discard', { proposalId: proposal.id })).status).toBe(
      200,
    );
  });
  it('fails with bad_output and keeps the raw text', async () => {
    reply = 'The passage looks fine to me.';
    const proposal = await run({});
    expect(proposal).toMatchObject({
      status: 'failed',
      error: 'bad_output',
      output: 'The passage looks fine to me.',
    });
  });
});

describe('extract to the bible', () => {
  const ctx = () => ({ library: lib, fic: FIC, chapter: CH1, inScope: ficScope(lib, FIC).has });
  const report = (ops: unknown[]) => {
    const parsed = parseExtract(JSON.stringify({ ops }), ctx());
    expect(parsed).not.toBeNull();
    return parsed as { ops: ExtractReportOp[]; rejected: string[] };
  };
  const state = { kind: 'state', note: SASUKE, attribute: 'left arm', value: 'bare' };

  it('redirects a canon note to the fic override and never writes Canon/', () => {
    const before = read(SASUKE);
    const { ops } = report([state]);
    expect(ops[0]).toMatchObject({ target: OVERRIDE, creates: true, baseVersion: null });
    const result = applyExtractOps(lib, { fic: FIC, chapter: CH1 }, ops, [0]);
    expect(result).toEqual({ applied: [{ index: 0, path: OVERRIDE }], failed: [] });
    expect(read(SASUKE)).toBe(before);
    const override = read(OVERRIDE);
    // The override replaces the whole State section, so canon's lines are carried over.
    expect(override).toContain('canon: "[[Naruto/Canon/Characters/Sasuke]]"');
    expect(override).toContain('- left arm: whole');
    expect(override.trimEnd().endsWith(`- left arm: bare — since [[${FIC}/Chapters/01 One]]`)).toBe(
      true,
    );
    expect(existsSync(join(dir, 'Naruto/Canon/Characters/Sasuke.md'))).toBe(true);
  });
  it('rejects notes outside the fic and its fandoms, and bad changes', () => {
    const { ops, rejected } = report([
      { kind: 'state', note: 'Bleach/Canon/Characters/Ichigo.md', attribute: 'a', value: 'b' },
      { kind: 'state', note: 'No Such Note', attribute: 'a', value: 'b' },
      { kind: 'section', note: SASUKE, heading: 'H', text: '## sneaky' },
      { kind: 'alias', note: CH1, alias: 'x' },
      { kind: 'wat' },
      { kind: 'new_note', title: '../Evil', type: 'character', summary: '' },
    ]);
    expect(ops).toEqual([]);
    expect(rejected).toHaveLength(6);
    expect(parseExtract('{"ops": "no"}', ctx())).toBeNull();
    expect(parseExtract(JSON.stringify({ ops: new Array(51).fill(state) }), ctx())).toBeNull();
  });
  it('hides notes past the canon point from extraction', () => {
    const { ops, rejected } = report([
      { kind: 'alias', note: 'Naruto/Canon/Timeline/Epilogue.md', alias: 'End' },
    ]);
    expect(ops).toEqual([]);
    expect(rejected[0]).toContain('outside');
  });
  it('adds sections, aliases and new notes', () => {
    const { ops } = report([
      { kind: 'section', note: 'Konoha', heading: 'Description', text: 'Walls were rebuilt.' },
      { kind: 'alias', note: SASUKE, alias: 'The Avenger' },
      { kind: 'new_note', title: 'Mira', type: 'character', summary: 'A young medic.' },
      { kind: 'new_note', title: 'Mira', type: 'character', summary: '' },
    ]);
    expect(ops.map((op) => op.target)).toEqual([
      `${FIC}/Places/Konoha.md`,
      OVERRIDE,
      `${FIC}/Characters/Mira.md`,
    ]);
    const result = applyExtractOps(lib, { fic: FIC, chapter: CH1 }, ops, [0, 1, 2]);
    expect(result.failed).toEqual([]);
    expect(read(`${FIC}/Places/Konoha.md`)).toContain('A village.\n\nWalls were rebuilt.');
    expect(read(OVERRIDE)).toContain('Uchiha');
    expect(read(OVERRIDE)).toContain('The Avenger');
    const mira = read(`${FIC}/Characters/Mira.md`);
    expect(mira).toContain('type: character');
    expect(mira).toContain('## Summary\nA young medic.\n\n## Appearance');
    expect(mira).toContain('role: supporting');
    expect(mira).toContain('## Wound & Lie');
    expect(mira).not.toContain('canon:');
    expect(read('Naruto/Canon/Places/Konoha.md')).not.toContain('Walls');
  });
  it('applies the rest when one note changed meanwhile', () => {
    put(OVERRIDE, '---\ntype: character\ncanon: "[[Naruto/Canon/Characters/Sasuke]]"\n---\n');
    lib.setRoot({ root: dir });
    const { ops } = report([
      state,
      { kind: 'new_note', title: 'Mira', type: 'character', summary: '' },
    ]);
    expect(ops[0]).toMatchObject({ target: OVERRIDE, creates: false });
    put(
      OVERRIDE,
      '---\ntype: character\ncanon: "[[Naruto/Canon/Characters/Sasuke]]"\n---\nEdited.\n',
    );
    const result = applyExtractOps(lib, { fic: FIC, chapter: CH1 }, ops, [0, 1, 5]);
    expect(result.applied).toEqual([{ index: 1, path: `${FIC}/Characters/Mira.md` }]);
    expect(result.failed.map((item) => item.index)).toEqual([0, 5]);
    expect(result.failed[0]?.error).toContain('changed');
    expect(read(OVERRIDE)).toBe(
      '---\ntype: character\ncanon: "[[Naruto/Canon/Characters/Sasuke]]"\n---\nEdited.\n',
    );
    // Applied changes are not applied twice.
    expect(applyExtractOps(lib, { fic: FIC, chapter: CH1 }, ops, [1]).failed[0]?.error).toBe(
      'Already applied',
    );
  });
  it('edits sections and aliases as text', () => {
    expect(appendToSection('## A\none\n\n## B\ntwo\n', 'a', 'x')).toBe(
      '## A\none\nx\n\n## B\ntwo\n',
    );
    expect(appendToSection('## A\none\n', 'C', 'x', { inherited: 'old' })).toBe(
      '## A\none\n\n## C\nold\nx\n',
    );
    // A value for an empty "- Label:" line fills it, whatever the case.
    expect(appendToSection('## V\n- Never says:\n- Fear:\n', 'V', '- never SAYS: sorry')).toBe(
      '## V\n- Never says: sorry\n- Fear:\n',
    );
    expect(appendToSection('## V\n- Fear: dark\n', 'V', '- Fear: heights')).toBe(
      '## V\n- Fear: dark\n- Fear: heights\n',
    );
    expect(appendToSection('## V\n- Fear:\n  - dark\n', 'V', '- Fear: heights')).toBe(
      '## V\n- Fear:\n  - dark\n- Fear: heights\n',
    );
    expect(addAlias('body', 'Al', ['Base'])).toBe('---\naliases: ["Base","Al"]\n---\nbody');
    expect(addAlias('---\naliases: [Al]\n---\nbody', 'al')).toBe('---\naliases: [Al]\n---\nbody');
  });
  it('runs through the API and accepts chosen changes', async () => {
    reply = JSON.stringify({ ops: [state, { kind: 'alias', note: SASUKE, alias: 'Avenger' }] });
    const proposal = await run({ action: 'extract', scope: 'chapter' });
    expect(proposal.status).toBe('ready');
    const ops = (proposal.report as { ops: ExtractReportOp[] }).ops;
    expect(ops.map((op) => op.preview)).toEqual([
      `Sasuke › State: - left arm: bare — since [[${FIC}/Chapters/01 One]]`,
      'Sasuke › alias: Avenger (a fic note is created)',
    ]);
    const text = await call('/api/v1/library/ai/accept', {
      proposalId: proposal.id,
      text: 'x',
      baseVersion: lib.read(CH1).version,
    });
    expect(text.status).toBe(400);
    const accepted = await call('/api/v1/library/ai/accept', { proposalId: proposal.id, ops: [0] });
    expect(await json<WritingAcceptOpsResult>(accepted)).toEqual({
      applied: [{ index: 0, path: OVERRIDE }],
      failed: [],
    });
    const again = await json<WritingAcceptOpsResult>(
      await call('/api/v1/library/ai/accept', { proposalId: proposal.id, ops: [0, 1] }),
    );
    expect(again.applied.map((item) => item.index)).toEqual([1]);
    expect(again.failed).toEqual([{ index: 0, error: 'Already applied' }]);
    const listed = await json<{ proposals: WritingProposal[] }>(
      await call(`/api/v1/library/ai/proposals?path=${encodeURIComponent(CH1)}`),
    );
    expect(listed.proposals[0]?.status).toBe('accepted');
  });
});

describe('chapter summaries', () => {
  const stored = (chapter: string, summary: string, version = lib.read(chapter).version) =>
    lib.summaries.write(
      chapter,
      JSON.stringify({
        title: chapterTitle(lib.read(chapter).content),
        version,
        summary,
        model: 'm',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
  const THREE = `${FIC}/Chapters/03 Three.md`;
  const FOUR = `${FIC}/Chapters/04 Four.md`;
  beforeEach(() => {
    put(THREE, '## S\n\nx\n');
    put(FOUR, '## S\n\nHe came back.\n');
    lib.setRoot({ root: dir });
  });
  const earlier = (budget?: number) =>
    assemble({
      library: lib,
      path: FOUR,
      offset: 5,
      action: 'continue',
      ...(budget ? { budget } : {}),
    });

  it('stores a summary through the API and reports its status', async () => {
    reply = 'He walked on.';
    const proposal = await run({ action: 'summarize' }, CH2);
    expect(proposal).toMatchObject({ status: 'accepted', output: 'He walked on.' });
    expect(fetcher.mock.calls.length).toBe(1);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).tools).toBeUndefined();
    const file = JSON.parse(read(`.studio/summaries/${CH2}.json`));
    expect(file).toMatchObject({
      version: lib.read(CH2).version,
      summary: 'He walked on.',
      model: 'm1',
    });
    const status = async () =>
      (
        await json<{ chapters: WritingChapterSummary[] }>(
          await call(`/api/v1/library/ai/summaries?path=${encodeURIComponent(CH1)}`),
        )
      ).chapters.map((item) => [item.path.split('/').pop(), item.status]);
    expect(await status()).toEqual([
      ['01 One.md', 'none'],
      ['02 Two.md', 'current'],
      ['03 Three.md', 'none'],
      ['04 Four.md', 'none'],
    ]);
    put(CH2, '## Later\n\nChanged.\n');
    expect((await status())[1]).toEqual(['02 Two.md', 'stale']);
  });
  it('is confined to the Library', () => {
    expect(() => lib.summaries.write('../x.md', '{}')).toThrow();
    expect(lib.summaries.read(CH1)).toBeNull();
    mkdirSync(join(dir, '.studio'), { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    symlinkSync(outside, join(dir, '.studio', 'summaries'));
    expect(() => stored(CH1, 'x')).toThrow();
    expect(existsSync(join(outside, FIC))).toBe(false);
    rmSync(outside, { recursive: true, force: true });
  });
  it('puts cached summaries in the context, in order, labelling stale ones', () => {
    stored(CH1, 'SUMMARY-ONE');
    stored(CH2, 'SUMMARY-TWO', 'old-version');
    stored(THREE, 'SUMMARY-THREE');
    const result = earlier();
    const text = result.prompt;
    // The previous scene is in chapter 3, so its summary is not repeated.
    expect(text).toContain('SUMMARY-ONE');
    expect(text.indexOf('SUMMARY-ONE')).toBeLessThan(text.indexOf('SUMMARY-TWO'));
    expect(text).not.toContain('SUMMARY-THREE');
    expect(text).toContain('02 Two (stale');
    expect(result.sections.find((section) => section.label === 'Earlier chapters')).toMatchObject({
      sources: [CH1, CH2],
      stale: [CH2],
    });
  });
  it('cuts the oldest summaries first when over budget', () => {
    stored(CH1, `SUMMARY-ONE ${'a'.repeat(200)}`);
    stored(CH2, `SUMMARY-TWO ${'b'.repeat(200)}`);
    const full = earlier();
    const budget = full.system.length + full.prompt.length - 150;
    const cut = earlier(budget);
    expect(cut.prompt).not.toContain('SUMMARY-ONE');
    expect(cut.prompt).toContain('SUMMARY-TWO');
    expect(cut.sections.find((item) => item.label === 'Earlier chapters')?.sources).toEqual([CH2]);
  });
});

describe('review fixes', () => {
  const signal = new AbortController().signal;
  const tool = (name: string) => vaultTools(lib, CH1).find((item) => item.name === name);
  const ctx = () => ({ library: lib, fic: FIC, chapter: CH1, inScope: ficScope(lib, FIC).has });
  const ops = (list: unknown[]) => {
    const parsed = parseExtract(JSON.stringify({ ops: list }), ctx());
    return parsed as { ops: ExtractReportOp[]; rejected: string[] };
  };

  it('hides State lines in what the vault tools return', async () => {
    const read = (await tool('read_note')?.run({ path: SASUKE }, signal)) as string;
    expect(read).toContain('left arm: whole');
    expect(read).toContain('Terse.');
    expect(read).not.toContain('lost');
    // A fic copy that carries a hidden line, and a line from a later chapter.
    put(
      OVERRIDE,
      `---\ntype: character\ncanon: "[[${SASUKE.replace(/\.md$/, '')}]]"\n---\n## State\n- arm: lost — since [[Valley II]]\n- eye: new — since [[${CH2.replace(/\.md$/, '')}]]\n- hair: short\n`,
    );
    const copy = (await tool('read_note')?.run({ path: OVERRIDE }, signal)) as string;
    expect(copy).toContain('hair: short');
    expect(copy).not.toContain('Valley II');
    expect(copy).not.toContain('eye: new');
    expect(await tool('search_vault')?.run({ query: 'lost' }, signal)).not.toContain('Sasuke.md');
    expect(await tool('search_vault')?.run({ query: 'short' }, signal)).toContain('hair: short');
    // Visible notes do not point at hidden ones through backlinks.
    expect(
      await tool('backlinks')?.run({ path: 'Naruto/Canon/Timeline/Valley I.md' }, signal),
    ).not.toContain('Valley II');
  });
  it('uses the last since on a line', () => {
    const hide = hiddenStateLine(lib, CH1);
    expect(hide('- a: b — since [[Valley I]] — since [[Valley II]]')).toBe(true);
    expect(hide('- a: b — since [[Valley II]] — since [[Valley I]]')).toBe(false);
    expect(
      filterStateLines(
        '## State\n- x — since [[Valley II]]\n## Other\n- y — since [[Valley II]]\n',
        hide,
      ),
    ).toBe('## State\n## Other\n- y — since [[Valley II]]\n');
  });
  it('ignores comments when filtering State lines', () => {
    const hide = hiddenStateLine(lib, CH1);
    const text = [
      '## Notes',
      '<!--',
      '## State',
      '-->',
      '- keep — since [[Valley II]]',
      '## State',
      '<!-- ## Other -->',
      '- gone — since [[Valley II]]',
      '- shown',
      '',
    ].join('\n');
    expect(filterStateLines(text, hide)).toBe(text.replace('- gone — since [[Valley II]]\n', ''));
  });
  it('strips since from changes and rejects bad titles, summaries and text', () => {
    const { ops: list } = ops([
      { kind: 'state', note: SASUKE, attribute: 'arm — since [[X]]', value: 'bare - since [[Y]]' },
    ]);
    expect(list[0]).toMatchObject({ attribute: 'arm', value: 'bare' });
    const { ops: kept, rejected } = ops([
      { kind: 'new_note', title: 'Sasuke', type: 'character', summary: '' },
      { kind: 'new_note', title: 'Konoha', type: 'place', summary: '' },
      { kind: 'new_note', title: 'Uchiha', type: 'character', summary: '' },
      { kind: 'new_note', title: 'A|B', type: 'item', summary: '' },
      { kind: 'new_note', title: 'Note.MD', type: 'item', summary: '' },
      { kind: 'new_note', title: 'Mira', type: 'character', summary: '## Heading' },
      { kind: 'new_note', title: 'Mira', type: 'character', summary: '```' },
      { kind: 'section', note: SASUKE, heading: 'H', text: 'a\n```\ncode' },
      { kind: 'new_note', title: 'Fine', type: 'item', summary: 'two\nlines' },
      { kind: 'new_note', title: 'FINE', type: 'item', summary: '' },
    ]);
    expect(kept.map((op) => op.kind === 'new_note' && op.summary)).toEqual(['two lines']);
    expect(rejected).toHaveLength(9);
    expect(rejected[0]).toContain('state or section');
  });
  it('reuses an existing fic note that stands in for the canon note', () => {
    put(
      `${FIC}/Characters/Young Sasuke.md`,
      `---\ntype: character\ncanon: "[[${SASUKE.replace(/\.md$/, '')}]]"\n---\n`,
    );
    const { ops: list } = ops([{ kind: 'alias', note: SASUKE, alias: 'Kid' }]);
    expect(list[0]).toMatchObject({ target: `${FIC}/Characters/Young Sasuke.md`, creates: false });
  });
  it('takes the next JSON object when the first lacks the key', () => {
    expect(extractJson('{"a":1} then {"issues":[]}', 'issues')).toEqual({ issues: [] });
    expect(extractJson('{"issues":{"x":{"ops":1}}}', 'ops')).toBeNull();
  });
  it('reads an unquoted canon_point, and warns when it cuts nothing', () => {
    put(`${FIC}/Fic.md`, '---\nfandoms: [Naruto]\ncanon_point: [[Valley I]]\n---\n');
    expect(Object.fromEntries(canonPoint(lib, FIC).cutoffs)).toEqual({ Naruto: 10 });
    put(
      `${FIC}/Fic.md`,
      '---\nfandoms: [Naruto, Bleach]\ncanon_point:\n  - [[Valley II]]\n  - [[Valley I]]\n---\n',
    );
    expect(Object.fromEntries(canonPoint(lib, FIC).cutoffs)).toEqual({ Naruto: 10 });
    put(`${FIC}/Fic.md`, '---\nfandoms: [Naruto]\ncanon_point: "[[Nowhere]]"\n---\n');
    const result = assemble({ library: lib, path: CH1, offset: 5, action: 'draft', mode: 'prose' });
    expect(result.system).toContain('Canon point: [[Nowhere]]');
    expect(
      result.sections.some((section) => section.label.startsWith('Warning: canon_point')),
    ).toBe(true);
  });
  it('treats a summary of another chapter at the same path as stale, and moves it on rename', async () => {
    const version = lib.read(CH2).version;
    const write = (title: string) =>
      lib.summaries.write(
        CH2,
        JSON.stringify({ title, version, summary: 'S', model: 'm', createdAt: 'x' }),
      );
    const status = async () =>
      (
        await json<{ chapters: WritingChapterSummary[] }>(
          await call(`/api/v1/library/ai/summaries?path=${encodeURIComponent(CH1)}`),
        )
      ).chapters.map((item) => item.status);
    write('Another chapter');
    expect(await status()).toEqual(['none', 'stale']);
    write('Later');
    expect(await status()).toEqual(['none', 'current']);
    lib.rename({ from: CH2, to: `${FIC}/Chapters/02 Renamed.md` });
    expect(existsSync(join(dir, `.studio/summaries/${FIC}/Chapters/02 Renamed.md.json`))).toBe(
      true,
    );
    expect(await status()).toEqual(['none', 'current']);
  });
});
