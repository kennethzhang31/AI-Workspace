import { history, undo } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorSelection, EditorState, type Transaction } from '@codemirror/state';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { moveScene, sceneIndexAt, splitScenes } from './writing-outline';
import { previewRanges } from './writing-preview';
import { smartSubstitution, typeSmart } from './writing-typography';
import {
  chapterCounts,
  countWords,
  dayKey,
  parseDay,
  recordChapter,
  selectionWords,
  wordsToday,
} from './writing-wordcount';

const CHAPTER = `---
title: One
---
Intro line here.

## Dawn
> gist: the sun comes up
> pov: Ana
She walked to the [[Old Mill|mill]] and saw <!-- hidden words --> nothing.

## Dusk
It was over.
`;

describe('word counting', () => {
  it('counts whitespace-separated tokens holding a letter or digit', () => {
    expect(countWords("It's a well-known fact, 42 times.")).toBe(6);
    expect(countWords('-- - *')).toBe(0);
    expect(countWords('')).toBe(0);
  });
  // Totals the engine's outline gives for the same chapters (wordsIn over parseScenes bodies).
  it.each([
    ['## A\nShe ran—fast—away.', 2],
    ['## A\nand/or e.g. U.S. 3.5 wait…what', 5],
    ['## A\n> "Run," she said.\n\nText', 4],
    ['## A\n> pov: Ann\n> gist: g\nText', 1],
    ['## A\n[[Long Target Name|Bob]] went.', 4],
    ['## A\n[[Long Target Name]] went.', 4],
    ['## A\n日本語の文章です。', 1],
    ['## A\n*emph* **b** -- -', 2],
    ['## A\nhello <!-- skip me --> world', 2],
    ['---\ntitle: a b c\n---\nIntro words\n## A\nx', 3],
  ])('matches the engine outline: %j', (text, words) => {
    expect(chapterCounts(text).total).toBe(words);
  });
  it('treats only keyed > lines as a card', () => {
    expect(splitScenes('## A\n> not a card\nbody').scenes[0]?.cardEnd).toBe(5);
    expect(selectionWords('## A\n> gist: x y\nreal words\n', 0, 29)).toBe(2);
  });
  it('leaves out frontmatter, headings and cards', () => {
    const c = chapterCounts(CHAPTER);
    expect(c.intro).toBe(3);
    expect(c.scenes).toEqual([9, 3]);
    expect(c.total).toBe(15);
  });
  it('tracks net words added today, starting from the first count', () => {
    const today = dayKey(new Date(2026, 0, 5));
    expect(today).toBe('2026-01-05');
    let day = parseDay(null, today);
    day = recordChapter(day, 'a.md', 1000);
    day = recordChapter(day, 'a.md', 1150);
    day = recordChapter(day, 'b.md', 200);
    day = recordChapter(day, 'b.md', 180);
    expect(wordsToday(day)).toBe(130);
    expect(wordsToday(recordChapter(day, 'a.md', 900))).toBe(0);
    expect(parseDay(JSON.stringify(day), today)).toEqual(day);
    expect(parseDay(JSON.stringify(day), '2026-01-06').chapters).toEqual({});
    expect(parseDay('{nope', today).chapters).toEqual({});
  });
});

