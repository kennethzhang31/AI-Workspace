import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLibraryEngine, type LibraryEngine } from '../src/library.js';
import {
  assemble,
  beatsBlock,
  filterStateLines,
  insertParts,
  mergeNote,
  noteForScene,
  parseScenes,
  renderSections,
  sceneAt,
  sectionsOf,
} from '../src/writing-context.js';

let dir: string;
let store: Store;
let lib: LibraryEngine;
const put = (path: string, content: string) => {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), content);
};
const FIC = 'Naruto/Fics/Dawn';
const CH1 = `${FIC}/Chapters/01 One.md`;
const CH2 = `${FIC}/Chapters/02 Two.md`;
const CH3 = `${FIC}/Chapters/03 Three.md`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'writing-context-'));
  store = new Store(':memory:');
  lib = createLibraryEngine({ store, watch: false });
  lib.setRoot({ root: dir });
});
afterEach(() => {
  lib.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('scenes', () => {
  const chapter = [
    'Opening words.',
    '',
    '## Valley',
    '> gist: The fight',
    '> pov: [[Sasuke]]',
    '> beats:',
    '> 1. He arrives',
    '> 2. He waits',
    '',
    'The wind rose.',
    '',
    '```',
    '## not a scene',
    '```',
    '',
    '## Aftermath',
    'Quiet.',
    '',
  ].join('\n');
  it('splits at headings outside code fences and reads the card', () => {
    const scenes = parseScenes(chapter);
    expect(scenes.map((scene) => scene.heading)).toEqual([null, 'Valley', 'Aftermath']);
    const valley = scenes[1];
    expect(valley?.card).toEqual({
      gist: 'The fight',
      pov: '[[Sasuke]]',
      beats: '1. He arrives\n2. He waits',
    });
    expect(valley?.body.trim().startsWith('The wind rose.')).toBe(true);
    expect(valley?.body).toContain('## not a scene');
    expect(scenes[2]?.card).toEqual({});
  });
  it('finds the scene at a cursor offset', () => {
    expect(sceneAt(chapter, 3).heading).toBeNull();
    expect(sceneAt(chapter, chapter.indexOf('wind')).heading).toBe('Valley');
    expect(sceneAt(chapter, chapter.length).heading).toBe('Aftermath');
    expect(sceneAt('', 0).index).toBe(0);
  });
  it('keeps the card only directly under the heading', () => {
    const scenes = parseScenes('## A\n\n> gist: not a card\n');
    expect(scenes[0]?.card).toEqual({});
  });
});

describe('merging a fic note over canon', () => {
  it('replaces same-heading sections, inherits the rest, appends new ones', () => {
    const merged = mergeNote(
      {
        frontmatter: { type: 'character', aliases: ['U'] },
        body: '## Personality\nProud\n## Voice\nTerse\n',
      },
      {
        frontmatter: { type: 'character', mood: 'x' },
        body: '<!-- hint -->\n## personality\nNever defected\n## Secrets\nHidden\n',
      },
    );
    expect(merged.sections).toEqual([
      { heading: 'personality', text: 'Never defected' },
      { heading: 'Voice', text: 'Terse' },
      { heading: 'Secrets', text: 'Hidden' },
    ]);
    expect(merged.frontmatter).toMatchObject({ aliases: ['U'], mood: 'x' });
  });
  it('merges through the canon link and drops State lines from later chapters', () => {
    put(
      'Naruto/Canon/Characters/Sasuke.md',
      '---\ntype: character\n---\n## Voice\nTerse\n## State\n- arm: whole\n- arm: lost — since [[03 Three]]\n- eye: new — since [[01 One]]\n',
    );
    put(
      `${FIC}/Characters/Sasuke.md`,
      '---\ntype: character\ncanon: "[[Naruto/Canon/Characters/Sasuke]]"\n---\n## Voice\nWarm\n',
    );
    put(CH2, '## S\n');
    put(CH1, '## S\n');
    put(CH3, '## S\n');
    lib.setRoot({ root: dir });
    const note = noteForScene(lib, `${FIC}/Characters/Sasuke.md`, CH2);
    expect(note?.sources).toEqual([
      'Naruto/Canon/Characters/Sasuke.md',
      `${FIC}/Characters/Sasuke.md`,
    ]);
    expect(note?.text).toContain('Warm');
    expect(note?.text).not.toContain('Terse');
    expect(note?.text).toContain('arm: whole');
    expect(note?.text).toContain('eye: new');
    expect(note?.text).not.toContain('arm: lost');
    // Later in the story the line applies.
    expect(noteForScene(lib, `${FIC}/Characters/Sasuke.md`, CH3)?.text).toContain('arm: lost');
  });
  it('returns notes without canon as they are', () => {
    put(`${FIC}/Characters/Mira.md`, '---\ntype: character\n---\n## Voice\nQuick\n');
    put(CH1, '## S\n');
    lib.setRoot({ root: dir });
    const note = noteForScene(lib, `${FIC}/Characters/Mira.md`, CH1);
    expect(note?.sources).toEqual([`${FIC}/Characters/Mira.md`]);
    expect(note?.text).toContain('Quick');
  });
});

describe('assemble', () => {
  const setup = () => {
    put(
      `${FIC}/Fic.md`,
      '---\nfandoms: [Naruto]\nrating: M\nwarnings: [violence]\npov: close third\ntense: past\n---\n## Style\nSparse, dry humour.\n',
    );
    put(
      'Naruto/Canon/Characters/Sasuke.md',
      '---\ntype: character\naliases: [Uchiha]\n---\n## Voice\nTerse\n',
    );
    put(
      'Naruto/Canon/Lore/Chakra.md',
      '---\ntype: lore\nstrength: hard\n---\n## Rules\nChakra needs hand seals.\n',
    );
    put('Naruto/Canon/Lore/Rumour.md', '---\ntype: lore\nstrength: soft\n---\nIgnored.\n');
    put('Bleach/Canon/Lore/Reiatsu.md', '---\ntype: lore\nstrength: hard\n---\nNot ours.\n');
    put(CH1, '## Old\nThe earlier prose that sets the voice.\n\n## Last\nThe last scene of one.\n');
    put(
      CH2,
      '## Valley\n> gist: The fight\n> pov: Sasuke\n> characters: Sasuke, Missing Person\n> threads: Revenge\n\nHe stood. See [[Uchiha]].\n\nMore words here.\n',
    );
    lib.setRoot({ root: dir });
  };
  it('puts the fic rules, notes and the right lore into the prompt', () => {
    setup();
    const offset = lib.read(CH2).content.indexOf('More');
    const result = assemble({ library: lib, path: CH2, offset, action: 'continue' });
    expect(result.system).toContain('Rating: M');
    expect(result.system).toContain('violence');
    expect(result.system).toContain('Sparse, dry humour.');
    expect(result.system).toContain('[[?]]');
    expect(result.system).toContain('Questions:');
    expect(result.prompt).toContain('<scene_card>');
    expect(result.prompt).toContain('Terse');
    expect(result.prompt).toContain('Chakra needs hand seals.');
    expect(result.prompt).not.toContain('Ignored.');
    expect(result.prompt).not.toContain('Not ours.');
    expect(result.prompt).toContain('The last scene of one.');
    expect(result.prompt).toContain('The earlier prose that sets the voice.');
    expect(result.prompt).toContain('<text_so_far>');
    expect(result.prompt).toContain('He stood.');
    expect(result.prompt.indexOf('<scene_card>')).toBeLessThan(result.prompt.indexOf('<notes>'));
    expect(result.prompt.indexOf('<notes>')).toBeLessThan(result.prompt.indexOf('<task>'));
    expect(result.sections.map((section) => section.label)).toEqual(
      expect.arrayContaining([
        'Scene card',
        'Notes',
        'Hard lore',
        'Previous scene',
        'Style sample',
      ]),
    );
    expect(result.sections.find((section) => section.label === 'Notes')?.sources).toContain(
      'Naruto/Canon/Characters/Sasuke.md',
    );
    expect(result.range).toEqual({ from: offset, to: offset });
  });
  it('names links outside the fic and its canon without reading them', () => {
    setup();
    put('Bleach/Canon/Characters/Ichigo.md', '---\ntype: character\n---\nSECRET OUTSIDE TEXT');
    put(CH2, '## Valley\n> characters: Sasuke, Ichigo\n\nHe met [[Ichigo]].\n');
    lib.setRoot({ root: dir });
    const result = assemble({ library: lib, path: CH2, offset: 0, action: 'continue' });
    expect(result.prompt).not.toContain('SECRET OUTSIDE TEXT');
    expect(result.prompt).toContain('Ichigo (a note outside');
    expect(result.prompt).toContain('Terse');
  });
  it('uses the fandoms of a crossover', () => {
    put('Crossovers/Mix/Fic.md', '---\nfandoms: [Naruto, Bleach]\n---\n## Style\n\n');
    put('Crossovers/Mix/Chapters/01 A.md', '## S\n> gist: g\n\nText.\n');
    put('Naruto/Canon/Lore/Chakra.md', '---\ntype: lore\nstrength: hard\n---\nChakra.\n');
    put('Bleach/Canon/Lore/Reiatsu.md', '---\ntype: lore\nstrength: hard\n---\nReiatsu.\n');
    lib.setRoot({ root: dir });
    const result = assemble({
      library: lib,
      path: 'Crossovers/Mix/Chapters/01 A.md',
      offset: 0,
      action: 'continue',
    });
    expect(result.prompt).toContain('Chakra.');
    expect(result.prompt).toContain('Reiatsu.');
  });
  it('picks the target range for each action', () => {
    setup();
    const content = lib.read(CH2).content;
    const beats = assemble({ library: lib, path: CH2, offset: 0, action: 'draft', mode: 'beats' });
    expect(content.slice(0, beats.range.from).endsWith('threads: Revenge\n')).toBe(true);
    const prose = assemble({ library: lib, path: CH2, offset: 0, action: 'draft', mode: 'prose' });
    expect(content.slice(0, prose.range.from).endsWith('More words here.')).toBe(true);
    const improve = assemble({ library: lib, path: CH2, offset: 0, action: 'improve' });
    expect(improve.original).toBe('He stood. See [[Uchiha]].\n\nMore words here.');
    const from = content.indexOf('More');
    const rewrite = assemble({
      library: lib,
      path: CH2,
      offset: from,
      action: 'rewrite',
      selection: { from, to: from + 4 },
      instruction: 'Make it grim',
    });
    expect(rewrite.original).toBe('More');
    expect(rewrite.prompt).toContain('Make it grim');
    expect(() =>
      assemble({ library: lib, path: CH2, offset: 0, action: 'rewrite', instruction: 'x' }),
    ).toThrow();
    expect(() =>
      assemble({
        library: lib,
        path: 'Naruto/Canon/Characters/Sasuke.md',
        offset: 0,
        action: 'continue',
      }),
    ).toThrow();
  });
  it('cuts the least important context first when over budget', () => {
    setup();
    const offset = lib.read(CH2).content.length;
    const full = assemble({ library: lib, path: CH2, offset, action: 'continue' });
    const total = full.system.length + full.prompt.length;
    const small = assemble({
      library: lib,
      path: CH2,
      offset,
      action: 'continue',
      budget: total - 120,
    });
    expect(small.system.length + small.prompt.length).toBeLessThanOrEqual(total - 120 + 40);
    expect(small.prompt).toContain('<scene_card>');
    expect(small.prompt).toContain('<task>');
    expect(small.prompt).toContain('Terse');
    expect(small.prompt.length).toBeLessThan(full.prompt.length);
    const tiny = assemble({ library: lib, path: CH2, offset, action: 'continue', budget: 10 });
    expect(tiny.prompt).toContain('<task>');
    expect(tiny.prompt).toContain('<scene_card>');
    expect(tiny.prompt).not.toContain('<previous_scene>');
    expect(tiny.prompt).not.toContain('<hard_lore>');
    expect(tiny.prompt).not.toContain('<notes>');
  });
});

describe('inserting text', () => {
  const join = (before: string, text: string, after = '') => {
    const { lead, trail } = insertParts(before, after, text);
    return before + lead + text + trail + after;
  };
  it('starts a paragraph at a paragraph boundary', () => {
    expect(join('a.', 'b')).toBe('a.\n\nb');
    expect(join('a.\n', 'b')).toBe('a.\n\nb');
    expect(join('a.\n\n', 'b')).toBe('a.\n\nb');
    expect(join('', 'b')).toBe('b');
    expect(join('a.', 'b', '\n\nNext paragraph.')).toBe('a.\n\nb\n\nNext paragraph.');
  });
  it('joins the line when the cursor is mid-paragraph', () => {
    expect(join('He said', 'quietly', ' and left.')).toBe('He said quietly and left.');
    expect(join('He said', ', quietly', ' and left.')).toBe('He said, quietly and left.');
    expect(join('One line', 'goes on', '\nand the next line.')).toBe(
      'One line goes on\nand the next line.',
    );
    expect(join('He said ', 'quietly', 'and')).toBe('He said quietly and');
  });
  it('carries on an unfinished sentence instead of splitting it', () => {
    expect(join('He opened the', 'door slowly.')).toBe('He opened the door slowly.');
    expect(join('He opened the', 'door.', '\n\nNext.')).toBe('He opened the door.\n\nNext.');
    expect(join('He said, "Go."', 'She went.')).toBe('He said, "Go."\n\nShe went.');
    expect(join('Wait…', 'Then.')).toBe('Wait…\n\nThen.');
    expect(join('He opened the', 'door.', '\n## B\n')).toBe('He opened the door.\n\n## B\n');
  });
  it('keeps a blank line before the next heading', () => {
    expect(join('## A\n', 'Prose.', '\n## B\n')).toBe('## A\n\nProse.\n\n## B\n');
    expect(join('A.', 'Then B.', '\n## H\n')).toBe('A.\n\nThen B.\n\n## H\n');
    expect(join('## A\n', 'Prose.', '## B\n')).toBe('## A\n\nProse.\n\n## B\n');
  });
  it('formats beats as list items under the card key', () => {
    expect(beatsBlock('1. One\n2) Two\n- Three\n\ngist: sneaky\n')).toBe(
      '> beats:\n> - One\n> - Two\n> - Three\n> - gist: sneaky\n',
    );
    const scene = parseScenes(`## S\n${beatsBlock('1. One\ngist: sneaky')}\nBody\n`)[0];
    expect(scene?.card.gist).toBeUndefined();
    expect(scene?.card.beats).toContain('gist: sneaky');
  });
});

describe('comments and empty template fields', () => {
  it('drops bare "- Label:" lines and the sections they leave empty', () => {
    const body =
      '## Summary\n<!-- hint -->\n## Voice\n- Never says:\n- Sample lines: "Hm."\n## Arc\n- Want:\n';
    expect(renderSections(sectionsOf(body))).toBe('## Voice\n- Sample lines: "Hm."');
  });
  it('keeps a bare label that has content under it or a link in it', () => {
    const body =
      '## Voice\n- Sample lines:\n  - "Hm."\n- Never says:\n  sorry\n- Fear:\n## Relationships\n- [[Sasuke]]:\n';
    expect(renderSections(sectionsOf(body))).toBe(
      '## Voice\n- Sample lines:\n  - "Hm."\n- Never says:\n  sorry\n\n## Relationships\n- [[Sasuke]]:',
    );
  });
  it('hides State lines only outside closed comments', () => {
    const hide = (line: string) => line.includes('lost');
    const text = '## State\n<!-- ## Other\n- lost x -->\n- lost arm\n- ok\n';
    expect(filterStateLines(text, hide)).toBe('## State\n<!-- ## Other\n- lost x -->\n- ok\n');
    // An unclosed comment is plain text, so the line after it is still filtered.
    expect(filterStateLines('## State\n<!-- open\n- lost arm\n', hide)).toBe(
      '## State\n<!-- open\n',
    );
  });
});
