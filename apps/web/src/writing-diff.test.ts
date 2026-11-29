import { describe, expect, it } from 'vitest';
import {
  changedRows,
  type DiffRow,
  diffParagraphs,
  diffWords,
  mergeChoices,
  paragraphs,
} from './writing-diff';

describe('paragraph diff', () => {
  it('splits on blank lines', () => {
    expect(paragraphs('A\nstill A\n\n\nB\n \nC\n')).toEqual(['A\nstill A', 'B', 'C']);
  });
  it('anchors matching paragraphs and pairs the ones between them', () => {
    const rows = diffParagraphs('One\n\nTwo\n\nThree', 'One\n\nTwo changed\n\nThree');
    expect(rows.map((row) => row.kind)).toEqual(['same', 'changed', 'same']);
    expect(changedRows(rows)).toEqual([1]);
  });
  it('reports added and removed paragraphs', () => {
    expect(diffParagraphs('A\n\nB', 'A\n\nB\n\nC').map((row) => row.kind)).toEqual([
      'same',
      'same',
      'added',
    ]);
    expect(diffParagraphs('A\n\nB\n\nC', 'A\n\nC').map((row) => row.kind)).toEqual([
      'same',
      'removed',
      'same',
    ]);
    // Unrelated paragraphs are a removal plus an addition, not a bogus "changed" pairing.
    expect(diffParagraphs('A\n\nB', 'X\n\nY\n\nZ').map((row) => row.kind)).toEqual([
      'removed',
      'removed',
      'added',
      'added',
      'added',
    ]);
    expect(diffParagraphs('A', 'X').map((row) => row.kind)).toEqual(['changed']);
  });
  it('merges the picked rows only', () => {
    const rows = diffParagraphs('A\n\nB\n\nC one', 'A2\n\nB\n\nC one two\n\nD');
    expect(rows.map((row) => row.kind)).toEqual(['changed', 'same', 'changed', 'added']);
    expect(mergeChoices(rows, new Set([0, 2, 3]))).toBe('A2\n\nB\n\nC one two\n\nD');
    expect(mergeChoices(rows, new Set())).toBe('A\n\nB\n\nC one');
    expect(mergeChoices(rows, new Set([2]))).toBe('A\n\nB\n\nC one two');
    const removal = diffParagraphs('A\n\nB', 'A');
    expect(mergeChoices(removal, new Set())).toBe('A\n\nB');
    expect(mergeChoices(removal, new Set([1]))).toBe('A');
  });
});

describe('word diff', () => {
  it('marks only the words that changed', () => {
    const parts = diffWords('the quick brown fox', 'the slow brown fox');
    expect(parts.filter((part) => part.kind === 'del').map((part) => part.text)).toEqual(['quick']);
    expect(parts.filter((part) => part.kind === 'add').map((part) => part.text)).toEqual(['slow']);
    expect(parts.map((part) => part.text).join('')).toBe('the quickslow brown fox');
  });
  it('handles empty sides', () => {
    expect(diffWords('', 'new text')).toEqual([{ kind: 'add', text: 'new text' }]);
    expect(diffWords('old', '')).toEqual([{ kind: 'del', text: 'old' }]);
  });
});

describe('byte-exact merge and stopped drafts', () => {
  it('puts rejected paragraphs and their gaps back unchanged', () => {
    const original = 'A  \n\n\nB with  spaces\n \nC';
    const rows = diffParagraphs(original, 'A2\n\nB with  spaces\n\nC2');
    expect(mergeChoices(rows, new Set())).toBe(original);
    expect(mergeChoices(rows, new Set([0]))).toBe('A2\n\n\nB with  spaces\n \nC');
  });
  it('keeps the paragraphs a stopped draft never reached', () => {
    const rows = diffParagraphs('One\n\nTwo\n\nThree\n\nFour', 'One better\n\nTwo', true);
    expect(rows.map((row) => row.kind)).toEqual(['changed', 'same', 'same', 'same']);
    // Even with every changed row picked, the unreached ones stay.
    expect(mergeChoices(rows, new Set(changedRows(rows)))).toBe(
      'One better\n\nTwo\n\nThree\n\nFour',
    );
    // A finished draft that drops paragraphs still shows them as removals.
    expect(diffParagraphs('One\n\nTwo', 'One').map((row) => row.kind)).toEqual(['same', 'removed']);
  });
});

