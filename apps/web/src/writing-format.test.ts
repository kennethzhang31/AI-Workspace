import { history, historyKeymap, undo } from '@codemirror/commands';
import { EditorSelection, EditorState, type StateCommand } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import {
  formatExtensions,
  formatKeymap,
  insertSceneBreak,
  plainParagraph,
  toggleBlockquote,
  toggleBold,
  toggleBulletList,
  toggleItalic,
  toggleNumberedList,
  toggleSceneHeading,
  toggleStrike,
} from './writing-format';

/** `|` marks a cursor; `[a]` marks a selection. */
function parse(text: string) {
  const sel: ReturnType<typeof EditorSelection.range>[] = [];
  let doc = '';
  let open = 0;
  for (const c of text) {
    if (c === '[') open = doc.length;
    else if (c === ']') sel.push(EditorSelection.range(open, doc.length));
    else if (c === '|') sel.push(EditorSelection.cursor(doc.length));
    else doc += c;
  }
  return { doc, sel };
}

function run(command: StateCommand, text: string) {
  const { doc, sel } = parse(text);
  let state = EditorState.create({
    doc,
    selection: EditorSelection.create(sel),
    extensions: [history(), EditorState.allowMultipleSelections.of(true)],
  });
  const original = state;
  command({
    state,
    dispatch: (tr) => {
      state = tr.state;
    },
  });
  return { state, original, doc: state.doc.toString() };
}
const out = (command: StateCommand, text: string) => run(command, text).doc;

describe('inline toggles', () => {
  it('wraps and unwraps a selection', () => {
    expect(out(toggleBold, 'a [word] b')).toBe('a **word** b');
    expect(out(toggleItalic, 'a [word] b')).toBe('a *word* b');
    expect(out(toggleStrike, 'a [word] b')).toBe('a ~~word~~ b');
    expect(out(toggleBold, 'a [**word**] b')).toBe('a word b');
  });
  it('unwraps when the markers sit just outside the selection', () => {
    expect(out(toggleBold, 'a **[word]** b')).toBe('a word b');
    expect(out(toggleStrike, '~~[word]~~')).toBe('word');
  });
  it('keeps the selection on the text', () => {
    const { state } = run(toggleBold, 'a [word] b');
    expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe('word');
  });
  it('toggles the word under an empty selection', () => {
    expect(out(toggleBold, 'a wo|rd b')).toBe('a **word** b');
    expect(out(toggleBold, 'a **wo|rd** b')).toBe('a word b');
    const { state } = run(toggleBold, 'a word| b');
    expect(state.selection.main.head).toBe('a **word'.length);
  });
  it('unwraps the span the cursor is in', () => {
    expect(out(toggleBold, '**two wo|rds** x')).toBe('two words x');
    expect(out(toggleItalic, '*two wo|rds* x')).toBe('two words x');
  });
  it('inserts an empty pair outside words and removes it on a second press', () => {
    const first = run(toggleBold, 'a | b');
    expect(first.doc).toBe('a **** b');
    expect(first.state.selection.main.head).toBe(4);
    const second = run(toggleBold, 'a **|** b');
    expect(second.doc).toBe('a  b');
    expect(out(toggleItalic, 'a | b')).toBe('a ** b');
    expect(out(toggleItalic, 'a *|* b')).toBe('a  b');
  });
  it('tells * from ** and handles ***', () => {
    expect(out(toggleItalic, '[**bold**]')).toBe('***bold***');
    expect(out(toggleBold, '[*it*]')).toBe('***it***');
    expect(out(toggleItalic, '[***x***]')).toBe('**x**');
    expect(out(toggleBold, '[***x***]')).toBe('*x*');
    expect(out(toggleItalic, '***[x]***')).toBe('**x**');
  });
  it('treats underscores as existing emphasis', () => {
    expect(out(toggleItalic, '[_x_]')).toBe('x');
    expect(out(toggleBold, '[__x__]')).toBe('x');
  });
  it('wraps only the trimmed part', () => {
    expect(out(toggleBold, 'a[  word ]b')).toBe('a  **word** b');
  });
  it('wraps each paragraph separately', () => {
    expect(out(toggleBold, '[one\ntwo\n\nthree]')).toBe('**one\ntwo**\n\n**three**');
    expect(out(toggleBold, '[**one**\n\n**three**]')).toBe('one\n\nthree');
  });
  it('handles multiple selections', () => {
    expect(out(toggleBold, '[a] b [c]')).toBe('**a** b **c**');
  });
  it('is one undo step', () => {
    const { state, original } = run(toggleBold, '[one\n\ntwo] x [y]');
    expect(state.doc.toString()).toBe('**one**\n\n**two** x **y**');
    let undone = state;
    undo({
      state,
      dispatch: (tr) => {
        undone = tr.state;
      },
    });
    expect(undone.doc.toString()).toBe(original.doc.toString());
  });
});

