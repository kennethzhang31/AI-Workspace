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

// --- AI drafting ---------------------------------------------------------------------------
export const WRITING_BACKENDS = ['chat', 'claude', 'codex', 'opencode'] as const;
export type WritingBackend = (typeof WRITING_BACKENDS)[number];
/** Which setting an action uses: Draft and Continue share one, Improve and Rewrite another. */
export const WRITING_GROUPS = ['draft', 'improve', 'check', 'extract'] as const;
export type WritingGroup = (typeof WRITING_GROUPS)[number];
export const WRITING_ACTIONS = ['draft', 'continue', 'improve', 'rewrite'] as const;
export type WritingAction = (typeof WRITING_ACTIONS)[number];
export const WRITING_LIMITS = {
  /** Characters of assembled context sent to a model. */
  contextChars: 96_000,
  proposalsKept: 200,
  /** Longest generation, whatever the backend. */
  totalMs: 10 * 60_000,
  instructionChars: 2000,
  /** Stored copy of a tool result. */
  toolResultStored: 2048,
} as const;

const writingChoice = z
  .object({
    backend: z.enum(WRITING_BACKENDS),
    model: z.string().trim().min(1).max(200).nullable(),
  })
  .strict();
export const writingSettingsSchema = z
  .object({
    actions: z
      .object({
        draft: writingChoice,
        improve: writingChoice,
        check: writingChoice,
        extract: writingChoice,
      })
      .strict(),
  })
  .strict();
export const writingRunInput = z
  .object({
    action: z.enum(WRITING_ACTIONS),
    path: libraryPath,
    /** Cursor position in the note, in UTF-16 units. */
    offset: z.number().int().min(0).max(LIBRARY_LIMITS.noteBytes),
    /** The version the editor has saved; the proposal is based on it. */
    baseVersion: z.string().min(1).max(128),
    selection: z
      .object({
        from: z.number().int().min(0).max(LIBRARY_LIMITS.noteBytes),
        to: z.number().int().min(0).max(LIBRARY_LIMITS.noteBytes),
      })
      .strict()
      .optional(),
    instruction: z.string().max(WRITING_LIMITS.instructionChars).optional(),
    mode: z.enum(['beats', 'prose']).optional(),
    gist: z.string().max(WRITING_LIMITS.instructionChars).optional(),
    /** Overrides the saved backend for this one run. */
    backend: writingChoice.optional(),
  })
  .strict();
export const writingStopInput = z.object({ proposalId: z.string().uuid() }).strict();
export const writingDiscardInput = writingStopInput;
export const writingAcceptInput = z
  .object({
    proposalId: z.string().uuid(),
    text: z.string().max(LIBRARY_LIMITS.noteBytes),
    baseVersion: z.string().min(1).max(128),
  })
  .strict();

export type WritingSettings = z.infer<typeof writingSettingsSchema>;
export type WritingChoice = z.infer<typeof writingChoice>;
export type WritingRunInput = z.infer<typeof writingRunInput>;
export type WritingBackendStatus = {
  backend: WritingBackend;
  available: boolean;
  detail: string;
  /** Known model IDs; only the Chat provider lists them here (runtime models have their own route). */
  models: string[];
};
export type WritingConfig = { settings: WritingSettings; backends: WritingBackendStatus[] };
export type WritingContextSection = { label: string; chars: number; sources: string[] };
export type WritingProposalStatus =
  | 'streaming'
  | 'ready'
  | 'failed'
  | 'refused'
  | 'interrupted'
  | 'accepted'
  | 'discarded';
export type WritingToolRecord = {
  name: string;
  args: string;
  result: string;
  status: 'ok' | 'error';
};
export type WritingProposal = {
  id: string;
  action: WritingAction;
  mode: 'beats' | 'prose' | null;
  path: string;
  baseVersion: string;
  /** Where an accepted result lands in the note the proposal is based on. */
  range: { from: number; to: number };
  original: string;
  /** What goes before and after the text when it is inserted (paragraph breaks, spaces). */
  lead: string;
  trail: string;
  output: string;
  backend: WritingBackend;
  model: string | null;
  status: WritingProposalStatus;
  error: string | null;
  context: WritingContextSection[];
  tools: WritingToolRecord[];
  createdAt: string;
};
export type WritingEvent =
  | { event: 'proposal.started'; proposal: WritingProposal }
  | { event: 'proposal.delta'; proposalId: string; text: string }
  /** Text sent so far was a step before a tool call or an earlier message; drop it. */
  | { event: 'proposal.reset'; proposalId: string }
  | { event: 'proposal.tool'; proposalId: string; call: WritingToolRecord }
  | { event: 'proposal.completed'; proposal: WritingProposal }
  | { event: 'proposal.failed'; proposal: WritingProposal };