const A = 'The old harbour town sat quietly beneath grey skies while fishermen mended nets.';
const A1 = 'The old harbour town sat quietly beneath grey skies.';
const A2 = 'Meanwhile the fishermen mended their nets on the docks.';
const B = 'Marta walked slowly toward the lighthouse carrying a heavy lantern.';
const B2 = 'Marta walked slowly toward the lighthouse carrying a brass lantern.';
const C = 'Nobody in the village remembered who had built the lighthouse originally.';
const C2 = 'Nobody in the village remembered who had built the lighthouse long ago.';
const N = 'Zebras gallop across distant savannas.';

describe('similarity alignment', () => {
  it('shows a split paragraph as one atomic row', () => {
    const rows = diffParagraphs(`${A}\n\n${B}`, `${A1}\n\n${A2}\n\n${B2}`);
    expect(rows.map((row) => row.kind)).toEqual(['changed', 'changed']);
    expect(rows[0]?.before).toBe(A);
    expect(rows[0]?.after).toBe(`${A1}\n\n${A2}`);
    expect(mergeChoices(rows, new Set())).toBe(`${A}\n\n${B}`);
    expect(mergeChoices(rows, new Set([0]))).toBe(`${A1}\n\n${A2}\n\n${B}`);
    expect(mergeChoices(rows, new Set([1]))).toBe(`${A}\n\n${B2}`);
  });
  it('shows merged paragraphs as one row and restores the original gap', () => {
    const original = `${A1}\n\n\n${A2}\n\n${B}`;
    const rows = diffParagraphs(original, `${A1} ${A2}\n\n${B}`);
    expect(rows.map((row) => row.kind)).toEqual(['changed', 'same']);
    expect(rows[0]?.before).toBe(`${A1}\n\n\n${A2}`);
    expect(mergeChoices(rows, new Set())).toBe(original);
    expect(mergeChoices(rows, new Set([0]))).toBe(`${A1} ${A2}\n\n${B}`);
  });
  it('keeps an insertion or deletion in the middle from shifting pairs', () => {
    const ins = diffParagraphs(`${A}\n\n${B}\n\n${C}`, `${A1}\n\n${N}\n\n${B2}\n\n${C2}`);
    expect(ins.map((row) => row.kind)).toEqual(['changed', 'added', 'changed', 'changed']);
    expect(ins[2]).toMatchObject({ before: B, after: B2 });
    const del = diffParagraphs(`${A}\n\n${N}\n\n${B}\n\n${C}`, `${A1}\n\n${B2}\n\n${C2}`);
    expect(del.map((row) => row.kind)).toEqual(['changed', 'removed', 'changed', 'changed']);
    expect(del[2]).toMatchObject({ before: B, after: B2 });
  });
  it('never duplicates or loses text for any subset of rows', () => {
    const fixtures: [string, string][] = [
      [`${A}\n\n${B}`, `${A1}\n\n${A2}\n\n${B2}`],
      [`${A1}\n\n${A2}\n\n${B}`, `${A}\n\n${B2}`],
      [`${A}\n\n${B}\n\n${C}`, `${A1}\n\n${N}\n\n${B2}\n\n${C2}`],
      [`${A}\n\n${B}\n\n${C}`, `${N}\n\nPenguins waddle across frozen shores at dawn.`],
      [`${A}\n\n\n${B}\n \n${C}`, `${C2}\n${A1}\n${B2}`],
    ];
    for (const [original, output] of fixtures) {
      const rows = diffParagraphs(original, output);
      const ids = changedRows(rows);
      expect(mergeChoices(rows, new Set())).toBe(original.trim());
      const outs = paragraphs(output).length === 1 ? output.split('\n') : paragraphs(output);
      const count = (text: string, part: string) => text.split(part).length - 1;
      expect(mergeChoices(rows, new Set(ids))).toSatisfy((all: string) =>
        outs.every((para) => count(all, para) === 1),
      );
      for (let mask = 0; mask < 1 << ids.length; mask++) {
        const picked = new Set(ids.filter((_, k) => mask & (1 << k)));
        const merged = mergeChoices(rows, picked);
        for (const para of paragraphs(original)) {
          const row = rows.findIndex((r) => (r.before ?? '').includes(para));
          expect(count(merged, para)).toBeLessThanOrEqual(1);
          if (row >= 0 && !picked.has(row)) expect(count(merged, para)).toBe(1);
        }
        rows.forEach((row, index) => {
          if (row.after === null || row.kind === 'same' || original.includes(row.after)) return;
          expect(count(merged, row.after)).toBe(picked.has(index) ? 1 : 0);
        });
      }
    }
  });
  it('treats single newlines in the output as paragraph breaks', () => {
    const rows = diffParagraphs(`${A}\n\n${B}`, `${A}\n${B2}`);
    expect(rows.map((row) => row.kind)).toEqual(['same', 'changed']);
    expect(mergeChoices(rows, new Set())).toBe(`${A}\n\n${B}`);
    expect(mergeChoices(rows, new Set([1]))).toBe(`${A}\n\n${B2}`);
  });
  it('keeps the original gaps of unpicked rows', () => {
    const original = `${A}\n\n\n${B}\n\n\n\n${C}`;
    const rows = diffParagraphs(original, `${A1}\n\n${A2}\n\n${B}\n\n${C2}`);
    expect(mergeChoices(rows, new Set())).toBe(original);
    expect(mergeChoices(rows, new Set([0]))).toBe(`${A1}\n\n${A2}\n\n\n${B}\n\n\n\n${C}`);
  });

  it('does not normalise stanzas or multi-line paragraphs', () => {
    const poem = 'Roses are red\nViolets are blue\n\nSugar is sweet\nAnd so are you';
    const rows = diffParagraphs(poem, 'Roses are red\nViolets are blue\nSugar is sweet');
    expect(mergeChoices(rows, new Set())).toBe(poem);
    expect(rows.some((row) => row.kind === 'changed' && row.before.includes('\n'))).toBe(true);
    expect(rows.filter((row) => row.kind !== 'removed').length).toBeGreaterThan(0);
    const dialogue = '"Hello," she said.\n"Hi," he said.\n\nThe door closed.';
    const out = diffParagraphs(dialogue, '"Hello," she said.\n"Hi," he replied.\nThe door closed.');
    expect(out.map((row) => row.kind)).not.toContain('same');
    expect(mergeChoices(out, new Set())).toBe(dialogue);
  });
  it('documents separators: added rows get a blank line, a group keeps the last original gap', () => {
    const rows = diffParagraphs(`${A}\n\n\n${B}`, `${A}\n\n${B}\n\n${N}`);
    expect(rows[2]).toMatchObject({ kind: 'added', sep: '\n\n' });
    const split = diffParagraphs(`${A}\n \n${B}`, `${A1}\n\n${A2}\n\n${B2}`);
    expect(split[0]).toMatchObject({ kind: 'changed', sep: '\n \n' });
    expect(mergeChoices(split, new Set([0, 1]))).toBe(`${A1}\n\n${A2}\n \n${B2}`);
  });
});

