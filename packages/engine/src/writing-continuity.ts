import {
  type CheckIssue,
  type ExtractOp,
  type ExtractReportOp,
  WorkspaceError,
  WRITING_LIMITS,
  type WritingAcceptOpsResult,
} from '@ai-workspace/shared';
import { isScalar, isSeq, parseDocument } from 'yaml';
import { z } from 'zod';
import { type CANON_TYPES, type LibraryEngine, noteTemplate } from './library.js';
import { sectionsOf } from './writing-context.js';

/**
 * Canon check and Extract: reading the model's JSON answer, and turning an Extract answer into
 * changes to the fic's own notes. Canon notes are never written; a change aimed at one goes to the
 * fic's override note instead.
 */

// --- reading the model's answer ----------------------------------------------------------------
/**
 * The first JSON object in a reply (that has `key`, when one is given), ignoring prose and code
 * fences around it.
 */
export function extractJson(text: string, key?: string): Record<string, unknown> | null {
  let tries = 0;
  for (
    let start = text.indexOf('{');
    start >= 0 && tries < 20;
    start = text.indexOf('{', start + 1)
  ) {
    tries++;
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === '\\') i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          const value: unknown = JSON.parse(text.slice(start, i + 1));
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            if (!key || key in value) return value as Record<string, unknown>;
            // An object without the key is skipped whole, nested objects included.
            start = i;
          }
        } catch {
          // Not JSON; try the next brace.
        }
        break;
      }
    }
  }
  return null;
}

const issueSchema = z.object({
  quote: z.string(),
  problem: z.string().trim().min(1),
  notes: z.array(z.string()).optional(),
  severity: z.unknown().optional(),
  suggestion: z.string().optional(),
});

/** The issues of a Check answer; null when the answer is not the expected JSON. */
export function parseCheck(
  text: string,
  passage: string,
  resolveNote: (name: string) => string | null,
): CheckIssue[] | null {
  const value = extractJson(text, 'issues');
  if (!value || !Array.isArray(value.issues)) return null;
  const issues: CheckIssue[] = [];
  for (const raw of value.issues.slice(0, 100)) {
    const parsed = issueSchema.safeParse(raw);
    if (!parsed.success) continue;
    const quote = parsed.data.quote.trim().slice(0, 2000);
    const suggestion = parsed.data.suggestion?.trim().slice(0, 1000);
    issues.push({
      quote,
      problem: parsed.data.problem.slice(0, 1000),
      notes: [
        ...new Set(
          (parsed.data.notes ?? [])
            .slice(0, 10)
            .map(resolveNote)
            .filter((path): path is string => path !== null),
        ),
      ],
      severity: parsed.data.severity === 'error' ? 'error' : 'warning',
      ...(suggestion ? { suggestion } : {}),
      ...(quote && passage.includes(quote) ? {} : { unlocated: true }),
    });
  }
  return issues;
}

// --- extract: from the answer to a report --------------------------------------------------------
const line = (max: number) =>
  z
    .string()
    .transform((text) => text.replace(/\s+/g, ' ').trim())
    .pipe(z.string().min(1).max(max));
/** `since [[…]]` is added by the engine; the model's own would end up on the line twice. */
const withoutSince = (text: string) =>
  text.replace(/\s*(?:—|–|-{1,2})?\s*since\s*\[\[[^\]]*\]\]/gi, '');
const stateText = (max: number) =>
  z
    .string()
    .transform((text) => withoutSince(text).replace(/\s+/g, ' ').trim())
    .pipe(z.string().min(1).max(max));
/** Text that goes into a note: no headings of its own and no code fence left open. */
const noteText = (text: string) =>
  !/^#{1,6}\s/m.test(text) && (text.match(/^\s*(?:```|~~~)/gm)?.length ?? 0) % 2 === 0;
const opSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('state'),
    note: line(1024),
    attribute: stateText(200),
    value: stateText(500),
  }),
  z.object({
    kind: z.literal('section'),
    note: line(1024),
    heading: line(100).refine((text) => !text.startsWith('#')),
    text: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      // A heading inside the text would start a section of its own.
      .refine(noteText),
  }),
  z.object({
    kind: z.literal('new_note'),
    title: line(100),
    type: z.enum(['character', 'place', 'faction', 'item', 'lore']),
    summary: z
      .string()
      .transform((text) => text.replace(/\s+/g, ' ').trim())
      .pipe(z.string().max(1000).refine(noteText)),
  }),
  z.object({ kind: z.literal('alias'), note: line(1024), alias: line(200) }),
]);