describe('review fixes', () => {
  it('does not pair the first opener with the last closer', () => {
    expect(out(toggleBold, '[**a** and **b**]')).toBe('**a and b**');
    expect(out(toggleItalic, '[*x* y *z*]')).toBe('*x y z*');
    expect(out(toggleBold, '**[a** and **b]**')).toBe('**a and b**');
    expect(out(toggleBold, '[a **b** c]')).toBe('**a b c**');
  });
  it('acts once for cursors and selections on the same or touching text', () => {
    expect(out(toggleBold, 'wo|r|d')).toBe('**word**');
    expect(out(toggleBold, '[ab][cd]')).toBe('**abcd**');
    expect(out(toggleBold, '[word] wo|rd')).toBe('**word** **word**');
    expect(out(toggleBold, '**wo|r|d**')).toBe('word');
  });
  it('puts the cursor after an inserted prefix', () => {
    for (const [cmd, prefix] of [
      [toggleSceneHeading, '## '],
      [toggleBulletList, '- '],
      [toggleNumberedList, '1. '],
      [toggleBlockquote, '> '],
    ] as const) {
      expect(run(cmd, '|').state.selection.main.head).toBe(prefix.length);
      expect(run(cmd, '|text').state.selection.main.head).toBe(prefix.length);
      expect(run(cmd, 'te|xt').state.selection.main.head).toBe(prefix.length + 2);
    }
  });
  it('wraps line by line outside prefixes and skips markup, cards and frontmatter', () => {
    expect(out(toggleBold, '[## Title\n> quote\n- item\n  1. two]')).toBe(
      '## **Title**\n> **quote**\n- **item**\n  1. **two**',
    );
    expect(out(toggleBold, '[## **Title**]')).toBe('## Title');
    expect(out(toggleBold, '[a\n---\nb]')).toBe('**a**\n---\n**b**');
    expect(out(toggleBold, '## Scene\n[> mood: tense\n> plain]')).toBe(
      '## Scene\n> mood: tense\n> **plain**',
    );
    expect(out(toggleBold, '---\ntitle: [x]\n---\nbody')).toBe('---\ntitle: x\n---\nbody');
    expect(out(toggleBold, '[---\ntitle: x\n---\nbody]')).toBe('---\ntitle: x\n---\n**body**');
  });
  it('does not treat intraword underscores or stray asterisks as emphasis', () => {
    expect(out(toggleItalic, 'snake_ca|se_name')).toBe('snake_*case*_name');
    expect(out(toggleBold, 'snake_ca|se_name')).toBe('snake_**case**_name');
    expect(out(toggleItalic, 'rated 5*, wo|w, 4*')).toBe('rated 5*, *wow*, 4*');
    expect(out(toggleBold, 'rated 5*, wo|w, 4*')).toBe('rated 5*, **wow**, 4*');
  });
  it('is its own undo step right after typing', () => {
    let state = EditorState.create({ doc: '', extensions: [history()] });
    state = state.update({ changes: { from: 0, insert: 'word' }, userEvent: 'input.type' }).state;
    state = state.update({ selection: { anchor: 2 } }).state;
    const typed = state.doc.toString();
    toggleBold({
      state,
      dispatch: (tr) => {
        state = tr.state;
      },
    });
    expect(state.doc.toString()).toBe('**word**');
    undo({
      state,
      dispatch: (tr) => {
        state = tr.state;
      },
    });
    expect(state.doc.toString()).toBe(typed);
  });
  it('takes inner apostrophes and hyphens as part of the word', () => {
    expect(out(toggleBold, "do|n't")).toBe("**don't**");
    expect(out(toggleBold, 'do|n’t')).toBe('**don’t**');
    expect(out(toggleBold, 'well-kno|wn')).toBe('**well-known**');
    expect(out(toggleBold, "'qu|ote'")).toBe("'**quote**'");
  });
  it('handles heading edge cases and indented lists', () => {
    expect(out(toggleSceneHeading, '##  two| spaces')).toBe('two spaces');
    expect(out(toggleSceneHeading, '##|')).toBe('');
    expect(out(toggleBulletList, '  - a|\n  - b')).toBe('  a\n  - b');
    expect(out(toggleBulletList, '[  - a\n  - b]')).toBe('  a\n  b');
    expect(out(toggleBulletList, '  a|')).toBe('  - a');
  });
  it('themes the panel and drops the dead binding', () => {
    expect(formatKeymap.map((b) => b.key)).not.toContain('Mod-Shift->');
    for (const key of ['Mod-h', 'Mod-Alt-f'])
      expect(formatKeymap.find((b) => b.key === key)?.scope).toBe('editor search-panel');
    expect(formatExtensions.length).toBeGreaterThan(2);
  });
});