describe('stopped drafts', () => {
  it('pairs the cut-short last paragraph with the next original and keeps the rest', () => {
    const rows = diffParagraphs('A\n\nB\n\nC', 'A\n\nMarta', true);
    expect(rows.map((row) => row.kind)).toEqual(['same', 'changed', 'same']);
    expect(rows[1]).toMatchObject({ before: 'B', after: 'Marta' });
    expect(mergeChoices(rows, new Set(changedRows(rows)))).toBe('A\n\nMarta\n\nC');
    // Unpicking the last changed row keeps every original.
    expect(mergeChoices(rows, new Set())).toBe('A\n\nB\n\nC');
  });
  it('handles a cut-short paragraph after earlier edits and past the end', () => {
    const rows = diffParagraphs(
      `${A}\n\n${B}\n\n${C}\n\n${N}`,
      `${A1}\n\n${A2}\n\n${B2}\n\nNobody in`,
      true,
    );
    expect(rows.map((row) => row.kind)).toEqual(['changed', 'changed', 'changed', 'same']);
    expect(rows[2]).toMatchObject({ before: C, after: 'Nobody in' });
    const picked = changedRows(rows).slice(0, -1);
    expect(mergeChoices(rows, new Set(picked))).toBe(`${A1}\n\n${A2}\n\n${B2}\n\n${C}\n\n${N}`);
    expect(diffParagraphs('A', 'A\n\nMore', true).map((row) => row.kind)).toEqual([
      'same',
      'added',
    ]);
  });
});

