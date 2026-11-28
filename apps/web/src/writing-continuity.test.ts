import type { ExtractReportOp } from '@ai-workspace/shared';
import { describe, expect, it } from 'vitest';
import { describeOp, fixInstruction, locateQuote, pendingOps } from './writing-continuity';

describe('locateQuote', () => {
  const original = 'He raised his left arm.\n\nThen he left.';
  const doc = `## S\n\n${original}\n`;
  const passage = { from: 6, original };
  it('finds the quote where the check saw it', () => {
    const at = locateQuote(doc, { quote: 'his left arm' }, passage);
    expect(doc.slice(at?.from, at?.to)).toBe('his left arm');
    expect(at?.from).toBe(6 + original.indexOf('his left arm'));
  });
  it('follows the text when the note has shifted', () => {
    const moved = `## S\n\nNew line.\n\n${original}\n`;
    const at = locateQuote(moved, { quote: 'Then he left.' }, passage);
    expect(moved.slice(at?.from, at?.to)).toBe('Then he left.');
  });
  it('picks the match closest to the original place', () => {
    const twice = 'a x b x c';
    expect(
      locateQuote(`${twice}\n${twice}`, { quote: 'x' }, { from: 13, original: twice }),
    ).toEqual({ from: 16, to: 17 });
  });
  it('prefers a match inside the checked passage', () => {
    const text = 'x one\n\nlead x two';
    expect(locateQuote(`x outside\n${text}`, { quote: 'x' }, { from: 10, original: text })).toEqual(
      {
        from: 10,
        to: 11,
      },
    );
    const doc = `x out\n${'-'.repeat(30)}\nq x w`;
    expect(locateQuote(doc, { quote: 'x' }, { from: 37, original: 'q x w' })).toEqual({
      from: 39,
      to: 40,
    });
  });
  it('gives up on unlocated or missing quotes', () => {
    expect(locateQuote(doc, { quote: 'his left arm', unlocated: true }, passage)).toBeNull();
    expect(locateQuote(doc, { quote: 'gone', unlocated: false }, passage)).toBeNull();
    expect(locateQuote(doc, { quote: '' }, passage)).toBeNull();
  });
});

describe('fixInstruction', () => {
  it('includes the suggestion when there is one', () => {
    expect(fixInstruction({ problem: 'Arm is lost.', suggestion: 'Use his right arm.' })).toBe(
      'Fix this continuity problem: Arm is lost. Suggested fix: Use his right arm.',
    );
    expect(fixInstruction({ problem: 'Arm is lost.' })).toBe(
      'Fix this continuity problem: Arm is lost.',
    );
  });
});

describe('describeOp', () => {
  const base = { baseVersion: null, creates: false, applied: undefined };
  const state: ExtractReportOp = {
    ...base,
    kind: 'state',
    note: 'Sasuke',
    attribute: 'arm',
    value: 'bare',
    target: 'N/Fics/D/Characters/Sasuke.md',
    preview: 'Sasuke › State: - arm: bare — since [[N/Fics/D/Chapters/01]]',
  };
  it('names the kind, the note and the text', () => {
    expect(describeOp(state)).toEqual({
      label: 'State',
      target: 'N/Fics/D/Characters/Sasuke',
      text: 'State: - arm: bare — since [[N/Fics/D/Chapters/01]]',
    });
  });
  it('says when a fic note is created', () => {
    expect(describeOp({ ...state, creates: true }).text).toContain(
      'creates N/Fics/D/Characters/Sasuke.md',
    );
    const made: ExtractReportOp = {
      ...base,
      kind: 'new_note',
      title: 'Mira',
      type: 'character',
      summary: 'x',
      target: 'N/Fics/D/Characters/Mira.md',
      creates: true,
      preview: 'New character note Mira: x',
    };
    expect(describeOp(made).text).toBe('New character note Mira: x');
  });
  it('lists the changes not applied yet', () => {
    expect(pendingOps([state, { ...state, applied: true }, state])).toEqual([0, 2]);
  });
});