const FOLDER_OF_TYPE = {
  character: 'Characters',
  place: 'Places',
  faction: 'Factions',
  item: 'Items',
  lore: 'Lore',
} as const;
const bareOf = (path: string) => path.replace(/\.md$/, '');
const baseName = (path: string) => bareOf(path.split('/').pop() ?? path);
const isChapterPath = (path: string) => /(^|\/)Chapters\/[^/]+\.md$/.test(path);
const validTitle = (title: string) =>
  !/[/\\[\]|#^]/.test(title) &&
  !title.startsWith('.') &&
  !/\.md$/i.test(title) &&
  ![...title].some((ch) => ch.charCodeAt(0) < 32);

/** A note of this fic that already stands in for a canon note (its `canon:` points there). */
function existingOverride(library: LibraryEngine, fic: string, canonPath: string): string | null {
  for (const path of library.list(fic)) {
    const link = library.indexed(path)?.frontmatter.canon;
    const name = typeof link === 'string' ? /\[\[([^\]|#]+)/.exec(link)?.[1]?.trim() : undefined;
    if (name && library.resolve(name, path) === canonPath) return path;
  }
  return null;
}

/** The line a State change adds. The chapter link is what the State filter reads. */
export const stateLine = (op: { attribute: string; value: string }, chapter: string) =>
  `- ${op.attribute}: ${op.value} — since [[${bareOf(chapter)}]]`;

function previewOf(op: ExtractOp, chapter: string, target: string, creates: boolean): string {
  switch (op.kind) {
    case 'state':
      return `${baseName(target)} › State: ${stateLine(op, chapter)}`;
    case 'section':
      return `${baseName(target)} › ${op.heading}: ${op.text}`;
    case 'new_note':
      return `New ${op.type} note ${op.title}${op.summary ? `: ${op.summary}` : ''}`;
    case 'alias':
      return `${baseName(target)} › alias: ${op.alias}${creates ? ' (a fic note is created)' : ''}`;
  }
}

interface ExtractContext {
  library: LibraryEngine;
  fic: string;
  chapter: string;
  /** The notes the model may touch. */
  inScope: (path: string) => boolean;
}

/** The report of an Extract answer; null when the answer is not the expected JSON. */
export function parseExtract(
  text: string,
  ctx: ExtractContext,
): { ops: ExtractReportOp[]; rejected: string[] } | null {
  const value = extractJson(text, 'ops');
  const list = z.array(z.unknown()).max(WRITING_LIMITS.extractOps).safeParse(value?.ops);
  if (!list.success) return null;
  const { library, fic, chapter } = ctx;
  const ops: ExtractReportOp[] = [];
  const rejected: string[] = [];
  const newTargets = new Set<string>();
  for (const [index, raw] of list.data.entries()) {
    const label = `Change ${index + 1}`;
    const parsed = opSchema.safeParse(raw);
    if (!parsed.success) {
      rejected.push(`${label}: not a valid change`);
      continue;
    }
    const op = parsed.data as ExtractOp;
    let target: string;
    let creates: boolean;
    if (op.kind === 'new_note') {
      if (!validTitle(op.title)) {
        rejected.push(`${label}: invalid note name`);
        continue;
      }
      target = `${fic}/${FOLDER_OF_TYPE[op.type]}/${op.title}.md`;
      const known = library.resolve(op.title, chapter);
      if (
        library.indexed(target) ||
        newTargets.has(target.toLowerCase()) ||
        (known && ctx.inScope(known))
      ) {
        rejected.push(
          `${label}: ${op.title} already exists; change that note with a state or section change`,
        );
        continue;
      }
      newTargets.add(target.toLowerCase());
      creates = true;
    } else {
      const resolved = library.resolve(op.note, chapter);
      if (!resolved) {
        rejected.push(`${label}: no note named ${op.note}`);
        continue;
      }
      if (!ctx.inScope(resolved) || isChapterPath(resolved) || resolved === `${fic}/Fic.md`) {
        rejected.push(`${label}: ${resolved} is outside the notes this fic can change`);
        continue;
      }
      // Canon is shared by every fic of the fandom: the change goes to this fic's own note.
      target = resolved.startsWith(`${fic}/`)
        ? resolved
        : (existingOverride(library, fic, resolved) ?? library.overrideFor(resolved, fic));
      creates = !library.indexed(target);
    }
    if (/(^|\/)Canon\//.test(target) || !target.startsWith(`${fic}/`)) {
      rejected.push(`${label}: would write outside the fic`);
      continue;
    }
    let baseVersion: string | null = null;
    if (!creates) {
      try {
        baseVersion = library.read(target).version;
      } catch {
        rejected.push(`${label}: ${target} cannot be read`);
        continue;
      }
    }
    ops.push({
      ...op,
      target,
      creates,
      preview: previewOf(op, chapter, target, creates),
      baseVersion,
    });
  }
  return { ops, rejected };
}

// --- extract: applying a change ------------------------------------------------------------------
const sameHeading = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Adds text at the end of a `## heading` section, or adds the section at the end of the note.
 * A fic note's section replaces the canon one as a whole, so a new section starts with the canon
 * section's text (`inherited`).
 */
export function appendToSection(
  content: string,
  heading: string,
  addition: string,
  options: { inherited?: string; blank?: boolean } = {},
): string {
  const lines = content.split('\n');
  const front = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(content)?.[0].split('\n').length;
  let start = -1;
  let end = lines.length;
  let fence: string | null = null;
  for (let i = Math.max(0, (front ?? 1) - 1); i < lines.length; i++) {
    const text = (lines[i] as string).replace(/\r$/, '');
    const marker = /^\s*(```|~~~)/.exec(text)?.[1];
    if (marker) fence = fence === null ? marker : fence === marker ? null : fence;
    if (fence !== null || !/^## /.test(text)) continue;
    if (start >= 0) {
      end = i;
      break;
    }
    if (sameHeading(text.slice(3), heading)) start = i;
  }
  const added = addition.split('\n');
  if (start < 0) {
    const head = content.trimEnd();
    const inherited = options.inherited?.trim();
    const body = inherited ? `${inherited}\n${options.blank ? '\n' : ''}${addition}` : addition;
    return `${head}${head ? '\n\n' : ''}## ${heading}\n${body}\n`;
  }
  // `- Label: value` fills an empty `- Label:` line of the section instead of repeating it.
  const field = added.length === 1 ? /^\s*[-*]\s+([^:\n]+):\s*(\S.*)$/.exec(addition) : null;
  if (field) {
    const label = (field[1] as string).trim().toLowerCase();
    for (let i = start + 1; i < end; i++) {
      const empty = /^\s*[-*]\s+([^:\n]+):\s*$/.exec((lines[i] as string).replace(/\r$/, ''));
      if (
        empty &&
        (empty[1] as string).trim().toLowerCase() === label &&
        !/^\s+\S/.test(lines[i + 1] ?? '')
      ) {
        lines[i] = `${(lines[i] as string).trimEnd()} ${field[2]}`;
        return lines.join('\n');
      }
    }
  }
  let last = end - 1;
  while (last > start && (lines[last] as string).trim() === '') last--;
  const insert = options.blank && last > start ? ['', ...added] : added;
  lines.splice(last + 1, 0, ...insert);
  return lines.join('\n');
}

/** Adds an alias to a note's frontmatter; a fic note starts from its canon note's aliases. */
export function addAlias(content: string, alias: string, inherited: string[] = []): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) return `---\naliases: ${JSON.stringify([...inherited, alias])}\n---\n${content}`;
  const doc = parseDocument(match[1] ?? '');
  const current = doc.get('aliases', true);
  const own: string[] = isSeq(current)
    ? current.items.map((item) => String(isScalar(item) ? item.value : item))
    : typeof doc.get('aliases') === 'string'
      ? [String(doc.get('aliases'))]
      : [];
  const base = own.length > 0 ? own : inherited;
  if (base.some((item) => item.toLowerCase() === alias.toLowerCase())) return content;
  doc.set('aliases', [...base, alias]);
  return `---\n${doc.toString().trimEnd()}\n---\n${content.slice(match[0].length)}`;
}

/** What a fic note inherits from its canon note, for the parts a fic note replaces. */
function canonOf(library: LibraryEngine, target: string) {
  const note = library.indexed(target);
  const link = typeof note?.frontmatter.canon === 'string' ? note.frontmatter.canon : '';
  const name = /\[\[([^\]|#]+)/.exec(link)?.[1]?.trim();
  const path = name ? library.resolve(name, target) : null;
  return path && path !== target ? library.indexed(path) : null;
}

function change(library: LibraryEngine, op: ExtractReportOp, content: string, chapter: string) {
  if (op.kind === 'new_note') return content;
  const canon = canonOf(library, op.target);
  if (op.kind === 'alias') {
    const aliases = canon?.frontmatter.aliases;
    return addAlias(
      content,
      op.alias,
      Array.isArray(aliases)
        ? aliases.filter((item): item is string => typeof item === 'string')
        : [],
    );
  }
  const heading = op.kind === 'state' ? 'State' : op.heading;
  const inherited = canon
    ? sectionsOf(canon.body).find(
        (item) => item.heading !== '' && sameHeading(item.heading, heading),
      )
    : undefined;
  return appendToSection(
    content,
    inherited?.heading ?? heading,
    op.kind === 'state' ? stateLine(op, chapter) : op.text,
    { ...(inherited ? { inherited: inherited.text } : {}), blank: op.kind === 'section' },
  );
}

/**
 * Applies the chosen changes one at a time. Each one reads its note, checks that the note is
 * still as it was when the change was proposed, and writes with that version, so a note edited
 * meanwhile fails on its own while the others go through.
 */
export function applyExtractOps(
  library: LibraryEngine,
  ctx: { fic: string; chapter: string },
  ops: ExtractReportOp[],
  chosen: number[],
): WritingAcceptOpsResult {
  const applied: WritingAcceptOpsResult['applied'] = [];
  const failed: WritingAcceptOpsResult['failed'] = [];
  for (const index of [...new Set(chosen)].sort((a, b) => a - b)) {
    const op = ops[index];
    const fail = (error: string) => failed.push({ index, error });
    if (!op) {
      fail('No such change');
      continue;
    }
    if (op.applied) {
      fail('Already applied');
      continue;
    }
    // Nothing under Canon/ is ever written, whatever the report says.
    if (/(^|\/)Canon\//.test(op.target) || !op.target.startsWith(`${ctx.fic}/`)) {
      fail('Not allowed to write there');
      continue;
    }
    try {
      if (op.kind === 'new_note') {
        const folder = FOLDER_OF_TYPE[op.type] as keyof typeof CANON_TYPES;
        library.write({
          path: op.target,
          content: noteTemplate(folder, { summary: op.summary }),
          baseVersion: null,
        });
      } else {
        const expected = op.baseVersion;
        let current: { content: string; version: string } | null = null;
        if (library.indexed(op.target)) current = library.read(op.target);
        if (current === null) {
          const canonPath =
            expected === null && op.creates ? library.resolve(op.note, ctx.chapter) : null;
          if (!canonPath || !/(^|\/)Canon\//.test(canonPath))
            throw new WorkspaceError(409, 'The note was removed', 'conflict');
          library.diverge({ canonPath, ficPath: ctx.fic });
          current = library.read(op.target);
        } else if (current.version !== expected)
          throw new WorkspaceError(409, 'The note changed since this was proposed', 'conflict');
        const next = change(library, op, current.content, ctx.chapter);
        const { version } = library.write({
          path: op.target,
          content: next,
          baseVersion: current.version,
        });
        // Later changes to the same note start from what this one wrote.
        for (const other of ops)
          if (other.target === op.target && !other.applied) {
            other.baseVersion = version;
            other.creates = false;
          }
      }
      op.applied = true;
      applied.push({ index, path: op.target });
    } catch (error) {
      fail(
        error instanceof WorkspaceError
          ? error.code === 'conflict' || error.code === 'exists'
            ? `${error.message}. Run Update bible again.`
            : error.message
          : 'Could not write that note',
      );
    }
  }
  return { applied, failed };
}