describe('scene outline', () => {
  it('finds scenes, gists and the one at the cursor', () => {
    const { scenes } = splitScenes(CHAPTER);
    expect(scenes.map((s) => s.title)).toEqual(['Dawn', 'Dusk']);
    expect(scenes[0]?.gist).toBe('the sun comes up');
    expect(sceneIndexAt(scenes, 0)).toBeNull();
    expect(sceneIndexAt(scenes, CHAPTER.indexOf('She walked'))).toBe(0);
    expect(sceneIndexAt(scenes, CHAPTER.indexOf('It was'))).toBe(1);
  });
  const text = 'pre\n\n## A\na1\n\n## B\n> gist: bee\nb1\n\n## C\nc1\n';
  it('moves a scene to the front, the middle and the end', () => {
    expect(moveScene(text, 2, 0)).toBe('pre\n\n## C\nc1\n\n## A\na1\n\n## B\n> gist: bee\nb1\n');
    expect(moveScene(text, 0, 1)).toBe('pre\n\n## B\n> gist: bee\nb1\n\n## A\na1\n\n## C\nc1\n');
    expect(moveScene(text, 0, 2)).toBe('pre\n\n## B\n> gist: bee\nb1\n\n## C\nc1\n\n## A\na1\n');
  });
  it('keeps frontmatter on top and a missing final newline missing', () => {
    expect(moveScene('---\nt: 1\n---\n## A\na\n\n## B\nb', 1, 0)).toBe(
      '---\nt: 1\n---\n## B\nb\n\n## A\na',
    );
  });
  it('normalises the gap between scenes to one blank line', () => {
    expect(moveScene('## A\na\n\n\n\n## B\nb\n', 1, 0)).toBe('## B\nb\n\n## A\na\n');
  });
  it('ignores impossible moves and headings inside code fences', () => {
    expect(moveScene(text, 0, 0)).toBe(text);
    expect(moveScene(text, 0, 5)).toBe(text);
    expect(splitScenes('## A\n```\n## not\n```\n').scenes).toHaveLength(1);
  });
});

const md = (doc: string, anchor = 0, head = anchor) =>
  EditorState.create({
    doc,
    selection: EditorSelection.single(anchor, head),
    extensions: [markdown({ base: markdownLanguage }), history()],
  });

describe('live preview', () => {
  const doc = 'one *two* here\nthree **four** and ~~five~~\n## Head [[Old Mill|mill]]';
  const all = (state: EditorState) => [{ from: 0, to: state.doc.length }];
  const hidden = (state: EditorState) =>
    previewRanges(state, all(state)).hide.map(([a, b]) => state.sliceDoc(a, b));
  it('hides marks away from the cursor', () => {
    expect(hidden(md(doc, doc.length))).toEqual(['*', '*', '**', '**', '~~', '~~']);
  });
  it('shows marks on the line the cursor is on', () => {
    const state = md(doc, 3);
    const marks = previewRanges(state, all(state)).hide.map(([a]) => state.doc.lineAt(a).number);
    expect(marks).not.toContain(1);
    expect(marks).toContain(2);
  });
  it('shows marks when a selection touches the line', () => {
    const state = md(doc, 16, 20);
    const marks = previewRanges(state, all(state)).hide.map(([a]) => state.doc.lineAt(a).number);
    expect(marks).not.toContain(2);
  });
  it('hides the target of a labelled link and dims heading marks', () => {
    const state = md(doc, 0);
    const preview = previewRanges(state, all(state));
    expect(preview.hide.map(([a, b]) => state.sliceDoc(a, b))).toContain('[[Old Mill|');
    expect(preview.hide.map(([a, b]) => state.sliceDoc(a, b))).toContain(']]');
    expect(preview.dim.map(([a, b]) => state.sliceDoc(a, b))).toEqual(['##']);
  });
  it('handles ***both*** and only looks at the ranges it is given', () => {
    const state = md('x ***both*** y\n\nlater *it*', 25);
    expect(previewRanges(state, [{ from: 0, to: 14 }]).hide).toHaveLength(4);
    expect(previewRanges(state, [{ from: 0, to: 0 }]).hide.length).toBeLessThan(4);
  });
});

function typed(text: string, ch: string, at = text.length) {
  let state = md(text, at);
  const target = {
    get state() {
      return state;
    },
    dispatch: (tr: Transaction) => {
      state = tr.state;
    },
  };
  const handled = typeSmart(target, at, ch);
  return {
    handled,
    doc: state.doc.toString(),
    get state() {
      return state;
    },
    target,
  };
}

