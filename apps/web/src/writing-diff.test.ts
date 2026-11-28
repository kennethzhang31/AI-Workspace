import { describe, expect, it } from 'vitest';
import { changedRows, diffParagraphs, diffWords, mergeChoices, paragraphs } from './writing-diff';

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
    expect(diffParagraphs('A\n\nB', 'X\n\nY\n\nZ').map((row) => row.kind)).toEqual([
      'changed',
      'changed',
      'added',
    ]);
  });
  it('merges the picked rows only', () => {
    const rows = diffParagraphs('A\n\nB\n\nC', 'A2\n\nB\n\nC2\n\nD');
    expect(rows.map((row) => row.kind)).toEqual(['changed', 'same', 'changed', 'added']);
    expect(mergeChoices(rows, new Set([0, 2, 3]))).toBe('A2\n\nB\n\nC2\n\nD');
    expect(mergeChoices(rows, new Set())).toBe('A\n\nB\n\nC');
    expect(mergeChoices(rows, new Set([2]))).toBe('A\n\nB\n\nC2');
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
