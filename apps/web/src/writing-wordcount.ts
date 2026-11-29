import { maskComments, type OutlineScene, splitScenes } from './writing-outline';

/**
 * Prose word counting, the same as the engine's outline (`wordsIn` in
 * packages/engine/src/writing-views.ts): whitespace-separated tokens that hold a letter or digit.
 * HTML comments are skipped; frontmatter, scene headings and cards are not prose.
 */
export function countWords(text: string): number {
  return (text.match(/\S+/g) ?? []).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/** Words in a piece of prose such as a scene body; comments do not count. */
export const proseWords = (text: string) => countWords(maskComments(text));

export type Analysis = {
  front: number;
  scenes: OutlineScene[];
  /** Words before the first scene heading. */
  intro: number;
  /** Words of each scene body (heading and card excluded). */
  words: number[];
  total: number;
};

let last: { text: string; value: Analysis } | null = null;

/** Scenes and word counts of a chapter; the last answer is kept, so every panel shares one pass. */
export function analyse(text: string): Analysis {
  if (last?.text === text) return last.value;
  const { front, scenes } = splitScenes(text);
  const first = scenes[0];
  const masked = maskComments(text);
  const intro = countWords(masked.slice(front, first ? first.start : text.length));
  const words = scenes.map((scene) => countWords(masked.slice(scene.cardEnd, scene.end)));
  const value = { front, scenes, intro, words, total: words.reduce((sum, n) => sum + n, intro) };
  last = { text, value };
  return value;
}

/** Prose words inside `from..to`, leaving out frontmatter, headings, cards and comments. */
export function selectionWords(text: string, from: number, to: number): number {
  const { front, scenes } = analyse(text);
  let masked = maskComments(text);
  const blank = (a: number, b: number) => {
    masked = masked.slice(0, a) + masked.slice(a, b).replace(/[^\n]/g, ' ') + masked.slice(b);
  };
  blank(0, front);
  for (const scene of scenes) blank(scene.start, scene.cardEnd);
  return countWords(masked.slice(from, to));
}

// --- today's goal -------------------------------------------------------------------------------
export type Day = { date: string; chapters: Record<string, { start: number; now: number }> };

export const dayKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/** Stored day data, or a fresh day when it is from another date or unreadable. */
export function parseDay(raw: string | null, today: string): Day {
  try {
    const value = raw ? (JSON.parse(raw) as Day) : null;
    if (value && value.date === today && value.chapters && typeof value.chapters === 'object')
      return value;
  } catch {}
  return { date: today, chapters: {} };
}

/** Notes the chapter's count; the first count seen today is that chapter's starting point. */
export function recordChapter(day: Day, path: string, words: number): Day {
  const old = day.chapters[path];
  if (old && old.now === words) return day;
  return {
    ...day,
    chapters: { ...day.chapters, [path]: { start: old ? old.start : words, now: words } },
  };
}

/** Net words added today across chapters (never below zero). */
export function wordsToday(day: Day): number {
  let total = 0;
  for (const { start, now } of Object.values(day.chapters)) total += now - start;
  return Math.max(0, total);
}

/** Counts of a chapter: words before the first scene, per scene, and in all. */
export function chapterCounts(text: string) {
  const { intro, words, total } = analyse(text);
  return { intro, scenes: words, total };
}