describe('smart typography', () => {
  it('opens and closes double quotes', () => {
    expect(typed('', '"').doc).toBe('“');
    expect(typed('He said ', '"').doc).toBe('He said “');
    expect(typed('(', '"').doc).toBe('(“');
    expect(typed('Hello', '"').doc).toBe('Hello”');
    expect(typed('“Hi.', '"').doc).toBe('“Hi.”');
  });
  it('opens and closes single quotes and apostrophes', () => {
    expect(typed('don', "'").doc).toBe('don’');
    expect(typed('She said ', "'").doc).toBe('She said ‘');
    expect(typed('', "'").doc).toBe('‘');
    expect(typed('‘Hi', "'").doc).toBe('‘Hi’');
  });
  it('turns -- into an em dash but keeps --- on a line', () => {
    expect(typed('wait-', '-').doc).toBe('wait—');
    expect(typed('-', '-').doc).toBe('—');
    expect(typed('—', '-').doc).toBe('---');
    expect(typed('a', '-').handled).toBe(false);
  });
  it('turns ... into an ellipsis', () => {
    expect(typed('wait..', '.').doc).toBe('wait…');
    expect(typed('wait.', '.').handled).toBe(false);
    expect(typed('wait...', '.').handled).toBe(false);
  });
  it('undo gives back what was typed, then the next undo removes it', () => {
    const result = typed('wait-', '-');
    expect(result.doc).toBe('wait—');
    let state = result.state;
    undo({
      state,
      dispatch: (tr) => {
        state = tr.state;
      },
    });
    expect(state.doc.toString()).toBe('wait--');
    undo({
      state,
      dispatch: (tr) => {
        state = tr.state;
      },
    });
    expect(state.doc.toString()).toBe('wait-');
  });
  it('leaves code, cards, links, comments and frontmatter alone', () => {
    expect(typed('use `a ', '"').handled).toBe(false);
    expect(typed('```\ncode ', '"').handled).toBe(false);
    expect(typed('> gist: he said ', '"').handled).toBe(false);
    expect(typed('see [[Old ', '"').handled).toBe(false);
    expect(typed('<!-- note ', '"').handled).toBe(false);
    expect(typed('---\ntitle: it\n---\nbody', "'", 13).handled).toBe(false);
    expect(typed('---\ntitle: x\n---\nit', "'").doc).toBe('---\ntitle: x\n---\nit’');
  });
  it('is a plain function of the text before the cursor', () => {
    const state = md('abc', 3);
    expect(smartSubstitution(state, 3, 'x')).toBeNull();
  });
});

describe('panels without a chapter open', () => {
  it('say so instead of listing scenes', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { SceneOutline } = await import('./writing-scenes');
    const { StatusLine } = await import('./writing-status');
    expect(renderToStaticMarkup(createElement(SceneOutline, { path: 'x.md' }))).toContain(
      'Open the chapter',
    );
    const status = renderToStaticMarkup(
      createElement(StatusLine, {
        path: 'x.md',
        preview: true,
        onPreview: () => {},
        typography: 'smart',
      }),
    );
    expect(status).toContain('Chapter 0 words');
    expect(status).toContain('Live preview');
  });
});

/** Types a string one character at a time, like a keyboard. */
function keys(text: string, doc = '') {
  let state = md(doc, doc.length);
  for (const ch of text) {
    const pos = state.selection.main.head;
    const target = {
      get state() {
        return state;
      },
      dispatch: (tr: Transaction) => {
        state = tr.state;
      },
    };
    if (!typeSmart(target, pos, ch))
      state = state.update({
        changes: { from: pos, insert: ch },
        selection: { anchor: pos + 1 },
        userEvent: 'input.type',
      }).state;
  }
  return state.doc.toString();
}