describe('scale', () => {
  const vocab = Array.from({ length: 300 }, (_, k) => `w${k}`);
  const draft = (seed: number, count: number, words: number) => {
    let state = seed;
    const next = () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state;
    };
    return Array.from({ length: count }, () =>
      Array.from({ length: words }, () => vocab[next() % vocab.length]).join(' '),
    ).join('\n\n');
  };
  it('aligns a 200 paragraph full rewrite quickly without positional fallback', () => {
    const original = draft(1, 200, 120);
    const output = draft(2, 200, 120);
    const start = performance.now();
    const rows = diffParagraphs(original, output);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(mergeChoices(rows, new Set())).toBe(original);
  });
  it('splits paragraph 0 of a 60 paragraph text without duplicating anything', () => {
    const para = (i: number) => Array.from({ length: 30 }, (_, k) => `p${i}w${k}`);
    const original = Array.from({ length: 60 }, (_, i) => para(i).join(' ')).join('\n\n');
    const first = para(0);
    const output = [
      first.slice(0, 15).join(' '),
      first.slice(15).join(' '),
      ...Array.from({ length: 59 }, (_, k) => [...para(k + 1).slice(0, 29), `x${k}`].join(' ')),
    ].join('\n\n');
    const rows = diffParagraphs(original, output);
    expect(rows).toHaveLength(60);
    expect(rows[0]).toMatchObject({ kind: 'changed', before: para(0).join(' ') });
    expect(mergeChoices(rows, new Set())).toBe(original);
    const rest = new Set(changedRows(rows).filter((index) => index !== 0));
    const merged = mergeChoices(rows, rest);
    expect(merged.split('p0w0 ').length - 1).toBe(1);
    expect(merged.split('p0w29').length - 1).toBe(1);
  });
});

const count = (text: string, part: string) => text.split(part).length - 1;
/** Every sampled subset of rows keeps each original once and each picked/unpicked new text right. */
function checkSubsets(original: string, rows: DiffRow[], samples: number) {
  const ids = changedRows(rows);
  expect(mergeChoices(rows, new Set())).toBe(original.trim());
  let state = 7;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  for (let sample = 0; sample < samples; sample++) {
    const picked = new Set(ids.filter(() => next() < (sample === 0 ? 1 : next())));
    const merged = mergeChoices(rows, picked);
    rows.forEach((row, index) => {
      if (row.kind !== 'same' && row.before !== null && !picked.has(index))
        expect(count(merged, row.before)).toBe(1);
      if (row.after === null || row.kind === 'same' || original.includes(row.after)) return;
      expect(count(merged, row.after)).toBe(picked.has(index) ? 1 : 0);
    });
  }
}
const para = (k: number) =>
  `Paragraph ${k} talks about topic${k} with words w${k}a w${k}b w${k}c w${k}d w${k}e.`;

describe('drift and stopped drafts', () => {
  it('handles 15 splits at the start and 15 drops at the end of 60 paragraphs', () => {
    const paras = Array.from({ length: 60 }, (_, k) => para(k));
    const output: string[] = [];
    paras.forEach((text, k) => {
      if (k < 15)
        output.push(
          `Paragraph ${k} speaks about topic${k}`,
          `with words w${k}a w${k}b w${k}c w${k}d w${k}e.`,
        );
      else if (k < 45) output.push(text.replace('talks', 'speaks'));
    });
    const original = paras.join('\n\n');
    const rows = diffParagraphs(original, output.join('\n\n'));
    expect(
      rows.slice(0, 15).every((row) => row.kind === 'changed' && row.after.includes('\n\n')),
    ).toBe(true);
    expect(
      rows.slice(15, 45).every((row) => row.kind === 'changed' && !row.after.includes('\n\n')),
    ).toBe(true);
    expect(rows.slice(45).every((row) => row.kind === 'removed')).toBe(true);
    checkSubsets(original, rows, 60);
  });
  it('handles 12 inserts at the start and 12 drops at the end of 40 paragraphs', () => {
    const paras = Array.from({ length: 40 }, (_, k) => para(k));
    const inserts = Array.from(
      { length: 12 },
      (_, k) => `Brand new interlude ${k} with fresh n${k}a n${k}b n${k}c content.`,
    );
    const edited = paras.slice(0, 28).map((text) => text.replace('talks', 'speaks'));
    const original = paras.join('\n\n');
    const rows = diffParagraphs(original, [...inserts, ...edited].join('\n\n'));
    expect(rows.slice(0, 12).every((row) => row.kind === 'added')).toBe(true);
    expect(
      rows.slice(12, 40).every((row, k) => row.kind === 'changed' && row.before === paras[k]),
    ).toBe(true);
    expect(rows.slice(40).every((row) => row.kind === 'removed')).toBe(true);
    checkSubsets(original, rows, 60);
  });
  it('never deletes what a stopped draft has not reached', () => {
    const [a, b, c, d] = [
      A,
      B,
      C,
      'Rain began falling hard against the shutters of every cottage by evening.',
    ];
    // The caller's default: take every changed row except the last one, which is cut short.
    const defaults = (original: string, output: string) => {
      const rows = diffParagraphs(original, output, true);
      const ids = changedRows(rows);
      const cut = [...ids].reverse().find((index) => rows[index]?.kind === 'changed') as number;
      return mergeChoices(rows, new Set(ids.filter((index) => index !== cut)));
    };
    const first = defaults(`${a}\n\n${b}\n\n${c}\n\n${d}`, `${a}\n\n${N}\n\nMa`);
    for (const text of [a, b, c, d]) expect(count(first, text)).toBe(1);
    const second = defaults(
      `${a}\n\n${b}\n\n${c}`,
      'Grey clouds hung low over the quiet port.\n\nMar',
    );
    for (const text of [a, b, c]) expect(count(second, text)).toBe(1);
  });
});

