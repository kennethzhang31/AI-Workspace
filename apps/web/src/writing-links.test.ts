import type { LibraryTreeNode } from '@ai-workspace/shared';
import { describe, expect, it } from 'vitest';
import {
  ficFolders,
  findLinks,
  linkAt,
  linkQuery,
  linkTextFor,
  matchNotes,
  noteRefs,
} from './writing-links';

describe('wikilinks', () => {
  it('finds links with headings and labels', () => {
    const text = 'a [[Sasuke]] b [[Naruto/Canon/Sasuke#Voice|him]] [[ ]]';
    expect(findLinks(text).map((link) => link.target)).toEqual(['Sasuke', 'Naruto/Canon/Sasuke']);
    expect(findLinks(text, 10)[0]?.from).toBe(12);
  });
  it('finds the link under a position', () => {
    expect(linkAt('x [[A]] y', 4)?.target).toBe('A');
    expect(linkAt('x [[A]] y', 0)).toBeNull();
  });
  it('reads the text typed after an open [[', () => {
    expect(linkQuery('see [[Sas')).toEqual({ query: 'Sas', from: 6 });
    expect(linkQuery('see [[Sasuke]] and')).toBeNull();
    expect(linkQuery('no link')).toBeNull();
  });
});

const tree: LibraryTreeNode[] = [
  {
    name: 'Naruto',
    path: 'Naruto',
    kind: 'dir',
    children: [
      {
        name: 'Canon',
        path: 'Naruto/Canon',
        kind: 'dir',
        children: [{ name: 'Sasuke', path: 'Naruto/Canon/Sasuke.md', kind: 'note' }],
      },
      {
        name: 'Fics',
        path: 'Naruto/Fics',
        kind: 'dir',
        children: [{ name: 'Dawn', path: 'Naruto/Fics/Dawn', kind: 'dir', children: [] }],
      },
    ],
  },
  {
    name: 'Crossovers',
    path: 'Crossovers',
    kind: 'dir',
    children: [{ name: 'Mix', path: 'Crossovers/Mix', kind: 'dir', children: [] }],
  },
  { name: 'Sasuke', path: 'Bleach/Sasuke.md', kind: 'note' },
];

describe('note matching', () => {
  const notes = noteRefs(tree);
  it('flattens notes and matches titles first', () => {
    expect(notes.map((note) => note.path)).toEqual(['Naruto/Canon/Sasuke.md', 'Bleach/Sasuke.md']);
    expect(matchNotes(notes, 'sas')).toHaveLength(2);
    expect(matchNotes(notes, 'naruto sas')).toHaveLength(1);
    expect(matchNotes(notes, 'zzz')).toEqual([]);
    expect(
      matchNotes([{ path: 'a/Sasuke.md', title: 'Sasuke', aliases: ['Uchiha'] }], 'uchi'),
    ).toHaveLength(1);
  });
  it('uses the full path when titles collide', () => {
    expect(linkTextFor(notes[0] as (typeof notes)[0], notes)).toBe('Naruto/Canon/Sasuke');
    expect(linkTextFor({ path: 'x/Only.md', title: 'Only' }, notes)).toBe('Only');
  });
  it('lists fic folders of a fandom plus crossovers', () => {
    expect(ficFolders(tree, 'Naruto')).toEqual(['Naruto/Fics/Dawn', 'Crossovers/Mix']);
  });
});
