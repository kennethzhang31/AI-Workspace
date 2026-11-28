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
export const libraryDeleteInput = z.object({ path: libraryPath }).strict();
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
    template: z.enum(['major', 'minor']).optional(),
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
export const WRITING_RUN_ACTIONS = [
  'draft',
  'continue',
  'improve',
  'rewrite',
  'check',
  'extract',
  'summarize',
] as const;
/** Every kind of proposal; `import` makes a new canon note from a wiki page. */
export const WRITING_ACTIONS = [...WRITING_RUN_ACTIONS, 'import'] as const;
export type WritingRunAction = (typeof WRITING_RUN_ACTIONS)[number];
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
  /** Most changes one Extract run may propose. */
  extractOps: 50,
  summaryWords: 250,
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
    action: z.enum(WRITING_RUN_ACTIONS),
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
    /** Check and Extract: the scene at the cursor (default) or the whole chapter. */
    scope: z.enum(['scene', 'chapter']).optional(),
    gist: z.string().max(WRITING_LIMITS.instructionChars).optional(),
    /** Overrides the saved backend for this one run. */
    backend: writingChoice.optional(),
  })
  .strict();
/** Wiki import: fetch a page and draft a new canon note from it. */
export const writingImportInput = z
  .object({
    action: z.literal('import'),
    url: z
      .string()
      .trim()
      .max(2048)
      .refine((value) => /^https?:\/\//i.test(value), 'Only http and https URLs are allowed')
      .refine((value) => {
        try {
          const url = new URL(value);
          return !url.username && !url.password;
        } catch {
          return false;
        }
      }, 'URLs with credentials are not allowed'),
    fandom: title,
    type: z.enum(['Characters', 'Places', 'Factions', 'Items', 'Lore', 'Timeline']),
    backend: writingChoice.optional(),
  })
  .strict();
export const writingStopInput = z.object({ proposalId: z.string().uuid() }).strict();
export const writingDiscardInput = writingStopInput;
const writingAcceptText = z
  .object({
    proposalId: z.string().uuid(),
    text: z.string().max(LIBRARY_LIMITS.noteBytes),
    baseVersion: z.string().min(1).max(128),
  })
  .strict();
/** Extract: the indices of the proposed changes to apply. */
const writingAcceptOps = z
  .object({
    proposalId: z.string().uuid(),
    ops: z.array(z.number().int().min(0).max(WRITING_LIMITS.extractOps)).min(1).max(60),
  })
  .strict();
/** Import: the title and text of the new canon note, as edited in the review. */
const writingAcceptNote = z
  .object({
    proposalId: z.string().uuid(),
    title: z.string().trim().min(1).max(200),
    content: z.string().max(LIBRARY_LIMITS.noteBytes),
  })
  .strict();
export const writingAcceptInput = z.union([writingAcceptText, writingAcceptOps, writingAcceptNote]);

export type WritingSettings = z.infer<typeof writingSettingsSchema>;
export type WritingChoice = z.infer<typeof writingChoice>;
export type WritingRunInput = z.infer<typeof writingRunInput>;
export type WritingImportInput = z.infer<typeof writingImportInput>;
export type WritingBackendStatus = {
  backend: WritingBackend;
  available: boolean;
  detail: string;
  /** Known model IDs; only the Chat provider lists them here (runtime models have their own route). */
  models: string[];
};
export type WritingConfig = { settings: WritingSettings; backends: WritingBackendStatus[] };
export type WritingContextSection = {
  label: string;
  chars: number;
  sources: string[];
  /** Sources whose cached summary no longer matches the chapter. */
  stale?: string[];
};
export type CheckIssue = {
  /** Exact text from the checked passage. */
  quote: string;
  problem: string;
  /** Note paths the problem cites. */
  notes: string[];
  severity: 'error' | 'warning';
  suggestion?: string;
  /** The quote was not found in the passage. */
  unlocated?: boolean;
};
export type ExtractOp =
  | { kind: 'state'; note: string; attribute: string; value: string }
  | { kind: 'section'; note: string; heading: string; text: string }
  | {
      kind: 'new_note';
      title: string;
      type: 'character' | 'place' | 'faction' | 'item' | 'lore';
      summary: string;
    }
  | { kind: 'alias'; note: string; alias: string };
export type ExtractReportOp = ExtractOp & {
  /** The note the change is written to (canon notes are redirected to the fic's own note). */
  target: string;
  /** The target does not exist yet and is created by this change. */
  creates: boolean;
  preview: string;
  /** The target's version when the report was made; null when it did not exist. */
  baseVersion: string | null;
  applied?: boolean;
};
export type WritingReport =
  | { issues: CheckIssue[] }
  | { ops: ExtractReportOp[]; rejected: string[] }
  /** Import: the note to create, and the page it came from. */
  | { note: { path: string; content: string; source: string } };
export type WritingAcceptOpsResult = {
  applied: { index: number; path: string }[];
  failed: { index: number; error: string }[];
};
export type WritingSummaryStatus = 'none' | 'current' | 'stale';
export type WritingSummary = {
  /** The heading of the chapter's first scene, to tell it from another chapter at the same path. */
  title: string;
  /** The chapter version that was summarized. */
  version: string;
  summary: string;
  model: string;
  createdAt: string;
};
export type WritingChapterSummary = {
  path: string;
  status: WritingSummaryStatus;
  summary: string | null;
  createdAt: string | null;
};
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
  /** Check and Extract: the parsed result. */
  report?: WritingReport | null;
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

// --- views and export --------------------------------------------------------------------
export const LIBRARY_VIEW_LIMITS = { graphNodes: 1500 } as const;
export const libraryExportInput = z
  .object({
    /** A chapter, or a Fic.md for the whole fic. */
    path: libraryPath,
    target: z.enum(['ao3', 'ffn']),
    format: z.enum(['html', 'txt']).optional(),
    sceneBreaks: z.enum(['rule', 'stars', 'headings']).optional(),
  })
  .strict();
export type LibraryExportInput = z.infer<typeof libraryExportInput>;
export type LibraryExportResult = {
  target: 'ao3' | 'ffn';
  format: 'html' | 'txt';
  /** The text to post or save: an HTML fragment (AO3), a document (FFN html) or plain text. */
  body: string;
  /** Labelled fields to copy one by one. */
  metadata: { key: string; label: string; value: string }[];
  warnings: string[];
  words: number;
  chapters: number;
};
export type LibraryOutlineScene = {
  heading: string | null;
  card: { gist: string; pov: string; place: string; characters: string[]; threads: string[] };
  words: number;
};
export type LibraryOutline = {
  fic: string;
  chapters: {
    path: string;
    title: string;
    words: number;
    summary: WritingSummaryStatus;
    scenes: LibraryOutlineScene[];
  }[];
  threads: { name: string; path: string | null; status: string | null; chapters: string[] }[];
  words: number;
};
export type LibraryGraphNode = {
  path: string;
  title: string;
  type: string;
  fandom: string | null;
  fic: string | null;
};
export type LibraryGraph = {
  nodes: LibraryGraphNode[];
  edges: { from: string; to: string; kind?: 'override' }[];
  truncated: boolean;
};
