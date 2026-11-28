import type { LibraryExportResult, LibraryOutline } from '@ai-workspace/shared';

/** Pure helpers for the publish, outline and import dialogs. */

/** What goes on the clipboard for AO3: formatted for the rich-text box, source for the HTML box. */
export const clipboardPayload = (html: string) => ({ 'text/html': html, 'text/plain': html });

/** Copies HTML as both rich text and source; falls back to plain text where rich copy is missing. */
export async function copyHtml(html: string): Promise<void> {
  const payload = clipboardPayload(html);
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem(
          Object.fromEntries(
            Object.entries(payload).map(([type, text]) => [type, new Blob([text], { type })]),
          ),
        ),
      ]);
      return;
    } catch {
      // Rich copy can be refused; plain text still works.
    }
  }
  await navigator.clipboard.writeText(html);
}

/** `Dawn.html` or `Dawn - Dusk.txt`: a file name safe on every system. */
export function downloadName(result: LibraryExportResult): string {
  const field = (key: string) => result.metadata.find((item) => item.key === key)?.value;
  const base = [field('title'), field('chapter_title')]
    .filter(Boolean)
    .join(' - ')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are removed from file names
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .trim()
    .slice(0, 100);
  return `${base || 'story'}.${result.format === 'txt' ? 'txt' : 'html'}`;
}

const FIC_PATH = /^((?:[^/]+\/Fics\/[^/]+)|(?:Crossovers\/[^/]+))\//;
/** The fic folder a note path is inside, or null. */
export const ficOfPath = (path: string): string | null => FIC_PATH.exec(path)?.[1] ?? null;

/** The offset of a scene's `## heading` line in a chapter, or null. */
export function headingOffset(text: string, heading: string): number | null {
  const wanted = heading.trim().toLowerCase();
  let at = 0;
  for (const line of text.split('\n')) {
    if (/^## /.test(line) && line.slice(3).trim().toLowerCase() === wanted) return at;
    at += line.length + 1;
  }
  return null;
}

export type ThreadGrid = {
  columns: { path: string; title: string }[];
  rows: { name: string; path: string | null; status: string | null; cells: boolean[] }[];
};
/** The thread by chapter table: a cell is marked when a scene of that chapter lists the thread. */
export function threadGrid(outline: LibraryOutline): ThreadGrid {
  return {
    columns: outline.chapters.map((chapter) => ({ path: chapter.path, title: chapter.title })),
    rows: outline.threads.map((thread) => ({
      name: thread.name,
      path: thread.path,
      status: thread.status,
      cells: outline.chapters.map((chapter) => thread.chapters.includes(chapter.path)),
    })),
  };
}
