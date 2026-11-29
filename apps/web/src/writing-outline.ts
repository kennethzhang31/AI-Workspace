/** Pure scene handling for a chapter: where each `## ` scene starts, and moving one. */

export interface OutlineScene {
  index: number;
  title: string;
  /** Offset of the `## ` line. */
  start: number;
  /** Offset where the next scene starts, or the end of the text. */
  end: number;
  /** Just past the heading line. */
  headingEnd: number;
  /** Just past the `> key: value` card under the heading, or the heading line when there is none. */
  cardEnd: number;
  gist: string;
}

const FRONT = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
/**
 * A card entry line. The keys are the engine's (CARD_KEYS in packages/engine/src/writing-context.ts);
 * keep the two lists the same.
 */
const CARD_LINE = /^>\s?(gist|pov|place|characters|threads|beats)\s*:\s*(.*)$/i;

/** The text with closed HTML comments blanked to spaces: offsets and line breaks are kept. */
export const maskComments = (text: string) =>
  text.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));

/** Where the frontmatter ends (0 when there is none) and the `## ` scenes after it. */
export function splitScenes(source: string): { front: number; scenes: OutlineScene[] } {
  const text = maskComments(source);
  const front = FRONT.exec(text)?.[0].length ?? 0;
  const lines: { text: string; from: number; next: number }[] = [];
  for (let at = 0; at < text.length; ) {
    const nl = text.indexOf('\n', at);
    const next = nl < 0 ? text.length : nl + 1;
    lines.push({
      text: text.slice(at, nl < 0 ? text.length : nl).replace(/\r$/, ''),
      from: at,
      next,
    });
    at = next;
  }
  const heads: number[] = [];
  let fence: string | null = null;
  lines.forEach((line, i) => {
    if (line.from < front) return;
    const marker = /^\s*(```|~~~)/.exec(line.text)?.[1];
    if (marker) fence = fence === null ? marker : fence === marker ? null : fence;
    else if (fence === null && /^## /.test(line.text)) heads.push(i);
  });
  const scenes = heads.map((at, index): OutlineScene => {
    const head = lines[at] as (typeof lines)[number];
    let cardEnd = head.next;
    let gist = '';
    for (let i = at + 1; i < lines.length && !heads.includes(i); i++) {
      const line = lines[i] as (typeof lines)[number];
      if (!line.text.startsWith('>')) break;
      // A card starts with a `> key: value` line; later `>` lines continue the last entry.
      const entry = CARD_LINE.exec(line.text);
      if (!entry && cardEnd === head.next) break;
      if (entry?.[1]?.toLowerCase() === 'gist') gist ||= entry[2]?.trim() ?? '';
      cardEnd = line.next;
    }
    const nextHead = heads[index + 1];
    return {
      index,
      title: head.text.slice(3).trim(),
      start: head.from,
      end: nextHead === undefined ? text.length : (lines[nextHead] as (typeof lines)[number]).from,
      headingEnd: head.next,
      cardEnd,
      gist,
    };
  });
  return { front, scenes };
}

/** The scene holding `offset`, or null before the first heading. */
export function sceneIndexAt(scenes: OutlineScene[], offset: number): number | null {
  let found: number | null = null;
  for (const scene of scenes) if (scene.start <= offset) found = scene.index;
  return found;
}

/**
 * The text with scene `from` moved to position `to` (its index afterwards). Whatever comes before
 * the first heading stays on top, scenes are separated by exactly one blank line, and a final
 * newline is kept.
 */
export function moveScene(text: string, from: number, to: number): string {
  const { scenes } = splitScenes(text);
  const first = scenes[0];
  if (!first || from === to || !scenes[from] || to < 0 || to >= scenes.length) return text;
  const blocks = scenes.map((scene) =>
    text.slice(scene.start, scene.end).replace(/\n(?:[ \t]*\n)*[ \t]*$/, ''),
  );
  const [moved] = blocks.splice(from, 1);
  blocks.splice(to, 0, moved as string);
  return text.slice(0, first.start) + blocks.join('\n\n') + (text.endsWith('\n') ? '\n' : '');
}

/** The smallest single replacement that turns `before` into `after`. */
export function changeBetween(before: string, after: string) {
  let start = 0;
  const max = Math.min(before.length, after.length);
  while (start < max && before[start] === after[start]) start++;
  let end = 0;
  while (end < max - start && before[before.length - 1 - end] === after[after.length - 1 - end])
    end++;
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}
