import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  type FSWatcher,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import type { Store } from '@ai-workspace/db';
import {
  LIBRARY_LIMITS,
  type LibraryConfig,
  type LibraryHistoryEntry,
  type LibraryNote,
  type LibrarySearchHit,
  type LibraryTreeNode,
  libraryCreateInput,
  libraryDeleteInput,
  libraryDivergeInput,
  libraryRenameInput,
  libraryRestoreInput,
  libraryRootInput,
  libraryWriteInput,
  WorkspaceError,
} from '@ai-workspace/shared';
import { parse as parseYaml } from 'yaml';

export interface LibraryOptions {
  store: Store;
  /** Watch the folder for outside edits; tests turn this off. */
  watch?: boolean;
}

interface Entry {
  path: string;
  /** Path without `.md`. */
  bare: string;
  title: string;
  aliases: string[];
  frontmatter: Record<string, unknown>;
  links: string[];
  body: string;
  mtimeMs: number;
  size: number;
}

/** Folder, frontmatter type, and the template's section headings for canon notes. */
export const CANON_TYPES = {
  Characters: 'character',
  Places: 'place',
  Factions: 'faction',
  Items: 'item',
  Lore: 'lore',
  Timeline: 'event',
} as const;
/** The Major character template: frontmatter keys, then sections; guidance is in HTML comments. */
const MAJOR_SECTIONS: [string, string][] = [
  ['Summary', '<!-- Who they are in this story, in 1–2 lines. -->\n'],
  [
    'Appearance',
    '- Build & features:\n- Clothing style:\n- Distinguishing marks:\n- Mannerisms & body language:\n',
  ],
  [
    'Personality',
    '- Traits:\n- Strengths:\n- Flaws:\n- Contradictions:\n- Emotional expression (stoic ↔ expressive):\n',
  ],
  [
    'Voice',
    '- Formality & diction:\n- Speech patterns:\n- Jargon / idioms:\n- Dialect / accent:\n- Never says:\n- Sample lines:\n',
  ],
  ['Motivation', '- Want:\n- Need:\n- Fear:\n- Short-term goals:\n- Long-term goals:\n'],
  ['Wound & Lie', '- Ghost (the past event):\n- Lie (the false belief it created):\n'],
  ['Conflicts', '- Internal / moral dilemma:\n- External (society, rivals, team):\n'],
  ['Arc', '<!-- Start state → turning points → end state. -->\n'],
  [
    'Relationships',
    '<!-- One line each, e.g. - [[Name]]: what they are to each other, current status -->\n',
  ],
  ['Backstory', ''],
  ['Worldview', ''],
  ['Abilities', '<!-- Skills, training, powers — and their limits or costs. Hidden talents. -->\n'],
  ['Interests', ''],
  ['Secrets', ''],
  ['State', ''],
  ['Notes', ''],
];
/** The Major template's section headings, in order. */
export const MAJOR_HEADINGS = MAJOR_SECTIONS.map(([heading]) => heading);
const MINOR_SECTIONS: [string, string][] = [
  ['Summary', '<!-- Who they are in this story, in 1–2 lines. -->\n'],
  ['Appearance', ''],
  ['Voice', ''],
  ['Relationships', '<!-- One line each, e.g. - [[Name]]: what they are to each other -->\n'],
  ['State', ''],
];
const CHARACTER_FRONTMATTER = {
  major:
    'type: character\naliases: []\nrole: supporting  # protagonist | antagonist | deuteragonist | supporting | minor\nage: ""\npronouns: ""\noccupation: ""\naffiliation: ""\norigin: ""\n',
  minor: 'type: character\naliases: []\nrole: minor\n',
};
/** The text of a new note of one canon folder's kind; `summary` goes under its first section. */
export function noteTemplate(
  folder: keyof typeof CANON_TYPES,
  extra: { canon?: string; summary?: string; template?: 'major' | 'minor' } = {},
): string {
  const summary = extra.summary?.trim();
  if (folder === 'Characters') {
    const template = extra.template ?? 'major';
    const sections = (template === 'minor' ? MINOR_SECTIONS : MAJOR_SECTIONS)
      .map(
        ([heading, text]) =>
          `## ${heading}\n${heading === 'Summary' && summary ? `${summary}\n` : text}`,
      )
      .join('\n');
    return `---\n${CHARACTER_FRONTMATTER[template]}---\n${sections}`;
  }
  const lead = summary ? `${summary}\n` : '';
  const order = folder === 'Timeline' ? 'order:\n' : '';
  return `---\ntype: ${CANON_TYPES[folder]}\n${order}aliases: []\n---\n## Description\n${lead}\n`;
}
const LINK = /\[\[([^[\]|#\n]+?)(#[^[\]|\n]*)?(\|[^[\]\n]*)?\]\]/g;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const versionOf = (content: string) =>
  createHash('sha256').update(content).digest('hex').slice(0, 32);
const bareOf = (path: string) => path.replace(/\.md$/, '');
const bad = (message: string) => new WorkspaceError(400, message, 'invalid_path');

/** A single path segment from user text: no separators, no leading dot, no control characters. */
function name(value: string, label: string): string {
  const clean = value.trim();
  if (
    !clean ||
    /[/\\]/.test(clean) ||
    clean.startsWith('.') ||
    [...clean].some((ch) => ch.charCodeAt(0) < 32)
  )
    throw bad(`Invalid ${label}`);
  return clean;
}

export const segmentName = name;

const FENCE = /^\s*(```|~~~)/;
/**
 * The `[start, end)` ranges of closed `<!-- -->` comments (which may span lines). A `<!--` in a
 * fenced code block or inline code opens nothing, and an unclosed one is plain text.
 */
export function commentRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  let fence: string | null = null;
  let skipTo = 0;
  let pos = 0;
  for (const line of text.split('\n')) {
    const start = pos;
    const end = start + line.length;
    pos = end + 1;
    if (skipTo > end) continue;
    if (start >= skipTo) {
      const marker = FENCE.exec(line)?.[1];
      if (marker) fence = fence === null ? marker : fence === marker ? null : fence;
      if (marker || fence !== null) continue;
    }
    const from = Math.max(start, skipTo);
    const code = [...line.matchAll(/``[^`]*``|`[^`]*`/g)].map(
      (m) => [start + m.index, start + m.index + m[0].length] as const,
    );
    let i = from;
    while (i < end) {
      const at = text.indexOf('<!--', i);
      if (at < 0 || at >= end) break;
      if (code.some(([a, b]) => at >= a && at < b)) {
        i = at + 1;
        continue;
      }
      const close = text.indexOf('-->', at + 4);
      if (close < 0) return ranges;
      ranges.push([at, close + 3]);
      skipTo = close + 3;
      i = skipTo;
    }
  }
  return ranges;
}
/** The text with its closed comments removed. */
export function stripComments(text: string): string {
  let out = '';
  let last = 0;
  for (const [a, b] of commentRanges(text)) {
    out += text.slice(last, a);
    last = b;
  }
  return out + text.slice(last);
}
/** The text with its closed comments blanked to spaces: offsets and line breaks are kept. */
export function maskComments(text: string): string {
  let out = '';
  let last = 0;
  for (const [a, b] of commentRanges(text)) {
    out += text.slice(last, a) + text.slice(a, b).replace(/[^\n]/g, ' ');
    last = b;
  }
  return out + text.slice(last);
}

/** Applies `fn` to every `[[link]]` outside fenced code blocks, inline code and comments. */
function mapLinks(
  content: string,
  fn: (target: string, heading: string, label: string) => string | null,
): string {
  // Odd pieces are inline code spans, which are left alone.
  const convert = (text: string) =>
    text
      .split(/(``[^`]*``|`[^`]*`)/)
      .map((piece, index) =>
        index % 2
          ? piece
          : piece.replace(LINK, (whole, target: string, heading = '', label = '') => {
              const next = fn(target.trim(), heading, label);
              return next === null ? whole : `[[${next}${heading}${label}]]`;
            }),
      )
      .join('');
  const ranges = commentRanges(content);
  const masked = maskComments(content).split('\n');
  let fence: string | null = null;
  let pos = 0;
  let first = 0; // ranges before this index end before the current line
  return content
    .split('\n')
    .map((line, n) => {
      const start = pos;
      pos += line.length + 1;
      const marker = FENCE.exec(masked[n] ?? '')?.[1];
      if (marker) {
        fence = fence === null ? marker : fence === marker ? null : fence;
        return line;
      }
      if (fence !== null) return line;
      let out = '';
      let at = 0;
      while (first < ranges.length && (ranges[first] as [number, number])[1] <= start) first++;
      for (let r = first; r < ranges.length; r++) {
        const [a, b] = ranges[r] as [number, number];
        if (a >= start + line.length) break;
        const from = Math.max(a - start, 0);
        const to = Math.min(b - start, line.length);
        out += convert(line.slice(at, from)) + line.slice(from, to);
        at = to;
      }
      return out + convert(line.slice(at));
    })
    .join('\n');
}

function splitFrontmatter(content: string): { data: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) return { data: {}, body: content };
  try {
    const data: unknown = parseYaml(match[1] ?? '');
    const object = data && typeof data === 'object' && !Array.isArray(data);
    return {
      data: object ? (data as Record<string, unknown>) : {},
      body: content.slice(match[0].length),
    };
  } catch {
    return { data: {}, body: content.slice(match[0].length) };
  }
}

function scan(path: string, content: string, mtimeMs: number, size: number): Entry {
  const { data, body } = splitFrontmatter(content);
  const raw = data.aliases;
  const aliases = (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [])
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim());
  const links: string[] = [];
  mapLinks(content, (target) => {
    if (target) links.push(target);
    return null;
  });
  return {
    path,
    bare: bareOf(path),
    title: basename(bareOf(path)),
    aliases,
    frontmatter: data,
    links,
    body,
    mtimeMs,
    size,
  };
}

/** The fandom and the fic folder a note belongs to, from its library path. */
function context(path: string) {
  const parts = path.split('/');
  const fic =
    parts[1] === 'Fics' && parts.length > 3
      ? parts.slice(0, 3).join('/')
      : parts[0] === 'Crossovers' && parts.length > 2
        ? parts.slice(0, 2).join('/')
        : null;
  return { fandom: parts.length > 1 ? parts[0] : null, fic };
}

export function createLibraryEngine(options: LibraryOptions) {
  const { store } = options;
  let rootReal: string | null = null;
  let entries = new Map<string, Entry>();
  let dirs = new Set<string>();
  let byBare = new Map<string, Entry>();
  let byName = new Map<string, Entry[]>();
  let byAlias = new Map<string, Entry[]>();
  let watcher: FSWatcher | null = null;
  let timer: NodeJS.Timeout | null = null;
  /** The watcher died; the index may be stale until it is set up again. */
  let watchLost = false;
  let retryAt = 0;

  const root = (): string => {
    if (watchLost && Date.now() >= retryAt) {
      watchLost = false;
      retryAt = Date.now() + 5000;
      rebuild();
      startWatching();
    }
    const saved = store.libraryRoot();
    if (saved === null)
      throw new WorkspaceError(503, 'Choose a Library folder first', 'library_unconfigured');
    if (rootReal === null)
      throw new WorkspaceError(503, 'The Library folder is not available', 'library_unavailable');
    return rootReal;
  };

  const push = <K>(map: Map<K, Entry[]>, key: K, entry: Entry) => {
    const list = map.get(key);
    if (list) list.push(entry);
    else map.set(key, [entry]);
  };
  const reindexMaps = () => {
    byBare = new Map();
    byName = new Map();
    byAlias = new Map();
    for (const entry of entries.values()) {
      byBare.set(entry.bare, entry);
      push(byName, entry.title.toLowerCase(), entry);
      for (const alias of entry.aliases) push(byAlias, alias.toLowerCase(), entry);
    }
  };

  function rebuild() {
    const base = rootReal;
    if (base === null) {
      entries = new Map();
      dirs = new Set();
      reindexMaps();
      return;
    }
    const next = new Map<string, Entry>();
    const nextDirs = new Set<string>();
    const walk = (rel: string) => {
      let items: import('node:fs').Dirent[];
      try {
        items = readdirSync(join(base, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        if (item.name.startsWith('.') || next.size >= LIBRARY_LIMITS.maxFiles) continue;
        const path = rel ? `${rel}/${item.name}` : item.name;
        if (item.isDirectory()) {
          nextDirs.add(path);
          walk(path);
        } else if (item.isFile() && item.name.endsWith('.md')) {
          try {
            const stat = statSync(join(base, path));
            const old = entries.get(path);
            if (old && old.mtimeMs === stat.mtimeMs && old.size === stat.size) next.set(path, old);
            else if (stat.size <= LIBRARY_LIMITS.noteBytes)
              next.set(
                path,
                scan(path, readFileSync(join(base, path), 'utf8'), stat.mtimeMs, stat.size),
              );
          } catch {
            // Unreadable files are left out of the index.
          }
        }
      }
    };
    walk('');
    entries = next;
    dirs = nextDirs;
    reindexMaps();
  }

  function stopWatching() {
    watcher?.close();
    watcher = null;
    if (timer) clearTimeout(timer);
    timer = null;
  }
  function startWatching() {
    stopWatching();
    watchLost = false;
    if (options.watch === false || rootReal === null) return;
    try {
      watcher = watch(rootReal, { recursive: true, persistent: false }, (_event, name) => {
        if (name?.split(/[\\/]/).some((part) => part.startsWith('.'))) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(rebuild, 150);
        timer.unref();
      });
      watcher.on('error', (error) => {
        console.error('Library watcher stopped:', error.message);
        stopWatching();
        watchLost = true;
      });
    } catch (error) {
      console.error('Library watcher could not start:', (error as Error).message);
      watcher = null;
      watchLost = true;
    }
  }
  function load() {
    const saved = store.libraryRoot();
    rootReal = null;
    if (saved !== null) {
      try {
        const real = realpathSync(saved);
        if (statSync(real).isDirectory()) rootReal = real;
      } catch {
        rootReal = null;
      }
    }
    rebuild();
    startWatching();
  }
  load();

  /** Refuses any path that would leave the Library, following symlinks in existing parents. */
  function confine(abs: string, base: string) {
    let probe = abs;
    for (;;) {
      try {
        const real = realpathSync(probe);
        if (real !== base && !real.startsWith(base + sep))
          throw new WorkspaceError(403, 'Path is outside the Library', 'invalid_path');
        return;
      } catch (error) {
        if (error instanceof WorkspaceError) throw error;
        if ((error as { code?: string }).code !== 'ENOENT') throw bad('Invalid path');
        const parent = dirname(probe);
        if (parent === probe) throw bad('Invalid path');
        probe = parent;
      }
    }
  }
  function segments(path: string, note: boolean): string[] {
    if (
      typeof path !== 'string' ||
      !path ||
      path.length > 1024 ||
      isAbsolute(path) ||
      path.includes('\\') ||
      path.includes('\0')
    )
      throw bad('Invalid path');
    const parts = path.split('/');
    if (parts.some((part) => !part || part.startsWith('.') || part.length > 255))
      throw bad('Invalid path');
    if (note && !path.endsWith('.md')) throw bad('Only Markdown notes are allowed');
    return parts;
  }
  /** Absolute path of a note or folder inside the Library. */
  function locate(path: string, note = true): string {
    const base = root();
    segments(path, note);
    const abs = join(base, ...path.split('/'));
    confine(abs, base);
    return abs;
  }
  const lstatOrNull = (abs: string) => {
    try {
      return lstatSync(abs);
    } catch {
      return null;
    }
  };
  function readNoteFile(path: string): string {
    const abs = locate(path);
    const stat = lstatOrNull(abs);
    if (!stat) throw new WorkspaceError(404, 'Note not found');
    if (!stat.isFile() || stat.isSymbolicLink()) throw bad('Not a regular note');
    if (stat.size > LIBRARY_LIMITS.noteBytes) throw new WorkspaceError(413, 'Note is too large');
    const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile()) throw bad('Not a regular note');
      return readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  }
  function atomicWrite(abs: string, content: string) {
    mkdirSync(dirname(abs), { recursive: true });
    const temp = join(dirname(abs), `.${randomBytes(6).toString('hex')}.tmp`);
    const existing = lstatOrNull(abs);
    try {
      // Keep the file's own permissions; new notes get the usual 0644 minus the umask.
      writeFileSync(temp, content, { flag: 'wx', mode: existing ? existing.mode & 0o777 : 0o644 });
      renameSync(temp, abs);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // Nothing to clean up.
      }
      throw error;
    }
  }
  function track(path: string, content: string) {
    const stat = statSync(locate(path));
    entries.set(path, scan(path, content, stat.mtimeMs, stat.size));
    for (let at = dirname(path); at !== '.'; at = dirname(at)) dirs.add(at);
    reindexMaps();
  }

  // --- link resolution -----------------------------------------------------------------------
  /** A crossover fic belongs to the fandoms its Fic.md lists; other notes to their top folder. */
  function fandomsOf(path: string): Set<string> {
    const { fandom, fic } = context(path);
    if (fic && fandom === 'Crossovers') {
      const listed = entries.get(`${fic}/Fic.md`)?.frontmatter.fandoms;
      if (Array.isArray(listed))
        return new Set(listed.filter((item): item is string => typeof item === 'string'));
      return new Set();
    }
    return fandom ? new Set([fandom]) : new Set();
  }
  function resolve(link: string, from: string): string | null {
    const target = bareOf(link.split('#')[0]?.split('|')[0]?.trim() ?? '')
      .replace(/^\/+/, '')
      .trim();
    if (!target) return null;
    const exact = byBare.get(target);
    if (exact) return exact.path;
    const key = target.toLowerCase();
    const last = key.split('/').pop() ?? key;
    let found: Entry[];
    if (target.includes('/'))
      found = (byName.get(last) ?? []).filter(
        (entry) => entry.bare.toLowerCase() === key || entry.bare.toLowerCase().endsWith(`/${key}`),
      );
    else found = byName.get(key) ?? [];
    if (found.length === 0 && !target.includes('/')) found = byAlias.get(key) ?? [];
    if (found.length === 0) return null;
    const here = context(from);
    const hereFandoms = fandomsOf(from);
    const score = (entry: Entry) => {
      const there = context(entry.path);
      const shared = [...fandomsOf(entry.path)].some((fandom) => hereFandoms.has(fandom));
      return (here.fic && there.fic === here.fic ? 2 : 0) + (shared ? 1 : 0);
    };
    return (
      [...found].sort(
        (a, b) =>
          score(b) - score(a) || a.path.length - b.path.length || collator.compare(a.path, b.path),
      )[0]?.path ?? null
    );
  }
  const outgoingOf = (entry: Entry) =>
    [...new Set(entry.links)].map((target) => ({ target, path: resolve(target, entry.path) }));
  const backlinksOf = (path: string) =>
    [...entries.values()]
      .filter(
        (entry) => entry.path !== path && entry.links.some((l) => resolve(l, entry.path) === path),
      )
      .sort((a, b) => collator.compare(a.path, b.path))
      .map((entry) => ({ path: entry.path, title: entry.title }));

  // --- history -------------------------------------------------------------------------------
  const SNAPSHOT_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-\d{4}$/;
  /**
   * The history folder of a note, checked folder by folder so that no symlink is followed.
   * Returns null when it does not exist and `create` is false.
   */
  function studioDir(parts: string[], create: boolean): string | null {
    let dir = root();
    for (const part of ['.studio', ...parts]) {
      dir = join(dir, part);
      const stat = lstatOrNull(dir);
      if (!stat) {
        if (!create) return null;
        mkdirSync(dir, { mode: 0o700 });
      } else if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new WorkspaceError(403, 'The .studio folder is not safe to use', 'invalid_path');
    }
    return dir;
  }
  function historyDir(path: string, create: boolean): string | null {
    locate(path);
    return studioDir(['history', ...path.split('/')], create);
  }
  const regularFile = (abs: string) => lstatOrNull(abs)?.isFile() === true;
  function snapshotIds(dir: string): string[] {
    return readdirSync(dir)
      .filter((file) => file.endsWith('.md') && SNAPSHOT_ID.test(bareOf(file)))
      .filter((file) => regularFile(join(dir, file)))
      .map(bareOf)
      .sort();
  }
  function snapshot(path: string, previous: string) {
    const dir = historyDir(path, true) as string;
    const stamp = new Date().toISOString().replace(/:/g, '-');
    let n = 0;
    let id = `${stamp}-0000`;
    while (lstatOrNull(join(dir, `${id}.md`)) && n < 9999)
      id = `${stamp}-${String(++n).padStart(4, '0')}`;
    writeFileSync(join(dir, `${id}.md`), previous, { flag: 'wx', mode: 0o600 });
    const old = snapshotIds(dir);
    for (const name of old.slice(0, Math.max(0, old.length - LIBRARY_LIMITS.historyKept)))
      unlinkSync(join(dir, `${name}.md`));
  }

  function write(input: unknown): { version: string } {
    const { path, content, baseVersion } = libraryWriteInput.parse(input);
    if (Buffer.byteLength(content) > LIBRARY_LIMITS.noteBytes)
      throw new WorkspaceError(413, 'Note is too large');
    const abs = locate(path);
    const stat = lstatOrNull(abs);
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw bad('Not a regular note');
    if (baseVersion === null) {
      if (stat) throw new WorkspaceError(409, 'A note with that name already exists', 'exists');
    } else {
      if (!stat) throw new WorkspaceError(404, 'Note not found');
      const current = readNoteFile(path);
      if (versionOf(current) !== baseVersion)
        throw new WorkspaceError(409, 'The note changed on disk', 'conflict');
      if (current === content) return { version: baseVersion };
      snapshot(path, current);
    }
    atomicWrite(abs, content);
    track(path, content);
    return { version: versionOf(content) };
  }

  // --- templates -----------------------------------------------------------------------------
  const ficFolder = (fandom: string, ficTitle: string) =>
    fandom === 'Crossovers' ? `Crossovers/${ficTitle}` : `${fandom}/Fics/${ficTitle}`;
  const quote = (value: string) => JSON.stringify(value);

  function create(input: unknown): { path: string; created: string[] } {
    const data = libraryCreateInput.parse(input);
    const fandom = name(data.fandom, 'fandom');
    const make = (path: string, content: string) => {
      write({ path, content, baseVersion: null });
      return path;
    };
    if (data.kind === 'fic') {
      const title = name(data.title ?? '', 'title');
      const folder = ficFolder(fandom, title);
      const fandoms = fandom === 'Crossovers' ? '[]' : `[${quote(fandom)}]`;
      const created = [
        make(
          `${folder}/Fic.md`,
          `---\nfandoms: ${fandoms}\nrating: T\nwarnings: []\ntags: []\nsummary: ""\nstatus: wip\npov: ""\ntense: past\ncanon_point: ""\n---\n## Style\n\n`,
        ),
      ];
      created.push(make(`${folder}/Chapters/01 Chapter 1.md`, '## Scene 1\n\n'));
      return { path: created[0] as string, created };
    }
    if (data.kind === 'canon-note') {
      const title = name(data.title ?? '', 'title');
      const folder = data.type ?? 'Characters';
      if (data.template && folder !== 'Characters')
        throw new WorkspaceError(400, 'A template applies only to characters', 'invalid_path');
      const path = make(
        `${fandom}/Canon/${folder}/${title}.md`,
        noteTemplate(folder, { template: data.template }),
      );
      return { path, created: [path] };
    }
    const fic = ficFolder(fandom, name(data.ficTitle ?? '', 'fic title'));
    if (!existsSync(locate(`${fic}/Fic.md`))) throw new WorkspaceError(404, 'Fic not found');
    let highest = 0;
    for (const entry of entries.values())
      if (entry.path.startsWith(`${fic}/Chapters/`)) {
        const n = /^(\d+)\b/.exec(basename(entry.path))?.[1];
        if (n) highest = Math.max(highest, Number(n));
      }
    const number = highest + 1;
    const label = data.title ? name(data.title, 'title') : `Chapter ${number}`;
    const path = make(
      `${fic}/Chapters/${String(number).padStart(2, '0')} ${label}.md`,
      '## Scene 1\n\n',
    );
    return { path, created: [path] };
  }

  /** Where a fic's own version of a canon note lives, and the canon note's type. */
  function overrideFor(canonPath: string, ficPath: string): { type: string; path: string } {
    const canon = entries.get(canonPath);
    const type = typeof canon?.frontmatter.type === 'string' ? canon.frontmatter.type : 'character';
    const folder =
      Object.entries(CANON_TYPES).find(([, value]) => value === type)?.[0] ?? 'Characters';
    return { type, path: `${ficPath}/${folder}/${basename(canonPath)}` };
  }

  function diverge(input: unknown): { path: string } {
    const { canonPath, ficPath } = libraryDivergeInput.parse(input);
    readNoteFile(canonPath);
    segments(ficPath, false);
    if (ficPath.endsWith('.md') || context(`${ficPath}/x`).fic !== ficPath)
      throw bad('Not a fic folder');
    if (!regularFile(locate(`${ficPath}/Fic.md`))) throw new WorkspaceError(404, 'Fic not found');
    const { type, path } = overrideFor(canonPath, ficPath);
    const content = `---\ntype: ${type}\ncanon: ${quote(`[[${bareOf(canonPath)}]]`)}\n---\n<!-- A section with the same heading as the canon note replaces it; other sections are inherited from canon. -->\n`;
    write({ path, content, baseVersion: null });
    return { path };
  }

  // --- rename --------------------------------------------------------------------------------
  function rename(input: unknown): { path: string; updated: string[] } {
    const { from, to } = libraryRenameInput.parse(input);
    const source = locate(from);
    const target = locate(to);
    if (from === to) throw bad('Choose a different name');
    const stat = lstatOrNull(source);
    if (!stat) throw new WorkspaceError(404, 'Note not found');
    if (!stat.isFile() || stat.isSymbolicLink()) throw bad('Not a regular note');
    if (lstatOrNull(target))
      throw new WorkspaceError(409, 'A note with that name exists', 'exists');
    const oldBare = bareOf(from).toLowerCase();
    const oldName = basename(oldBare);
    const spelledLikeOld = (link: string) => {
      const key = bareOf(link).toLowerCase();
      return key === oldName || oldBare === key || oldBare.endsWith(`/${key}`);
    };
    // Decided before anything moves: only links that point at this very note are rewritten.
    const pointing = new Map<string, Set<string>>();
    for (const entry of entries.values()) {
      if (entry.path === from) continue;
      const hits = entry.links.filter(
        (link) => spelledLikeOld(link) && resolve(link, entry.path) === from,
      );
      if (hits.length) pointing.set(entry.path, new Set(hits));
    }
    const linkers = [...pointing.keys()];
    // Every history folder that will be needed is checked first, so a failure moves nothing.
    for (const path of [from, to, ...linkers]) historyDir(path, true);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(source, target);
    try {
      const old = historyDir(from, false);
      if (old) {
        const parent = dirname(historyDir(to, true) as string);
        rmdirSync(historyDir(to, false) as string);
        renameSync(old, join(parent, basename(to)));
      }
    } catch {
      // History stays under the old name.
    }
    try {
      // A chapter's summary goes with it.
      const oldSummary = summaryFile(from, false);
      if (oldSummary && regularFile(oldSummary))
        renameSync(oldSummary, summaryFile(to, true) as string);
    } catch {
      // The summary stays under the old name and counts as missing.
    }
    entries.delete(from);
    track(to, readNoteFile(to));
    const updated: string[] = [];
    const parts = bareOf(to).split('/');
    for (const linker of linkers) {
      const current = readNoteFile(linker);
      const hits = pointing.get(linker);
      const rewritten = mapLinks(current, (link) => {
        if (!hits?.has(link)) return null;
        // Entries are updated, so the old note is gone and the old spelling points elsewhere.
        for (let n = 1; n <= parts.length; n++) {
          const candidate = parts.slice(parts.length - n).join('/');
          if (resolve(candidate, linker) === to) return candidate;
        }
        return bareOf(to);
      });
      if (rewritten === current) continue;
      snapshot(linker, current);
      atomicWrite(locate(linker), rewritten);
      track(linker, rewritten);
      updated.push(linker);
    }
    return { path: to, updated: updated.sort(collator.compare) };
  }

  // --- delete --------------------------------------------------------------------------------
  /** Deletes a note. Its content is kept as a last history snapshot, so it can be recovered. */
  function remove(input: unknown): { path: string } {
    const { path } = libraryDeleteInput.parse(input);
    const file = locate(path);
    const stat = lstatOrNull(file);
    if (!stat) throw new WorkspaceError(404, 'Note not found');
    if (!stat.isFile() || stat.isSymbolicLink()) throw bad('Not a regular note');
    snapshot(path, readNoteFile(path));
    unlinkSync(file);
    try {
      const summary = summaryFile(path, false);
      if (summary && regularFile(summary)) unlinkSync(summary);
    } catch {
      // A leftover summary is ignored once its chapter is gone.
    }
    entries.delete(path);
    return { path };
  }

  // --- helpers for AI drafting -----------------------------------------------------------------
  const PROPOSAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  function proposalFile(id: string, create: boolean): string | null {
    if (!PROPOSAL_ID.test(id)) throw bad('Invalid proposal id');
    const dir = studioDir(['proposals'], create);
    return dir ? join(dir, `${id}.json`) : null;
  }
  function summaryFile(chapter: string, create: boolean): string | null {
    locate(chapter);
    const parts = chapter.split('/');
    const dir = studioDir(['summaries', ...parts.slice(0, -1)], create);
    return dir ? join(dir, `${parts[parts.length - 1]}.json`) : null;
  }
  /** The fandoms a fic draws canon from: its Fic.md list, plus its own folder's fandom. */
  function ficFandoms(fic: string): string[] {
    const listed = entries.get(`${fic}/Fic.md`)?.frontmatter.fandoms;
    const names = new Set(
      Array.isArray(listed)
        ? listed.filter((item): item is string => typeof item === 'string')
        : [],
    );
    const first = fic.split('/')[0];
    if (first && first !== 'Crossovers') names.add(first);
    return [...names];
  }

  return {
    config(): LibraryConfig {
      return { root: store.libraryRoot(), available: rootReal !== null };
    },
    setRoot(input: unknown): LibraryConfig {
      const { root: next } = libraryRootInput.parse(input);
      if (next === null) store.setLibraryRoot(null);
      else {
        if (!isAbsolute(next) || next.includes('\0')) throw bad('Choose an absolute folder path');
        let real: string;
        try {
          real = realpathSync(next);
          if (!statSync(real).isDirectory()) throw new Error('not a directory');
        } catch {
          throw new WorkspaceError(400, 'That folder does not exist', 'invalid_path');
        }
        const home = (() => {
          try {
            return realpathSync(homedir());
          } catch {
            return homedir();
          }
        })();
        const tooBroad = (path: string) =>
          path === '/' || path === home || home.startsWith(`${path}/`);
        if (tooBroad(real) || tooBroad(next) || next === homedir())
          throw bad('Choose a specific folder, not / or your home directory');
        store.setLibraryRoot(real);
      }
      load();
      return this.config();
    },
    tree(): LibraryTreeNode[] {
      root();
      const nodes = new Map<string, LibraryTreeNode>();
      const top: LibraryTreeNode[] = [];
      const attach = (node: LibraryTreeNode) => {
        nodes.set(node.path, node);
        const parent = nodes.get(dirname(node.path));
        (parent?.children ?? top).push(node);
      };
      const all = [
        ...[...dirs].map((path) => ({ path, kind: 'dir' as const })),
        ...[...entries.keys()].map((path) => ({ path, kind: 'note' as const })),
      ].sort((a, b) => a.path.split('/').length - b.path.split('/').length);
      for (const item of all)
        attach({
          name: item.kind === 'note' ? bareOf(basename(item.path)) : basename(item.path),
          path: item.path,
          kind: item.kind,
          ...(item.kind === 'dir' ? { children: [] } : {}),
          ...(item.kind === 'note' && entries.get(item.path)?.aliases.length
            ? { aliases: entries.get(item.path)?.aliases }
            : {}),
        });
      const order = (list: LibraryTreeNode[]) => {
        list.sort(
          (a, b) =>
            (a.kind === b.kind ? 0 : a.kind === 'dir' ? -1 : 1) || collator.compare(a.name, b.name),
        );
        for (const node of list) if (node.children) order(node.children);
      };
      order(top);
      return top;
    },
    read(path: string): LibraryNote {
      const content = readNoteFile(path);
      const entry = scan(path, content, 0, 0);
      return {
        path,
        content,
        version: versionOf(content),
        frontmatter: entry.frontmatter,
        backlinks: backlinksOf(path),
        outgoing: outgoingOf(entry),
      };
    },
    write,
    rename,
    remove,
    search(
      query: string,
      scope?: (path: string) => boolean,
      /** Changes the text a note is searched and quoted from (for example, hides lines). */
      view?: (path: string, body: string) => string,
    ): LibrarySearchHit[] {
      root();
      const needle = query.trim().toLowerCase();
      if (!needle) return [];
      const hits: { rank: number; hit: LibrarySearchHit }[] = [];
      for (const entry of entries.values()) {
        if (scope && !scope(entry.path)) continue;
        const named =
          entry.title.toLowerCase().includes(needle) ||
          entry.aliases.some((alias) => alias.toLowerCase().includes(needle));
        const body = view ? view(entry.path, entry.body) : entry.body;
        const at = body.toLowerCase().indexOf(needle);
        if (!named && at < 0) continue;
        const start = named || at < 0 ? 0 : Math.max(0, at - 40);
        hits.push({
          rank: named ? 0 : 1,
          hit: {
            path: entry.path,
            title: entry.title,
            snippet: body
              .slice(start, start + 120)
              .replace(/\s+/g, ' ')
              .trim(),
          },
        });
      }
      return hits
        .sort((a, b) => a.rank - b.rank || collator.compare(a.hit.path, b.hit.path))
        .slice(0, LIBRARY_LIMITS.searchResults)
        .map((item) => item.hit);
    },
    resolve(link: string, from: string): string | null {
      root();
      return resolve(link, from);
    },
    history(path: string): LibraryHistoryEntry[] {
      const dir = historyDir(path, false);
      if (!dir) return [];
      return snapshotIds(dir)
        .reverse()
        .map((id) => {
          const stat = statSync(join(dir, `${id}.md`));
          return { id, at: stat.mtime.toISOString(), bytes: stat.size };
        });
    },
    restore(input: unknown): { version: string } {
      const { path, id, baseVersion } = libraryRestoreInput.parse(input);
      locate(path);
      if (!SNAPSHOT_ID.test(id)) throw bad('Invalid history id');
      const dir = historyDir(path, false);
      const file = dir ? join(dir, `${id}.md`) : null;
      if (!file || !regularFile(file)) throw new WorkspaceError(404, 'Version not found');
      return write({ path, content: readFileSync(file, 'utf8'), baseVersion });
    },
    create,
    diverge,
    overrideFor(canonPath: string, ficPath: string) {
      root();
      return overrideFor(canonPath, ficPath).path;
    },
    /** The indexed note at `path`, without reading the file; null when there is none. */
    indexed(path: string) {
      root();
      const entry = entries.get(path);
      return entry
        ? {
            path: entry.path,
            title: entry.title,
            frontmatter: entry.frontmatter,
            body: entry.body,
            links: entry.links,
          }
        : null;
    },
    /** Every indexed note, for the graph view. */
    all() {
      root();
      return [...entries.values()].map((entry) => ({
        path: entry.path,
        title: entry.title,
        frontmatter: entry.frontmatter,
        links: entry.links,
      }));
    },
    /** Paths of the notes under a folder, sorted by name. */
    list(folder: string): string[] {
      root();
      const prefix = `${folder.replace(/\/+$/, '')}/`;
      return [...entries.keys()].filter((path) => path.startsWith(prefix)).sort(collator.compare);
    },
    backlinks(path: string) {
      root();
      return backlinksOf(path);
    },
    /** The fic folder a note belongs to (`Fandom/Fics/Title` or `Crossovers/Title`), if any. */
    ficOf(path: string): string | null {
      return context(path).fic;
    },
    ficFandoms(fic: string): string[] {
      root();
      return ficFandoms(fic);
    },
    /** Saved AI proposals live in `.studio/proposals`, one JSON file each, newest 200 kept. */
    proposals: {
      write(id: string, json: string, keep: number) {
        const file = proposalFile(id, true) as string;
        const existing = lstatOrNull(file);
        if (existing && (!existing.isFile() || existing.isSymbolicLink()))
          throw new WorkspaceError(403, 'The .studio folder is not safe to use', 'invalid_path');
        const temp = join(dirname(file), `.${randomBytes(6).toString('hex')}.tmp`);
        try {
          writeFileSync(temp, json, { flag: 'wx', mode: 0o600 });
          renameSync(temp, file);
        } catch (error) {
          try {
            unlinkSync(temp);
          } catch {
            // Nothing to clean up.
          }
          throw error;
        }
        const dir = dirname(file);
        const all = readdirSync(dir)
          .filter((name) => name.endsWith('.json') && PROPOSAL_ID.test(name.slice(0, -5)))
          .map((name) => ({ name, at: lstatOrNull(join(dir, name))?.mtimeMs ?? 0 }))
          .sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1));
        for (const old of all.slice(keep)) {
          try {
            unlinkSync(join(dir, old.name));
          } catch {
            // Already gone.
          }
        }
      },
      read(id: string): string | null {
        const file = proposalFile(id, false);
        if (!file || !regularFile(file)) return null;
        return readFileSync(file, 'utf8');
      },
      ids(): string[] {
        const dir = studioDir(['proposals'], false);
        if (!dir) return [];
        return readdirSync(dir)
          .filter((name) => name.endsWith('.json') && PROPOSAL_ID.test(name.slice(0, -5)))
          .filter((name) => regularFile(join(dir, name)))
          .map((name) => ({
            id: name.slice(0, -5),
            at: lstatOrNull(join(dir, name))?.mtimeMs ?? 0,
          }))
          .sort((a, b) => b.at - a.at)
          .map((item) => item.id);
      },
    },
    /** Derived chapter summaries: `.studio/summaries/<chapter path>.json`. */
    summaries: {
      read(chapter: string): string | null {
        const file = summaryFile(chapter, false);
        if (!file || !regularFile(file)) return null;
        return readFileSync(file, 'utf8');
      },
      write(chapter: string, json: string) {
        const file = summaryFile(chapter, true) as string;
        const existing = lstatOrNull(file);
        if (existing && (!existing.isFile() || existing.isSymbolicLink()))
          throw new WorkspaceError(403, 'The .studio folder is not safe to use', 'invalid_path');
        const temp = join(dirname(file), `.${randomBytes(6).toString('hex')}.tmp`);
        try {
          writeFileSync(temp, json, { flag: 'wx', mode: 0o600 });
          renameSync(temp, file);
        } catch (error) {
          try {
            unlinkSync(temp);
          } catch {
            // Nothing to clean up.
          }
          throw error;
        }
      },
    },
    /** Stops watching; call on shutdown. */
    close: stopWatching,
  };
}

export type LibraryEngine = ReturnType<typeof createLibraryEngine>;
