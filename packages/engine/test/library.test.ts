import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createLibraryEngine, type LibraryEngine, MAJOR_HEADINGS } from '../src/library.js';

let dir: string;
let store: Store;
let lib: LibraryEngine;
const put = (path: string, content: string) => {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), content);
};
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    const { status, code } = error as { status?: number; code?: string };
    return code === 'exists' || code === 'conflict' ? code : status;
  }
  return undefined;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'library-'));
  store = new Store(':memory:');
  lib = createLibraryEngine({ store, watch: false });
  lib.setRoot({ root: dir });
});
afterEach(() => {
  lib.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('path confinement', () => {
  it('rejects unsafe paths', () => {
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    symlinkSync(outside, join(dir, 'Link'));
    for (const path of [
      '../x.md',
      '/etc/x.md',
      '.studio/x.md',
      'a/.hidden/x.md',
      'a\\b.md',
      'a//b.md',
      'x.txt',
    ])
      expect(
        code(() => lib.write({ path, content: 'x', baseVersion: null })),
        path,
      ).toBe(400);
    expect(code(() => lib.write({ path: 'Link/x.md', content: 'x', baseVersion: null }))).toBe(403);
    writeFileSync(join(outside, 'secret.md'), 'secret');
    symlinkSync(join(outside, 'secret.md'), join(dir, 'leak.md'));
    expect(code(() => lib.read('leak.md'))).toBe(403);
    rmSync(outside, { recursive: true, force: true });
  });
});

describe('proposal storage', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  it('keeps the newest files and refuses an unsafe .studio folder', () => {
    for (let n = 1; n <= 4; n++)
      lib.proposals.write(`00000000-0000-4000-8000-00000000000${n}`, `{"n":${n}}`, 3);
    expect(lib.proposals.ids()).toHaveLength(3);
    expect(lib.proposals.read(id)).toBeNull();
    expect(code(() => lib.proposals.read('../x'))).toBe(400);
    rmSync(join(dir, '.studio'), { recursive: true, force: true });
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    symlinkSync(outside, join(dir, '.studio'));
    expect(code(() => lib.proposals.write(id, '{}', 3))).toBe(403);
    rmSync(outside, { recursive: true, force: true });
  });
});

describe('writing and history', () => {
  it('creates, conflicts, snapshots and restores', () => {
    const first = lib.write({ path: 'A/Note.md', content: 'one', baseVersion: null });
    expect(code(() => lib.write({ path: 'A/Note.md', content: 'x', baseVersion: null }))).toBe(
      'exists',
    );
    const second = lib.write({ path: 'A/Note.md', content: 'two', baseVersion: first.version });
    expect(
      code(() => lib.write({ path: 'A/Note.md', content: 'three', baseVersion: first.version })),
    ).toBe('conflict');
    const [entry] = lib.history('A/Note.md');
    expect(entry).toBeDefined();
    lib.restore({ path: 'A/Note.md', id: entry?.id, baseVersion: second.version });
    expect(lib.read('A/Note.md').content).toBe('one');
    expect(lib.history('A/Note.md')).toHaveLength(2);
  });
  it('detects outside edits', () => {
    const { version } = lib.write({ path: 'N.md', content: 'a', baseVersion: null });
    writeFileSync(join(dir, 'N.md'), 'edited elsewhere');
    expect(code(() => lib.write({ path: 'N.md', content: 'b', baseVersion: version }))).toBe(
      'conflict',
    );
  });
});

describe('character templates', () => {
  const headings = (text: string) => [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  it('makes the Major template by default and the Minor one on request', () => {
    const major = lib.read(
      lib.create({ kind: 'canon-note', fandom: 'W', title: 'A', type: 'Characters' }).path,
    );
    expect(headings(major.content)).toEqual(MAJOR_HEADINGS);
    expect(major.frontmatter).toMatchObject({ type: 'character', role: 'supporting', age: '' });
    expect(Object.keys(major.frontmatter)).toEqual([
      'type',
      'aliases',
      'role',
      'age',
      'pronouns',
      'occupation',
      'affiliation',
      'origin',
    ]);
    const minor = lib.read(
      lib.create({
        kind: 'canon-note',
        fandom: 'W',
        title: 'B',
        type: 'Characters',
        template: 'minor',
      }).path,
    );
    expect(headings(minor.content)).toEqual([
      'Summary',
      'Appearance',
      'Voice',
      'Relationships',
      'State',
    ]);
    expect(minor.frontmatter.role).toBe('minor');
    expect(minor.outgoing.map((o) => o.target)).toEqual([]);
  });
  it('refuses a template on other types', () => {
    expect(
      code(() =>
        lib.create({
          kind: 'canon-note',
          fandom: 'W',
          title: 'P',
          type: 'Places',
          template: 'minor',
        }),
      ),
    ).toBe(400);
  });
  it('treats only closed comments outside code as comments', () => {
    put('W/Canon/Characters/D.md', '<!-- open [[A]]\n[[B]]');
    expect(lib.read('W/Canon/Characters/D.md').outgoing.map((o) => o.target)).toEqual(['A', 'B']);
    put('W/Canon/Characters/E.md', '`<!--` [[A]] <!-- [[B]] -->');
    expect(lib.read('W/Canon/Characters/E.md').outgoing.map((o) => o.target)).toEqual(['A']);
    put('W/Canon/Characters/F.md', '<!--\n```\n-->\n[[A]]\n```\n[[B]]\n```\n[[C]]');
    expect(lib.read('W/Canon/Characters/F.md').outgoing.map((o) => o.target)).toEqual(['A', 'C']);
  });
  it('scans many comments in linear time', () => {
    const started = performance.now();
    put('W/Canon/Characters/G.md', 'a [[X]] <!-- c -->\n'.repeat(20_000));
    const note = lib.read('W/Canon/Characters/G.md');
    expect(note.outgoing).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(1000);
  });
  it('ignores links inside HTML comments, even across lines', () => {
    put('W/Canon/Characters/C.md', 'a [[X]] <!-- [[Y]]\n[[Z]] --> b [[V]] <!-- [[Q]] --> [[R]]');
    expect(lib.read('W/Canon/Characters/C.md').outgoing.map((o) => o.target)).toEqual([
      'X',
      'V',
      'R',
    ]);
  });
});

describe('templates, links, search', () => {
  it('creates a fic, canon note and chapter', () => {
    const fic = lib.create({ kind: 'fic', fandom: 'Naruto', title: 'Dawn' });
    expect(fic.created).toEqual([
      'Naruto/Fics/Dawn/Fic.md',
      'Naruto/Fics/Dawn/Chapters/01 Chapter 1.md',
    ]);
    expect(lib.read(fic.path).frontmatter.fandoms).toEqual(['Naruto']);
    const note = lib.create({
      kind: 'canon-note',
      fandom: 'Naruto',
      title: 'Sasuke',
      type: 'Characters',
    });
    expect(note.path).toBe('Naruto/Canon/Characters/Sasuke.md');
    expect(lib.read(note.path).content).toContain('## Voice');
    expect(lib.read(note.path).outgoing.map((o) => o.target)).toEqual([]);
    const chapter = lib.create({ kind: 'chapter', fandom: 'Naruto', ficTitle: 'Dawn' });
    expect(chapter.path).toBe('Naruto/Fics/Dawn/Chapters/02 Chapter 2.md');
    expect(lib.create({ kind: 'fic', fandom: 'Crossovers', title: 'Mix' }).path).toBe(
      'Crossovers/Mix/Fic.md',
    );
    expect(code(() => lib.create({ kind: 'fic', fandom: 'a/b', title: 'x' }))).toBe(400);
  });
  it('resolves links preferring the same fandom and gives backlinks', () => {
    put('Naruto/Canon/Characters/Sasuke.md', '---\naliases: [Uchiha]\n---\nhi');
    put('Bleach/Canon/Characters/Sasuke.md', 'other');
    put('Bleach/Fics/F/Chapters/01 A.md', 'See [[Sasuke]]\n```\n[[Nope]]\n```');
    put('Naruto/Fics/F/Chapters/01 A.md', 'See [[Sasuke]] and [[Uchiha]] and [[Missing]]');
    lib.setRoot({ root: dir });
    expect(lib.resolve('Sasuke', 'Naruto/Fics/F/Chapters/01 A.md')).toBe(
      'Naruto/Canon/Characters/Sasuke.md',
    );
    expect(lib.resolve('Sasuke', 'Bleach/Fics/F/Chapters/01 A.md')).toBe(
      'Bleach/Canon/Characters/Sasuke.md',
    );
    expect(lib.resolve('Characters/Sasuke', 'Bleach/x.md')).toBe(
      'Bleach/Canon/Characters/Sasuke.md',
    );
    lib.setRoot({ root: dir });
    const note = lib.read('Naruto/Canon/Characters/Sasuke.md');
    expect(note.backlinks.map((b) => b.path)).toEqual(['Naruto/Fics/F/Chapters/01 A.md']);
    const chapter = lib.read('Naruto/Fics/F/Chapters/01 A.md');
    expect(chapter.outgoing.find((l) => l.target === 'Missing')?.path).toBeNull();
    expect(lib.read('Bleach/Fics/F/Chapters/01 A.md').outgoing.map((l) => l.target)).toEqual([
      'Sasuke',
    ]);
  });
  it('ranks title hits before body hits', () => {
    put('a/Body.md', 'mentions Sasuke here');
    put('a/Sasuke.md', 'x');
    lib.setRoot({ root: dir });
    const hits = lib.search('sasuke');
    expect(hits.map((h) => h.path)).toEqual(['a/Sasuke.md', 'a/Body.md']);
  });
  it('diverges a canon note into a fic', () => {
    const note = lib.create({ kind: 'canon-note', fandom: 'Naruto', title: 'Sasuke' });
    lib.create({ kind: 'fic', fandom: 'Naruto', title: 'Dawn' });
    const { path } = lib.diverge({ canonPath: note.path, ficPath: 'Naruto/Fics/Dawn' });
    expect(path).toBe('Naruto/Fics/Dawn/Characters/Sasuke.md');
    const made = lib.read(path);
    expect(made.frontmatter.canon).toBe('[[Naruto/Canon/Characters/Sasuke]]');
    expect(made.frontmatter.type).toBe('character');
    expect(code(() => lib.diverge({ canonPath: note.path, ficPath: 'Naruto/Fics/Dawn' }))).toBe(
      'exists',
    );
  });
});

describe('rename', () => {
  it('rewrites links and keeps labels and headings', () => {
    put('W/Canon/Characters/Old.md', 'canon');
    put(
      'W/Fics/F/Chapters/01.md',
      'a [[Old]] b [[Old|label]] c [[Old#Voice]] d [[W/Canon/Characters/Old|x]] e [[Other]]',
    );
    lib.setRoot({ root: dir });
    const result = lib.rename({
      from: 'W/Canon/Characters/Old.md',
      to: 'W/Canon/Characters/New.md',
    });
    expect(result.updated).toEqual(['W/Fics/F/Chapters/01.md']);
    expect(readFileSync(join(dir, 'W/Fics/F/Chapters/01.md'), 'utf8')).toBe(
      'a [[New]] b [[New|label]] c [[New#Voice]] d [[New|x]] e [[Other]]',
    );
    expect(lib.read('W/Canon/Characters/New.md').backlinks).toHaveLength(1);
    expect(lib.history('W/Fics/F/Chapters/01.md')).toHaveLength(1);
    expect(
      code(() => lib.rename({ from: 'W/Canon/Characters/New.md', to: 'W/Fics/F/Chapters/01.md' })),
    ).toBe('exists');
  });
});

describe('delete', () => {
  it('removes the note, keeps a history snapshot, and refuses missing notes', () => {
    put('W/Canon/Characters/Gone.md', 'last words');
    put('W/Fics/F/Chapters/01.md', 'see [[Gone]]');
    lib.setRoot({ root: dir });
    expect(lib.remove({ path: 'W/Canon/Characters/Gone.md' })).toEqual({
      path: 'W/Canon/Characters/Gone.md',
    });
    expect(code(() => lib.read('W/Canon/Characters/Gone.md'))).toBe(404);
    expect(lib.read('W/Fics/F/Chapters/01.md').outgoing).not.toContain(
      'W/Canon/Characters/Gone.md',
    );
    expect(lib.history('W/Canon/Characters/Gone.md')).toHaveLength(1);
    expect(code(() => lib.remove({ path: 'W/Canon/Characters/Gone.md' }))).toBe(404);
    expect(code(() => lib.remove({ path: '../x.md' }))).toBe(400);
  });
});

describe('review fixes', () => {
  const reload = () => lib.setRoot({ root: dir });
  it('rename leaves links to a same-named note in another fandom alone', () => {
    put('Naruto/Canon/Characters/Sasuke.md', 'n');
    put('Boruto/Canon/Characters/Sasuke.md', 'b');
    put('Boruto/Fics/F/Chapters/01.md', 'see [[Sasuke]]');
    put('Naruto/Fics/F/Chapters/01.md', 'see [[Sasuke]]');
    reload();
    const result = lib.rename({
      from: 'Naruto/Canon/Characters/Sasuke.md',
      to: 'Naruto/Canon/Characters/Sasuke Uchiha.md',
    });
    expect(result.updated).toEqual(['Naruto/Fics/F/Chapters/01.md']);
    expect(readFileSync(join(dir, 'Boruto/Fics/F/Chapters/01.md'), 'utf8')).toBe('see [[Sasuke]]');
    expect(readFileSync(join(dir, 'Naruto/Fics/F/Chapters/01.md'), 'utf8')).toBe(
      'see [[Sasuke Uchiha]]',
    );
  });
  it('ignores links in inline code and fenced blocks', () => {
    put('A/Old.md', 'x');
    put('A/B.md', 'real [[Old]] and `[[Old]]` and ``[[Old]]``\n~~~\n[[Old]]\n~~~');
    reload();
    expect(lib.read('A/Old.md').backlinks).toHaveLength(1);
    lib.rename({ from: 'A/Old.md', to: 'A/New.md' });
    expect(readFileSync(join(dir, 'A/B.md'), 'utf8')).toBe(
      'real [[New]] and `[[Old]]` and ``[[Old]]``\n~~~\n[[Old]]\n~~~',
    );
  });
  it('keeps the newest 50 snapshots, oldest pruned first', () => {
    let version = lib.write({ path: 'H.md', content: 'v0', baseVersion: null }).version;
    for (let n = 1; n <= 55; n++)
      version = lib.write({ path: 'H.md', content: `v${n}`, baseVersion: version }).version;
    const entries = lib.history('H.md');
    expect(entries).toHaveLength(50);
    const ids = entries.map((entry) => entry.id);
    expect(ids).toEqual([...ids].sort().reverse());
    // Newest snapshot holds the version before the last save; the oldest kept is v5.
    lib.restore({ path: 'H.md', id: ids.at(-1), baseVersion: version });
    expect(lib.read('H.md').content).toBe('v5');
  });
  it('restore and history refuse bad paths and ids', () => {
    lib.write({ path: 'R.md', content: 'a', baseVersion: null });
    for (const path of ['../R.md', '/etc/passwd', '.studio/x.md', 'R.txt'])
      expect(
        code(() => lib.history(path)),
        path,
      ).toBe(400);
    for (const id of ['../../R', '/etc/passwd', 'x'])
      expect(
        code(() => lib.restore({ path: 'R.md', id, baseVersion: 'x' })),
        id,
      ).toBe(400);
    expect(
      code(() =>
        lib.restore({ path: 'R.md', id: '2020-01-01T00-00-00.000Z-0000', baseVersion: 'x' }),
      ),
    ).toBe(404);
  });
  it('refuses a symlinked history folder', () => {
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    symlinkSync(outside, join(dir, '.studio'));
    const { version } = lib.write({ path: 'S.md', content: 'a', baseVersion: null });
    expect(code(() => lib.write({ path: 'S.md', content: 'b', baseVersion: version }))).toBe(403);
    expect(code(() => lib.history('S.md'))).toBe(403);
    expect(readFileSync(join(dir, 'S.md'), 'utf8')).toBe('a');
    rmSync(outside, { recursive: true, force: true });
  });
  it('resolves crossover links by the fandoms the fic lists', () => {
    put('Naruto/Canon/Characters/Sasuke.md', 'n');
    put('Bleach/Canon/Characters/Sasuke.md', 'b');
    put('Bleach/Canon/Characters/Ichigo.md', 'i');
    put('Crossovers/Mix/Fic.md', '---\nfandoms: [Naruto, Bleach]\n---\n');
    put('Crossovers/Mix/Chapters/01.md', 'x');
    put('Crossovers/Other/Fic.md', '---\nfandoms: [Bleach]\n---\n');
    put('Crossovers/Other/Chapters/01.md', 'x');
    reload();
    // Listed fandoms tie, so the shorter path wins; a Bleach-only crossover picks Bleach.
    expect(lib.resolve('Sasuke', 'Crossovers/Other/Chapters/01.md')).toBe(
      'Bleach/Canon/Characters/Sasuke.md',
    );
    expect(lib.resolve('Ichigo', 'Crossovers/Mix/Chapters/01.md')).toBe(
      'Bleach/Canon/Characters/Ichigo.md',
    );
  });
  it('diverge needs the fic to exist', () => {
    const note = lib.create({ kind: 'canon-note', fandom: 'Naruto', title: 'Sasuke' });
    expect(code(() => lib.diverge({ canonPath: note.path, ficPath: 'Naruto/Fics/Nope' }))).toBe(
      404,
    );
  });
  it('refuses / and the home directory as the Library', () => {
    expect(code(() => lib.setRoot({ root: '/' }))).toBe(400);
    expect(code(() => lib.setRoot({ root: homedir() }))).toBe(400);
    expect(code(() => lib.setRoot({ root: join(homedir(), '..') }))).toBe(400);
  });
  it('lists aliases on tree notes', () => {
    put('A/N.md', '---\naliases: [Other]\n---\n');
    reload();
    expect(lib.tree()[0]?.children?.[0]?.aliases).toEqual(['Other']);
  });
});

describe('HTTP routes', () => {
  const call = (app: ReturnType<typeof createApp>, path: string, body?: unknown) =>
    app.request(`http://127.0.0.1:3001${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Host: '127.0.0.1:3001', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  it('returns 503 until configured, then accepts big notes only on the note route', async () => {
    const other = new Store(':memory:');
    const app = createApp({
      store: other,
      writing: createLibraryEngine({ store: other, watch: false }),
    });
    const unset = await call(app, '/api/v1/library/tree');
    expect(unset.status).toBe(503);
    expect(((await unset.json()) as { code: string }).code).toBe('library_unconfigured');
    expect((await call(app, '/api/v1/library/root', { root: dir })).status).toBe(200);
    const big = 'x'.repeat(100_000);
    const saved = await call(app, '/api/v1/library/note', {
      path: 'Big.md',
      content: big,
      baseVersion: null,
    });
    expect(saved.status).toBe(200);
    const note = (await (await call(app, '/api/v1/library/note?path=Big.md')).json()) as {
      content: string;
    };
    expect(note.content).toHaveLength(100_000);
    expect((await call(app, '/api/v1/library/search', { q: big })).status).toBe(413);
    expect(
      (await call(app, '/api/v1/library/rename', { from: 'Big.md', to: 'B.md', pad: big })).status,
    ).toBe(413);
    expect(
      (
        await call(app, '/api/v1/library/note', {
          path: 'a.md',
          content: 'x',
          baseVersion: null,
          extra: 1,
        })
      ).status,
    ).toBe(400);
    other.close();
  });
});