describe('smart typography edge cases', () => {
  it('keeps comment openers, long dashes and addresses literal', () => {
    expect(keys('<!-- a -->')).toBe('<!-- a -->');
    expect(keys('a---b')).toBe('a---b');
    expect(keys('a--b')).toBe('a—b');
    expect(keys('see http://x.com/a--b')).toBe('see http://x.com/a--b');
  });
  it('does not touch an unclosed frontmatter', () => {
    expect(keys('title: "a"', '---\n')).toBe('---\ntitle: "a"');
    expect(keys('"a"', '---\ntitle: x\n---\n')).toBe('---\ntitle: x\n---\n“a”');
  });
  it('opens quotes after emphasis marks and an ellipsis', () => {
    expect(keys('*"Run!"*')).toBe('*“Run!”*');
    expect(keys('**"Run!"**')).toBe('**“Run!”**');
    expect(keys('_"x"_')).toBe('_“x”_');
    expect(keys('…"x"')).toBe('…“x”');
    expect(keys('wait…"')).toBe('wait…”');
  });
  it('turns elisions and decades into apostrophes', () => {
    expect(keys("'90s")).toBe('’90s');
    expect(keys("'tis ")).toBe('’tis ');
    expect(keys("'twas, 'em 'til")).toBe('’twas, ’em ‘til');
    expect(keys("rock 'n' roll")).toBe('rock ’n’ roll');
    expect(keys("'Hi' ")).toBe('‘Hi’ ');
  });
  it('applies to every cursor and replaces a selection', () => {
    let state = EditorState.create({
      doc: 'a \nb \n[x]',
      selection: EditorSelection.create([
        EditorSelection.cursor(2),
        EditorSelection.cursor(5),
        EditorSelection.range(6, 9),
      ]),
      extensions: [
        history(),
        EditorState.allowMultipleSelections.of(true),
        markdown({ base: markdownLanguage }),
      ],
    });
    typeSmart(
      {
        get state() {
          return state;
        },
        dispatch: (tr) => {
          state = tr.state;
        },
      },
      2,
      '"',
    );
    expect(state.doc.toString()).toBe('a “\nb “\n“');
    expect(state.selection.ranges.map((r) => r.head)).toEqual([3, 7, 9]);
    undo({
      state,
      dispatch: (tr) => {
        state = tr.state;
      },
    });
    expect(state.doc.toString()).toBe('a "\nb "\n"');
  });
});

describe('moveScene keeps each scene exactly', () => {
  it('preserves trailing hard-break spaces', () => {
    expect(moveScene('## A\na  \n\n\n\n## B\nb\n\n\n', 0, 1)).toBe('## B\nb\n\n## A\na  \n');
  });
});

describe('smart characters at several cursors', () => {
  function multi(text: string, chars: string) {
    const sel: ReturnType<typeof EditorSelection.cursor>[] = [];
    let doc = '';
    for (const c of text) {
      if (c === '|') sel.push(EditorSelection.cursor(doc.length));
      else doc += c;
    }
    let state = EditorState.create({
      doc,
      selection: EditorSelection.create(sel),
      extensions: [
        history(),
        markdown({ base: markdownLanguage }),
        EditorState.allowMultipleSelections.of(true),
      ],
    });
    for (const ch of chars) {
      const target = {
        get state() {
          return state;
        },
        dispatch: (tr: Transaction) => {
          state = tr.state;
        },
      };
      if (!typeSmart(target, state.selection.main.from, ch))
        state = state.update(state.replaceSelection(ch)).state;
    }
    const heads = state.selection.ranges.map((r) => r.head);
    return { doc: state.doc.toString(), heads, state, original: doc };
  }
  it.each([
    ['x|\ny|', '--', 'x—\ny—'],
    ['|\n|', '---', '---\n---'],
    ['a-| b|', '-', 'a— b—'.replace('b—', 'b-')],
    ['a..|\nb..|', '.', 'a…\nb…'],
    ['a..| b|', '.', 'a… b.'],
  ])('%j typing %j', (text, chars, expected) => {
    const r = multi(text, chars);
    expect(r.doc).toBe(expected);
    expect(r.heads).toHaveLength(2);
    for (const head of r.heads) expect(head).toBeLessThanOrEqual(r.doc.length);
  });
  it('keeps every cursor after the new text and undoes in one step', () => {
    const r = multi('a..|\nb..|', '.');
    expect(r.heads).toEqual([2, 5]);
    let state = r.state;
    undo({
      state,
      dispatch: (tr) => {
        state = tr.state;
      },
    });
    expect(state.doc.toString()).toBe('a...\nb...');
  });
});
