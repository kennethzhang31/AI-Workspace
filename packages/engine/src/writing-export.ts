import {
  type LibraryExportInput,
  type LibraryExportResult,
  WorkspaceError,
} from '@ai-workspace/shared';
import type { LibraryEngine } from './library.js';
import { lineFeeds, parseScenes } from './writing-context.js';

/**
 * Publish export: turns chapters into text for AO3 (an HTML fragment) or FFN (an HTML document or
 * plain text). Pure apart from reading notes; nothing is written.
 */

type Block =
  | { kind: 'p'; text: string }
  | { kind: 'h'; text: string }
  | { kind: 'hr' }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'list'; ordered: boolean; items: string[] };

const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const BULLET = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
const MARKER = /\[\[\?\]\]/g;
const WIKILINK = /\[\[([^[\]|#\n]+?)(?:#[^[\]|\n]*)?(?:\|([^[\]\n]*))?\]\]/g;
const SUMMARY_MAX = 384;

const RATINGS: Record<string, string> = {
  G: 'General Audiences',
  T: 'Teen And Up Audiences',
  M: 'Mature',
  E: 'Explicit',
};
const FFN_RATINGS: Record<string, string> = { G: 'K', T: 'T', M: 'M', E: 'M' };

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Inline Markdown to HTML. All other text is escaped; only http(s) links become anchors. */
const emphasize = (text: string) =>
  text
    .replace(/\*\*\*(?!\s)(.+?)(?<!\s)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*(?!\s)(.+?)(?<!\s)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__(?!\s)(.+?)(?<!\s)__(?!\w)/g, '$1<strong>$2</strong>')
    .replace(/~~(?!\s)(.+?)(?<!\s)~~/g, '<s>$1</s>')
    .replace(/\*(?!\s)(.+?)(?<!\s)\*/g, '<em>$1</em>')
    .replace(/(^|[^\w])_(?!\s)(.+?)(?<!\s)_(?!\w)/g, '$1<em>$2</em>');

export function inlineHtml(text: string, links: boolean): string {
  const stash: string[] = [];
  const hold = (html: string) => `\uE000${stash.push(html) - 1}\uE000`;
  // U+E000 marks held pieces below, so it cannot be allowed in the input.
  let out = escapeHtml(text.replace(/\uE000/g, ''))
    .replace(/\\([*_~\\[\]])/g, (_, ch: string) => hold(ch))
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, href: string) =>
      hold(links ? `<a href="${href}">${emphasize(label)}</a>` : emphasize(label)),
    );
  out = emphasize(out);
  // The held pieces may sit inside tags made above, so restore until none is left.
  for (let pass = 0; pass < 3 && out.includes('\uE000'); pass++)
    out = out.replace(/\uE000(\d+)\uE000/g, (_, n: string) => stash[Number(n)] ?? '');
  return out.replace(/\n/g, '<br />');
}

const plainOf = (html: string) =>
  html
    .replace(/<br \/>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
const countWords = (text: string) => (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length;

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  for (const group of text.split(/\n[ \t]*\n/)) {
    const lines = group.split('\n').filter((line) => line.trim() !== '');
    const first = lines[0];
    if (first === undefined) continue;
    if (lines.every((line) => HR.test(line))) blocks.push({ kind: 'hr' });
    else if (first.startsWith('>'))
      blocks.push({
        kind: 'quote',
        blocks: parseBlocks(lines.map((line) => line.replace(/^>\s?/, '')).join('\n')),
      });
    else if (BULLET.test(first) && !HR.test(first)) {
      const items: string[] = [];
      for (const line of lines) {
        const item = BULLET.exec(line);
        if (item) items.push(item[2] ?? '');
        else if (items.length) items[items.length - 1] += ` ${line.trim()}`;
      }
      blocks.push({ kind: 'list', ordered: /^\s*\d/.test(first), items });
    } else if (/^#{1,6}\s/.test(first)) {
      blocks.push({ kind: 'h', text: first.replace(/^#+\s*/, '') });
      // Lines under the heading without a blank line are prose.
      blocks.push(...parseBlocks(lines.slice(1).join('\n')));
    } else {
      // A line ending in two spaces or a backslash is a hard break; other newlines are spaces.
      const joined = lines
        .map((line, i) => {
          const hard = /( {2,}|\\)$/.test(line) && i < lines.length - 1;
          return (
            line.replace(/( {2,}|\\)$/, '').trim() + (hard ? '\n' : i < lines.length - 1 ? ' ' : '')
          );
        })
        .join('');
      blocks.push({ kind: 'p', text: joined });
    }
  }
  return blocks;
}

/** Text of a chapter as the reader sees it: no frontmatter, comments, cards or link brackets. */
export function cleanChapter(content: string): {
  scenes: { heading: string | null; text: string }[];
  markers: number;
} {
  const text = lineFeeds(content).replace(/<!--[\s\S]*?-->/g, '');
  let markers = 0;
  const scenes = parseScenes(text).map((scene) => ({
    heading: scene.heading,
    text: scene.body
      .replace(MARKER, () => {
        markers++;
        return '';
      })
      .replace(WIKILINK, (_, target: string, label?: string) => (label?.trim() || target).trim()),
  }));
  // A heading can hold a marker or a link too.
  return {
    scenes: scenes.map((scene) => ({
      heading: scene.heading
        ? scene.heading
            .replace(MARKER, () => {
              markers++;
              return '';
            })
            .replace(WIKILINK, (_, target: string, label?: string) =>
              (label?.trim() || target).trim(),
            )
            .trim()
        : null,
      text: scene.text,
    })),
    markers,
  };
}

interface RenderOptions {
  ffn: boolean;
  text: boolean;
  sceneBreaks: 'rule' | 'stars' | 'headings';
}

function renderBlocks(blocks: Block[], o: RenderOptions, words: { n: number }): string[] {
  const out: string[] = [];
  const inline = (text: string) => inlineHtml(text, !o.ffn);
  const para = (text: string) => {
    const html = inline(text);
    words.n += countWords(plainOf(html));
    return o.text ? plainOf(html) : html;
  };
  for (const block of blocks) {
    if (block.kind === 'hr') out.push(o.text ? '---' : '<hr />');
    else if (block.kind === 'p') {
      const html = para(block.text);
      if (!html.trim()) continue;
      // FFN drops <br>, so each line of a hard break becomes its own paragraph.
      if (o.ffn && !o.text) for (const line of html.split('<br />')) out.push(`<p>${line}</p>`);
      else out.push(o.text ? html : `<p>${html}</p>`);
    } else if (block.kind === 'h') {
      const html = para(block.text);
      out.push(o.text ? html : o.ffn ? `<p><strong>${html}</strong></p>` : `<h3>${html}</h3>`);
    } else if (block.kind === 'quote') {
      const inner = renderBlocks(block.blocks, o, words);
      if (o.text || o.ffn) out.push(...inner);
      else out.push(`<blockquote>\n${inner.join('\n')}\n</blockquote>`);
    } else {
      const items = block.items.map(para);
      if (o.text)
        out.push(items.map((item, i) => `${block.ordered ? `${i + 1}.` : '-'} ${item}`).join('\n'));
      else if (o.ffn)
        for (const [i, item] of items.entries())
          out.push(`<p>${block.ordered ? `${i + 1}.` : '•'} ${item}</p>`);
      else {
        const tag = block.ordered ? 'ol' : 'ul';
        out.push(`<${tag}>\n${items.map((item) => `<li>${item}</li>`).join('\n')}\n</${tag}>`);
      }
    }
  }
  return out;
}

function sceneBreak(heading: string | null, o: RenderOptions): string | null {
  if (o.sceneBreaks === 'headings') {
    if (!heading) return null;
    const html = escapeHtml(heading);
    return o.text ? heading : o.ffn ? `<p><strong>${html}</strong></p>` : `<h3>${html}</h3>`;
  }
  if (o.sceneBreaks === 'stars')
    return o.text
      ? '* * *'
      : o.ffn
        ? '<p style="text-align:center">* * *</p>'
        : '<p align="center">* * *</p>';
  return o.text ? '---' : '<hr />';
}

/** The chapter notes of a fic: files directly in `Chapters/`, in order. */
export const chapterPaths = (library: LibraryEngine, fic: string): string[] =>
  library.list(`${fic}/Chapters`).filter((path) => !path.slice(fic.length + 10).includes('/'));

/** `01 Arrival.md` is the chapter "Arrival". */
export const chapterName = (path: string): string => {
  const base = (path.split('/').pop() ?? path).replace(/\.md$/, '');
  return base.replace(/^\d+[\s._-]*/, '').trim() || base;
};

const strings = (value: unknown): string[] =>
  (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim());
const str = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

export function exportStory(
  library: LibraryEngine,
  input: LibraryExportInput,
): LibraryExportResult {
  const fic = library.ficOf(input.path);
  const isFicNote = fic !== null && input.path === `${fic}/Fic.md`;
  const isChapter = /(^|\/)Chapters\/[^/]+\.md$/.test(input.path);
  if (!fic || (!isFicNote && !isChapter))
    throw new WorkspaceError(400, 'Export a chapter or a Fic.md', 'invalid_request');
  const meta = library.read(`${fic}/Fic.md`).frontmatter;
  const chapters = isFicNote ? chapterPaths(library, fic) : [input.path];
  if (chapters.length === 0)
    throw new WorkspaceError(400, 'This fic has no chapters yet', 'invalid_request');
  const format = input.format ?? 'html';
  const o: RenderOptions = {
    ffn: input.target === 'ffn',
    text: format === 'txt',
    sceneBreaks: input.sceneBreaks ?? 'rule',
  };
  const warnings: string[] = [];
  const words = { n: 0 };
  const parts: string[] = [];
  for (const chapter of chapters) {
    const { scenes, markers } = cleanChapter(library.read(chapter).content);
    if (markers > 0)
      warnings.push(
        `${chapterName(chapter)}: ${markers} unresolved [[?]] ${markers === 1 ? 'marker was' : 'markers were'} removed`,
      );
    const title = chapterName(chapter);
    if (chapters.length > 1)
      parts.push(
        o.text
          ? title
          : o.ffn
            ? `<p style="text-align:center"><strong>${escapeHtml(title)}</strong></p>`
            : `<h2>${escapeHtml(title)}</h2>`,
      );
    let first = true;
    for (const scene of scenes) {
      const blocks = parseBlocks(scene.text.trim());
      const body = renderBlocks(blocks, o, words);
      if (body.length === 0) continue;
      const ruled = o.sceneBreaks !== 'headings' && blocks[0]?.kind === 'hr';
      if (!first && !ruled) {
        const mark = sceneBreak(scene.heading, o);
        if (mark) parts.push(mark);
      }
      first = false;
      parts.push(...body);
    }
  }
  const title = fic.split('/').pop() ?? fic;
  const summary = str(meta.summary);
  const rating = str(meta.rating).toUpperCase();
  const fields: { key: string; label: string; value: string }[] = [];
  const add = (key: string, label: string, value: string) => {
    if (value) fields.push({ key, label, value });
  };
  add('title', 'Title', title);
  if (!isFicNote) add('chapter_title', 'Chapter title', chapterName(input.path));
  if (input.target === 'ao3') {
    const fandoms = strings(meta.fandoms);
    add('fandoms', 'Fandoms', (fandoms.length ? fandoms : [fic.split('/')[0] ?? '']).join(', '));
    if (rating && !RATINGS[rating]) warnings.push(`Unknown rating "${rating}" in Fic.md`);
    add('rating', 'Rating', RATINGS[rating] ?? rating);
    const warns = strings(meta.warnings);
    if (warns.length === 0) warnings.push('No archive warnings are set in Fic.md');
    add('warnings', 'Archive warnings', warns.join(', '));
    add('tags', 'Additional tags', strings(meta.tags).join(', '));
    add('summary', 'Summary', summary);
    add('notes', 'Notes', str(meta.notes));
    add('end_notes', 'End notes', str(meta.end_notes));
  } else {
    if (summary.length > SUMMARY_MAX)
      warnings.push(`The summary is ${summary.length} characters; FFN keeps ${SUMMARY_MAX}`);
    add('summary', 'Summary', summary);
    if (rating && !FFN_RATINGS[rating]) warnings.push(`Unknown rating "${rating}" in Fic.md`);
    add('rating', 'Rating', FFN_RATINGS[rating] ?? rating);
    if (rating === 'E')
      warnings.push(
        'FFN has no Explicit rating: this is posted as M, and explicit content is not allowed there',
      );
    add('genres', 'Genres', strings(meta.genres).join(', '));
    add('characters', 'Characters', strings(meta.characters).join(', '));
  }
  add('words', 'Words', String(words.n));
  const joined = parts.join(o.text ? '\n\n' : '\n');
  const body =
    o.ffn && !o.text
      ? `<!doctype html>\n<html>\n<head>\n<meta charset="utf-8" />\n<title>${escapeHtml(title)}</title>\n</head>\n<body>\n${joined}\n</body>\n</html>\n`
      : joined;
  return {
    target: input.target,
    format,
    body,
    metadata: fields,
    warnings,
    words: words.n,
    chapters: chapters.length,
  };
}