describe('block commands', () => {
  it('toggles scene headings and strips heading marks', () => {
    expect(out(toggleSceneHeading, 'scene |one')).toBe('## scene one');
    expect(out(toggleSceneHeading, '## scene |one')).toBe('scene one');
    expect(out(toggleSceneHeading, '# scene |one')).toBe('## scene one');
    expect(out(plainParagraph, '### scene |one')).toBe('scene one');
    expect(out(toggleSceneHeading, '[a\nb]')).toBe('## a\n## b');
  });
  it('toggles blockquotes over several lines', () => {
    expect(out(toggleBlockquote, '[a\nb]')).toBe('> a\n> b');
    expect(out(toggleBlockquote, '[> a\n> b]')).toBe('a\nb');
    expect(out(toggleBlockquote, '[> a\nb]')).toBe('> a\n> b');
  });
  it('toggles lists', () => {
    expect(out(toggleBulletList, '[a\nb]')).toBe('- a\n- b');
    expect(out(toggleBulletList, '[- a\n- b]')).toBe('a\nb');
    expect(out(toggleNumberedList, '[a\nb\nc]')).toBe('1. a\n2. b\n3. c');
    expect(out(toggleNumberedList, '[1. a\n2. b]')).toBe('a\nb');
    expect(out(toggleNumberedList, '[- a\n- b]')).toBe('1. a\n2. b');
  });
  it('leaves a line alone when the selection ends at its start', () => {
    expect(out(toggleBulletList, '[a\n]b')).toBe('- a\nb');
  });
  it('inserts a scene break below the paragraph', () => {
    const { state, doc } = run(insertSceneBreak, 'one\nt|wo\n\nthree');
    expect(doc).toBe('one\ntwo\n\n## \n\nthree');
    expect(state.selection.main.head).toBe('one\ntwo\n\n## '.length);
    expect(out(insertSceneBreak, 'end|')).toBe('end\n\n## ');
  });
});

describe('keymap', () => {
  const keys = formatKeymap.map((b) => b.key);
  it('binds the shortcuts', () => {
    for (const key of [
      'Mod-b',
      'Mod-i',
      'Mod-Shift-x',
      'Mod-Alt-2',
      'Mod-Alt-0',
      'Mod-Shift-.',
      'Mod-Shift-8',
      'Mod-Shift-7',
      'Mod-Shift-Enter',
      'Mod-f',
      'Mod-h',
    ])
      expect(keys).toContain(key);
  });
  it('leaves the page shortcuts alone', () => {
    expect(keys).not.toContain('Mod-k');
    expect(keys).not.toContain('Mod-s');
    expect(keys).not.toContain('Mod-Enter');
    expect(keys).not.toContain('Mod-u');
  });
  it('has undo and redo on every platform', () => {
    const all = historyKeymap.flatMap((b) => [b.key, b.linux, b.win, b.mac]);
    for (const key of ['Mod-z', 'Mod-y', 'Mod-Shift-z']) expect(all).toContain(key);
  });
});
