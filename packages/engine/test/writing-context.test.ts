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

describe('passage position and mentioned notes', () => {
  const chapter = (body: string) => `## Scene\n> gist: g\n\n${body}`;
  const setup = (body: string, extra: Record<string, string> = {}) => {
    put(`${FIC}/Fic.md`, '---\nfandoms: [Naruto]\n---\n## Style\n\n');
    put(
      'Naruto/Canon/Characters/Kakashi.md',
      '---\ntype: character\naliases: [Copy Ninja, Ka]\n---\nKAKASHI NOTE\n',
    );
    for (const [path, content] of Object.entries(extra)) put(path, content);
    put(CH2, chapter(body));
    lib.setRoot({ root: dir });
    return lib.read(CH2).content;
  };
  const pick = (content: string, text: string) => {
    const from = content.indexOf(text);
    return { from, to: from + text.length };
  };
  const improve = (content: string, text: string, extra: object = {}) => {
    const selection = pick(content, text);
    return assemble({
      library: lib,
      path: CH2,
      offset: selection.from,
      action: 'improve',
      selection,
      ...extra,
    });
  };

  it('sends the text before and after the passage instead of the whole scene', () => {
    const content = setup('Before one.\n\nTHE PASSAGE\n\nAfter one.\n');
    const result = improve(content, 'THE PASSAGE');
    expect(result.prompt).not.toContain('<scene_text>');
    expect(result.prompt).toContain('<text_before>\nBefore one.\n</text_before>');
    expect(result.prompt).toContain('<text_after>\nAfter one.\n</text_after>');
    expect(result.prompt).toContain('<passage>\nTHE PASSAGE\n</passage>');
    expect(result.prompt).toContain('make it flow from the text before and into the text after');
    const rewrite = assemble({
      library: lib,
      path: CH2,
      offset: 0,
      action: 'rewrite',
      selection: pick(content, 'THE PASSAGE'),
      instruction: 'grim',
    });
    expect(rewrite.prompt).toContain('<text_before>');
    expect(rewrite.prompt).toContain('into the text after');
  });
  it('trims the far end of a long text before the passage', () => {
    const long = Array.from({ length: 400 }, (_, i) => `Paragraph number ${i} here.`).join('\n\n');
    const content = setup(`${long}\n\nNEAR PARAGRAPH\n\nTHE PASSAGE\n\n${long}\n`);
    const result = improve(content, 'THE PASSAGE');
    const before = /<text_before>\n([\s\S]*?)\n<\/text_before>/.exec(result.prompt)?.[1] ?? '';
    expect(before.startsWith('[cut] …')).toBe(true);
    expect(before.endsWith('NEAR PARAGRAPH')).toBe(true);
    expect(before).not.toContain('Paragraph number 0 here.');
    const after = /<text_after>\n([\s\S]*?)\n<\/text_after>/.exec(result.prompt)?.[1] ?? '';
    expect(after.startsWith('Paragraph number 0 here.')).toBe(true);
    expect(after.endsWith('… [cut]')).toBe(true);
  });
  it('trims the surrounding text before the passage under budget pressure', () => {
    const content = setup('Before one.\n\nTHE PASSAGE\n\nAfter one.\n');
    const full = improve(content, 'THE PASSAGE');
    const total = full.system.length + full.prompt.length;
    const small = improve(content, 'THE PASSAGE', { budget: total - 20 });
    expect(small.prompt).toContain('THE PASSAGE');
    expect(small.prompt).toContain('<task>');
    expect(small.prompt).not.toContain('After one.');
    const tiny = improve(content, 'THE PASSAGE', { budget: 10 });
    expect(tiny.prompt).toContain('THE PASSAGE');
    expect(tiny.prompt).not.toContain('<text_after>');
  });
  it('includes a note named in the passage by title or alias, but not one from a short alias', () => {
    const content = setup('Intro.\n\nThe Copy Ninja nodded. Ka waved.\n\nEnd.\n');
    const result = improve(content, 'The Copy Ninja nodded. Ka waved.');
    expect(result.prompt).toContain('KAKASHI NOTE');
    const short = setup('Intro.\n\nKa waved at nobody.\n\nEnd.\n');
    expect(improve(short, 'Ka waved at nobody.').prompt).not.toContain('KAKASHI NOTE');
  });
  it('matches whole words only, case-sensitively, and skips comments and links', () => {
    for (const body of [
      'He met Kakashis today.',
      'He met kakashi today.',
      'He met <!-- Kakashi --> nobody.',
      'He met [[Somebody|Kakashi]] today.',
    ]) {
      const content = setup(`${body}\n`);
      expect(improve(content, body).prompt, body).not.toContain('KAKASHI NOTE');
    }
    const content = setup('He met Kakashi, finally.\n');
    expect(improve(content, 'He met Kakashi, finally.').prompt).toContain('KAKASHI NOTE');
  });
  it('finds mentions in the surrounding text and never reads out-of-scope notes', () => {
    const content = setup('Kakashi came in.\n\nTHE PASSAGE\n\nIchigo left.\n', {
      'Bleach/Canon/Characters/Ichigo.md': '---\ntype: character\n---\nSECRET OUTSIDE TEXT',
    });
    const result = improve(content, 'THE PASSAGE');
    expect(result.prompt).toContain('KAKASHI NOTE');
    expect(result.prompt).not.toContain('SECRET OUTSIDE TEXT');
  });
  it('keeps State lines after the canon point hidden for mentioned notes', () => {
    const content = setup('Kakashi sat.\n', {
      'Naruto/Canon/Timeline/Late.md': '---\ntype: event\norder: 9\n---\nLate.\n',
      'Naruto/Canon/Characters/Kakashi.md':
        '---\ntype: character\n---\n## State\n- visible fact\n- hidden fact — since [[Late]]\n',
      [`${FIC}/Fic.md`]: '---\nfandoms: [Naruto]\ncanon_point: [[Early]]\n---\n',
      'Naruto/Canon/Timeline/Early.md': '---\ntype: event\norder: 1\n---\nEarly.\n',
    });
    const prompt = improve(content, 'Kakashi sat.').prompt;
    expect(prompt).toContain('visible fact');
    expect(prompt).not.toContain('hidden fact');
  });
  it('caps notes at 12 with card and linked notes first', () => {
    const extra: Record<string, string> = {};
    for (let i = 0; i < 14; i++)
      extra[`Naruto/Canon/Characters/Person${String.fromCharCode(65 + i)}${i}.md`] =
        `---\ntype: character\n---\nBODY${i}\n`;
    extra['Naruto/Canon/Characters/Linked.md'] = '---\ntype: character\n---\nLINKED NOTE\n';
    const names = Object.keys(extra)
      .filter((path) => path.includes('Person'))
      .map((path) => /([^/]+)\.md$/.exec(path)?.[1])
      .join(' ');
    const content = setup(`See [[Linked]]. ${names}\n`, extra);
    const result = improve(content, `See [[Linked]]. ${names}`);
    expect(result.prompt).toContain('LINKED NOTE');
    expect(result.prompt.match(/BODY\d+/g)?.length).toBe(11);
  });
  it('matches canon names for a fic override, even without a type or a full canon path', () => {
    const base = '---\ntype: character\naliases: [Copy Ninja]\n---\nCANON BODY\n';
    for (const front of [
      'type: character\ncanon: "[[Naruto/Canon/Characters/Kakashi]]"',
      'canon: "[[Naruto/Canon/Characters/Kakashi]]"',
      'canon: "[[Kakashi]]"',
    ]) {
      const content = setup('The Copy Ninja waved.\n', {
        'Naruto/Canon/Characters/Kakashi.md': base,
        [`${FIC}/Characters/Kakashi.md`]: `---\n${front}\n---\n## Notes\nFIC BODY\n`,
      });
      const prompt = improve(content, 'The Copy Ninja waved.').prompt;
      expect(prompt, front).toContain('FIC BODY');
      expect(prompt.match(/### Kakashi/g)?.length, front).toBe(1);
    }
  });
  it('still sends hard lore that the 12-note cap dropped', () => {
    const extra: Record<string, string> = {
      'Naruto/Canon/Lore/Chakra Rules.md': '---\ntype: lore\nstrength: hard\n---\nHARD LORE BODY\n',
    };
    const names = Array.from({ length: 12 }, (_, i) => `Person${String.fromCharCode(65 + i)}`);
    for (const name of names)
      extra[`Naruto/Canon/Characters/${name}.md`] = '---\ntype: character\n---\nB\n';
    const text = `${names.join(' ')} Chakra Rules.`;
    const content = setup(`${text}\n`, extra);
    const result = improve(content, text);
    expect(result.prompt.match(/### Person/g)?.length).toBe(12);
    expect(result.prompt).toContain('HARD LORE BODY');
  });
  it('uses the scene of the selection and stays inside it', () => {
    put(`${FIC}/Fic.md`, '---\nfandoms: [Naruto]\n---\n');
    put(
      CH2,
      '## First\n> gist: FIRST GIST\n\nEarlier para.\n\nTHE PASSAGE\n\n## Second\n> gist: SECOND GIST\n\nNext scene text.\n',
    );
    lib.setRoot({ root: dir });
    const content = lib.read(CH2).content;
    const from = content.indexOf('THE PASSAGE');
    const to = content.indexOf('## Second');
    const result = assemble({
      library: lib,
      path: CH2,
      offset: content.length,
      action: 'improve',
      selection: { from, to },
    });
    expect(result.prompt).toContain('FIRST GIST');
    expect(result.prompt).not.toContain('SECOND GIST');
    expect(result.prompt).toContain('<text_before>\nEarlier para.\n</text_before>');
    expect(result.prompt).not.toContain('<text_after>');
    expect(result.prompt).not.toContain('Next scene text.');
  });
  it('omits an empty before or after', () => {
    const content = setup('ONLY PASSAGE');
    const prompt = improve(content, 'ONLY PASSAGE').prompt;
    expect(prompt).not.toContain('<text_before>');
    expect(prompt).not.toContain('<text_after>');
  });
  it('trims notes before text_after under budget pressure', () => {
    const content = setup('Kakashi stood.\n\nTHE PASSAGE\n\nAfter one.\n');
    const full = improve(content, 'THE PASSAGE');
    const total = full.system.length + full.prompt.length;
    const small = improve(content, 'THE PASSAGE', { budget: total - 5 });
    expect(small.prompt).not.toContain('KAKASHI NOTE');
    expect(small.prompt).toContain('After one.');
  });
  it('does not match notes hidden by the canon point or outside the scope', () => {
    const content = setup('Madara came.\n', {
      [`${FIC}/Fic.md`]: '---\nfandoms: [Naruto]\ncanon_point: [[Early]]\n---\n',
      'Naruto/Canon/Timeline/Early.md': '---\ntype: event\norder: 1\n---\nEarly.\n',
      'Naruto/Canon/Timeline/Madara.md': '---\ntype: event\norder: 9\n---\nHIDDEN EVENT\n',
      'Naruto/Canon/Characters/Madara.md': '---\ntype: character\n---\nMADARA NOTE\n',
    });
    expect(improve(content, 'Madara came.').prompt).toContain('MADARA NOTE');
    expect(improve(content, 'Madara came.').prompt).not.toContain('HIDDEN EVENT');
  });
  it('handles diacritics, CJK names and inline code', () => {
    const content = setup('José came. 卡卡西说话了。 Type `Kakashi` here.\n', {
      'Naruto/Canon/Characters/Jose.md': '---\ntype: character\n---\nJOSE NOTE\n',
      'Naruto/Canon/Characters/卡卡西.md': '---\ntype: character\n---\nCJK NOTE\n',
    });
    const prompt = improve(content, 'José came. 卡卡西说话了。 Type `Kakashi` here.').prompt;
    expect(prompt).toContain('CJK NOTE');
    expect(prompt).not.toContain('JOSE NOTE');
    expect(prompt).not.toContain('KAKASHI NOTE');
    const nfd = setup('Jose\u0301 came.\n', {
      'Naruto/Canon/Characters/José.md': '---\ntype: character\n---\nJOSE NFC\n',
    });
    expect(improve(nfd, 'Jose\u0301 came.').prompt).toContain('JOSE NFC');
  });
  it('resolves a short canon link to the canon note, once, and keeps fic siblings matchable', () => {
    const content = setup('The Copy Ninja met Rin.\n', {
      'Naruto/Canon/Characters/Kakashi.md':
        '---\ntype: character\naliases: [Copy Ninja]\n---\nCANON BODY\n',
      [`${FIC}/Characters/Kakashi.md`]: '---\ncanon: "[[Kakashi]]"\n---\n## Notes\nFIC BODY\n',
      [`${FIC}/Notes/Rin.md`]: '---\ntype: character\n---\nRIN SIBLING\n',
      [`${FIC}/Notes/Kakashi Scroll.md`]: '---\ntype: item\n---\nSCROLL\n',
    });
    const prompt = improve(content, 'The Copy Ninja met Rin.').prompt;
    expect(prompt.match(/FIC BODY/g)?.length).toBe(1);
    expect(prompt.match(/CANON BODY/g)?.length).toBe(1);
    expect(prompt).toContain('RIN SIBLING');
  });
  it('breaks canon ties across a crossover like link resolution does', () => {
    put('Crossovers/Mix/Fic.md', '---\nfandoms: [Naruto, Bleach]\n---\n');
    put('Naruto/Canon/Characters/Ren.md', '---\ntype: character\n---\nNARUTO REN\n');
    put('Bleach/Canon/Characters/Ren.md', '---\ntype: character\n---\nBLEACH REN\n');
    put('Crossovers/Mix/Characters/Ren.md', '---\ncanon: "[[Ren]]"\n---\nFIC REN\n');
    put('Crossovers/Mix/Chapters/01 A.md', '## S\n\nRen smiled.\n');
    lib.setRoot({ root: dir });
    const content = lib.read('Crossovers/Mix/Chapters/01 A.md').content;
    const from = content.indexOf('Ren smiled.');
    const prompt = assemble({
      library: lib,
      path: 'Crossovers/Mix/Chapters/01 A.md',
      offset: from,
      action: 'improve',
      selection: { from, to: from + 11 },
    }).prompt;
    expect(prompt).toContain('FIC REN');
    // Bleach wins the tie (same length, alphabetical), so it is the one the fic note stands for;
    // the Naruto note is a different note of the same name and is listed on its own.
    expect(prompt).not.toContain('BLEACH REN');
    expect(prompt.match(/NARUTO REN/g)?.length).toBe(1);
  });
  it('reads names across line breaks, curly apostrophes and nested names', () => {
    const content = setup('Harry\nPotter met O’Brien and Short Name.\n', {
      'Naruto/Canon/Characters/Harry Potter.md': '---\ntype: character\n---\nHP NOTE\n',
      'Naruto/Canon/Characters/Potter.md': '---\ntype: character\n---\nPOTTER ONLY\n',
      "Naruto/Canon/Characters/O'Brien.md": '---\ntype: character\n---\nOB NOTE\n',
      'Naruto/Canon/Characters/卡卡.md': '---\ntype: character\n---\nTWO CJK\n',
    });
    const text = 'Harry\nPotter met O’Brien and Short Name. 卡卡 spoke.';
    const body = lib.read(CH2).content;
    expect(body).toContain('Potter');
    const prompt = improve(
      setup(`${text}\n`, {
        'Naruto/Canon/Characters/Harry Potter.md': '---\ntype: character\n---\nHP NOTE\n',
        'Naruto/Canon/Characters/Potter.md': '---\ntype: character\n---\nPOTTER ONLY\n',
        "Naruto/Canon/Characters/O'Brien.md": '---\ntype: character\n---\nOB NOTE\n',
        'Naruto/Canon/Characters/卡卡.md': '---\ntype: character\n---\nTWO CJK\n',
      }),
      text,
    ).prompt;
    expect(prompt).toContain('HP NOTE');
    expect(prompt).not.toContain('POTTER ONLY');
    expect(prompt).toContain('OB NOTE');
    expect(prompt).toContain('TWO CJK');
    expect(content).toBeTruthy();
  });
  it('masks only balanced inline code on one line', () => {
    const note = {
      'Naruto/Canon/Characters/Kakashi.md': '---\ntype: character\n---\nKAKASHI NOTE\n',
    };
    const masked = setup('Run ``Kakashi`` now.\n', note);
    expect(improve(masked, 'Run ``Kakashi`` now.').prompt).not.toContain('KAKASHI NOTE');
    const open = setup('A stray ` then Kakashi arrived.\n', note);
    expect(improve(open, 'A stray ` then Kakashi arrived.').prompt).toContain('KAKASHI NOTE');
  });
  it('only canon notes of the override type are canon for a fallback link', () => {
    const run = (extra: Record<string, string>) => {
      const content = setup('Blossom smiled.\n', {
        [`${FIC}/Characters/Sakura.md`]:
          '---\ntype: character\naliases: [Blossom]\ncanon: "[[Sakura]]"\n---\n## Notes\nFIC SAKURA\n',
        ...extra,
      });
      return improve(content, 'Blossom smiled.').prompt;
    };
    const item = run({
      'Naruto/Canon/Items/Cherry Tree.md':
        '---\ntype: item\naliases: [Sakura]\n---\nCHERRY CANON\n',
    });
    expect(item).toContain('FIC SAKURA');
    expect(item).not.toContain('CHERRY CANON');
    const person = run({
      'Naruto/Canon/Characters/Haruno.md':
        '---\ntype: character\naliases: [Sakura]\n---\n## Notes\nHARUNO CANON\n## Extra\nHARUNO EXTRA\n',
    });
    expect(person).toContain('HARUNO EXTRA');
  });
  it('draft and continue pick up mentioned notes from the scene body', () => {
    const content = setup('Kakashi arrived.\n');
    const offset = content.length;
    expect(assemble({ library: lib, path: CH2, offset, action: 'continue' }).prompt).toContain(
      'KAKASHI NOTE',
    );
    expect(
      assemble({ library: lib, path: CH2, offset, action: 'draft', mode: 'prose' }).prompt,
    ).toContain('KAKASHI NOTE');
  });
});
