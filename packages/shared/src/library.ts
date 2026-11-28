import { z } from 'zod';

export const LIBRARY_LIMITS = {
  /** Largest note the engine reads or writes. */
  noteBytes: 1024 * 1024,
  /** Request body cap for the note routes; bigger than the global 64 KiB cap, JSON-escaped. */
  requestBytes: 2 * 1024 * 1024,
  maxFiles: 20_000,
  historyKept: 50,
  searchResults: 50,
} as const;

const libraryPath = z.string().min(1).max(1024);
export const libraryRootInput = z.object({ root: z.string().min(1).max(4096).nullable() }).strict();
export const libraryWriteInput = z
  .object({
    path: libraryPath,
    content: z.string().max(LIBRARY_LIMITS.noteBytes),
    /** The version the editor loaded; null creates a new note. */
    baseVersion: z.string().min(1).max(128).nullable(),
  })
  .strict();
export const libraryRenameInput = z.object({ from: libraryPath, to: libraryPath }).strict();
export const libraryRestoreInput = z
  .object({ path: libraryPath, id: z.string().min(1).max(100), baseVersion: z.string().max(128) })
  .strict();
const title = z.string().trim().min(1).max(200);
export const libraryCreateInput = z
  .object({
    kind: z.enum(['fic', 'canon-note', 'chapter']),
    fandom: title,
    title: title.optional(),
    ficTitle: title.optional(),
    type: z.enum(['Characters', 'Places', 'Factions', 'Items', 'Lore', 'Timeline']).optional(),
  })
  .strict();
export const libraryDivergeInput = z
  .object({ canonPath: libraryPath, ficPath: libraryPath })
  .strict();

export type LibraryConfig = { root: string | null; available: boolean };
export type LibraryTreeNode = {
  name: string;
  path: string;
  kind: 'dir' | 'note';
  children?: LibraryTreeNode[];
  /** Other names a note answers to, from its frontmatter. */
  aliases?: string[];
};
export type LibraryNote = {
  path: string;
  content: string;
  version: string;
  frontmatter: Record<string, unknown>;
  backlinks: { path: string; title: string }[];
  outgoing: { target: string; path: string | null }[];
};
export type LibrarySearchHit = { path: string; title: string; snippet: string };
export type LibraryHistoryEntry = { id: string; at: string; bytes: number };