describe('speed', () => {
  const vocab = Array.from({ length: 24 }, (_, k) => `word${k}`);
  const build = (seed: number) => {
    let state = seed;
    const next = () => {
      state = (state * 16807) % 2147483647;
      return state;
    };
    const original = Array.from({ length: 200 }, () =>
      Array.from({ length: 120 }, () => `${vocab[next() % 24]}${next() % 40}`),
    );
    const output = original.map((words) => words.map((w, k) => (k % 7 === 0 ? 'changed' : w)));
    const join = (list: string[][]) => list.map((words) => words.join(' ')).join('\n\n');
    return { original: join(original), output: join(output) };
  };
  it('aligns 200 paragraphs of 120 words, whole and stopped halfway, within a generous limit', () => {
    const { original, output } = build(1);
    const time = (run: () => unknown) => {
      const start = performance.now();
      run();
      return performance.now() - start;
    };
    expect(time(() => diffParagraphs(original, output))).toBeLessThan(500);
    const half = output.slice(0, Math.floor(output.length / 2));
    expect(time(() => diffParagraphs(original, half, true))).toBeLessThan(500);
  });
});

describe('moved text and jump-ahead', () => {
  it('makes a sentence moved over a paragraph boundary one atomic row', () => {
    const original =
      'Alpha one two three four five. Six seven eight.\n\nNine ten eleven twelve thirteen.';
    const output =
      'Alpha one two three four five.\n\nSix seven eight. Nine ten eleven twelve thirteen.';
    const rows = diffParagraphs(original, output);
    expect(rows.map((row) => row.kind)).toEqual(['changed']);
    expect(mergeChoices(rows, new Set())).toBe(original);
    expect(mergeChoices(rows, new Set([0]))).toBe(output);
  });
  it('keeps two independent light edits as two rows', () => {
    const rows = diffParagraphs(`${B}\n\n${C}`, `${B2}\n\n${C2}`);
    expect(rows.map((row) => row.kind)).toEqual(['changed', 'changed']);
    expect(mergeChoices(rows, new Set([1]))).toBe(`${B}\n\n${C2}`);
  });
  it('does not let a stopped draft skip originals to reach a later look-alike', () => {
    const o = [
      'Marta stood at the window watching the storm roll in from the sea.',
      'Her brother had not come home for three days and nobody knew why.',
      'The kettle whistled in the kitchen behind her.',
      'She thought about the letter hidden under the floorboards.',
      'Marta stood at the door and watched the storm finally reach the sea wall.',
      'Then the lights went out across the whole village.',
    ];
    const out = [
      'Marta waited by the window as the storm came in off the sea.',
      'Marta stood by the door, watching the storm reach the sea wall at last.',
      'Her bro',
    ];
    const rows = diffParagraphs(o.join('\n\n'), out.join('\n\n'), true);
    const ids = changedRows(rows);
    const cut = [...ids].reverse().find((index) => rows[index]?.kind === 'changed') as number;
    const merged = mergeChoices(rows, new Set(ids.filter((index) => index !== cut)));
    for (const text of o.slice(1)) expect(count(merged, text)).toBe(1);
    expect(rows.map((row) => row.kind)).not.toContain('removed');
  });
  it('merges a long reflow chain into one row', () => {
    const sentence = (k: number, t: string) =>
      `${t}${k} alpha${t}${k} beta${t}${k} gamma${t}${k} delta${t}${k}.`;
    const size = 6;
    const original = Array.from(
      { length: size },
      (_, k) => `${sentence(k, 'x')} ${sentence(k, 'y')}`,
    );
    const output = Array.from({ length: size }, (_, k) =>
      k === 0 ? sentence(0, 'x') : `${sentence(k - 1, 'y')} ${sentence(k, 'x')}`,
    );
    output[size - 1] += ` ${sentence(size - 1, 'y')}`;
    const rows = diffParagraphs(original.join('\n\n'), output.join('\n\n'));
    expect(rows.map((row) => row.kind)).toEqual(['changed']);
    expect(mergeChoices(rows, new Set())).toBe(original.join('\n\n'));
    expect(mergeChoices(rows, new Set([0]))).toBe(output.join('\n\n'));
  });
});
