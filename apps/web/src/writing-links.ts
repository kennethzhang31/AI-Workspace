import type { LibraryTreeNode } from '@ai-workspace/shared';

/** A `[[link]]` found in a line of text, with the document offsets of the whole link. */
export type WikiLink = { from: number; to: number; target: string };

const LINK = /\[\[([^[\]|#\n]+?)(?:#[^[\]|\n]*)?(?:\|[^[\]\n]*)?\]\]/g;

/** Every `[[target]]` in `text`; `offset` is where `text` starts in the document. */
export function findLinks(text: string, offset = 0): WikiLink[] {
  const found: WikiLink[] = [];
  for (const match of text.matchAll(LINK)) {
    const start = offset + (match.index ?? 0);
    const target = (match[1] ?? '').trim();
    if (target) found.push({ from: start, to: start + match[0].length, target });
  }
  return found;
}

/** The link whose brackets surround `position`, if any. */
export function linkAt(text: string, position: number): WikiLink | null {
  return findLinks(text).find((link) => position >= link.from && position <= link.to) ?? null;
}

/** The text typed after an unclosed `[[` just before `position`, or null outside one. */
export function linkQuery(lineBefore: string): { query: string; from: number } | null {
  const open = lineBefore.lastIndexOf('[[');
  if (open < 0) return null;
  const after = lineBefore.slice(open + 2);
  if (/[\]|#]/.test(after)) return null;
  return { query: after, from: open + 2 };
}

export type NoteRef = { path: string; title: string; aliases?: string[] };

/** Notes in the tree, flattened. */
export function noteRefs(tree: LibraryTreeNode[]): NoteRef[] {
  const out: NoteRef[] = [];
  const walk = (nodes: LibraryTreeNode[]) => {
    for (const node of nodes) {
      if (node.kind === 'note')
        out.push({ path: node.path, title: node.name, aliases: node.aliases });
      else walk(node.children ?? []);
    }
  };
  walk(tree);
  return out;
}

/** Notes whose title, aliases or path contain every word of `query`, title matches first. */
export function matchNotes(notes: NoteRef[], query: string, limit = 20): NoteRef[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored: { note: NoteRef; rank: number }[] = [];
  for (const note of notes) {
    const title = note.title.toLowerCase();
    const path = `${note.path} ${(note.aliases ?? []).join(' ')}`.toLowerCase();
    if (!words.every((word) => path.includes(word))) continue;
    const rank = words.every((word) => title.startsWith(word))
      ? 0
      : words.every((word) => title.includes(word))
        ? 1
        : 2;
    scored.push({ note, rank });
  }
  return scored
    .sort((a, b) => a.rank - b.rank || a.note.path.localeCompare(b.note.path))
    .slice(0, limit)
    .map((item) => item.note);
}

/** The link text to insert for a note: its title, or its path when another note shares the title. */
export function linkTextFor(note: NoteRef, notes: NoteRef[]): string {
  const same = notes.filter((other) => other.title === note.title).length > 1;
  return same ? note.path.replace(/\.md$/, '') : note.title;
}

/** Fic folders (`<fandom>/Fics/<Title>` and `Crossovers/<Title>`) in the tree. */
export function ficFolders(tree: LibraryTreeNode[], fandom: string): string[] {
  const out: string[] = [];
  for (const top of tree) {
    if (top.kind !== 'dir') continue;
    if (top.name === fandom)
      for (const child of top.children ?? [])
        if (child.kind === 'dir' && child.name === 'Fics')
          for (const fic of child.children ?? []) if (fic.kind === 'dir') out.push(fic.path);
    if (top.name === 'Crossovers')
      for (const fic of top.children ?? []) if (fic.kind === 'dir') out.push(fic.path);
  }
  return out;
}
