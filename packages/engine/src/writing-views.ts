import {
  LIBRARY_VIEW_LIMITS,
  type LibraryGraph,
  type LibraryGraphNode,
  type LibraryOutline,
  WorkspaceError,
} from '@ai-workspace/shared';
import type { LibraryEngine } from './library.js';
import { cardNames, lineFeeds, parseScenes, readSummary } from './writing-context.js';
import { chapterName, chapterPaths } from './writing-export.js';

/** The fic folder `fic` names, or an error. */
function requireFic(library: LibraryEngine, fic: string): string {
  const clean = fic.replace(/\/+$/, '');
  if (!clean || library.ficOf(`${clean}/Fic.md`) !== clean)
    throw new WorkspaceError(400, 'Not a fic folder', 'invalid_request');
  if (!library.indexed(`${clean}/Fic.md`)) throw new WorkspaceError(404, 'Fic not found');
  return clean;
}

const wordsIn = (text: string) =>
  (text.match(/\S+/g) ?? []).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

/** Chapters in order with their scenes' cards, and which chapters each thread runs through. */
export function outline(library: LibraryEngine, ficFolder: string): LibraryOutline {
  const fic = requireFic(library, ficFolder);
  const threads = new Map<string, Set<string>>();
  const threadNames = new Map<string, string>();
  let total = 0;
  const chapters = chapterPaths(library, fic).map((path) => {
    const note = library.read(path);
    const scenes = parseScenes(lineFeeds(note.content).replace(/<!--[\s\S]*?-->/g, ''))
      // Text before the first heading is not a scene unless it holds prose.
      .filter((scene) => scene.heading !== null || scene.body.trim() !== '')
      .map((scene) => {
        const names = cardNames(scene.card.threads);
        for (const name of names) {
          const key = name.toLowerCase();
          const set = threads.get(key) ?? new Set<string>();
          set.add(path);
          threads.set(key, set);
          if (!threadNames.has(key)) threadNames.set(key, name);
        }
        return {
          heading: scene.heading,
          card: {
            gist: scene.card.gist ?? '',
            pov: scene.card.pov ?? '',
            place: scene.card.place ?? '',
            characters: cardNames(scene.card.characters),
            threads: names,
          },
          words: wordsIn(scene.body),
        };
      });
    const words = scenes.reduce((sum, scene) => sum + scene.words, 0);
    total += words;
    const stored = readSummary(library, path);
    return {
      path,
      title: chapterName(path),
      words,
      summary: stored
        ? stored.version === note.version
          ? ('current' as const)
          : ('stale' as const)
        : ('none' as const),
      scenes,
    };
  });
  return {
    fic,
    chapters,
    threads: [...threads.entries()]
      .map(([key, set]) => {
        const name = threadNames.get(key) ?? key;
        const path = library.resolve(name, `${fic}/Fic.md`);
        const status = path ? library.indexed(path)?.frontmatter.status : undefined;
        return {
          name,
          path,
          status: typeof status === 'string' ? status : null,
          chapters: chapters
            .filter((chapter) => set.has(chapter.path))
            .map((chapter) => chapter.path),
        };
      })
      .sort((a, b) => b.chapters.length - a.chapters.length || a.name.localeCompare(b.name)),
    words: total,
  };
}

const nodeType = (path: string, frontmatter: Record<string, unknown>) =>
  typeof frontmatter.type === 'string'
    ? frontmatter.type
    : /(^|\/)Chapters\/[^/]+\.md$/.test(path)
      ? 'chapter'
      : path.endsWith('/Fic.md')
        ? 'fic'
        : 'note';

/** Notes and the resolved links between them, for a fandom, a fic folder, or the whole Library. */
export function graph(library: LibraryEngine, scope: string): LibraryGraph {
  const folder = scope.replace(/\/+$/, '');
  const fic = folder ? library.ficOf(`${folder}/x`) === folder : false;
  const canon = fic ? library.ficFandoms(folder).map((fandom) => `${fandom}/Canon/`) : [];
  const all = library.all();
  const byPath = new Map(all.map((note) => [note.path, note]));
  const nodes = new Map<string, LibraryGraphNode>();
  const addNode = (path: string) => {
    const note = byPath.get(path);
    if (!note || nodes.has(path)) return;
    nodes.set(path, {
      path,
      title: note.title,
      type: nodeType(path, note.frontmatter),
      fandom: path.includes('/') ? (path.split('/')[0] ?? null) : null,
      fic: library.ficOf(path),
    });
  };
  for (const note of all) if (!folder || note.path.startsWith(`${folder}/`)) addNode(note.path);
  const base = new Set(nodes.keys());
  const edges = new Map<string, { from: string; to: string; kind?: 'override' }>();
  for (const from of base) {
    const note = byPath.get(from);
    if (!note) continue;
    const canonLink =
      typeof note.frontmatter.canon === 'string'
        ? (/\[\[([^\]]+)\]\]/.exec(note.frontmatter.canon)?.[1] ?? note.frontmatter.canon)
        : null;
    const override = canonLink ? library.resolve(canonLink, from) : null;
    for (const link of new Set(note.links)) {
      const to = library.resolve(link, from);
      if (!to || to === from || !byPath.has(to)) continue;
      if (!base.has(to) && !canon.some((prefix) => to.startsWith(prefix))) continue;
      addNode(to);
      const key = `${from}\0${to}`;
      edges.set(key, { from, to, ...(to === override ? { kind: 'override' as const } : {}) });
    }
  }
  let list = [...nodes.values()];
  const truncated = list.length > LIBRARY_VIEW_LIMITS.graphNodes;
  if (truncated) {
    const degree = new Map<string, number>();
    for (const edge of edges.values()) {
      degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
      degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
    }
    list = list
      .sort(
        (a, b) =>
          (degree.get(b.path) ?? 0) - (degree.get(a.path) ?? 0) || a.path.localeCompare(b.path),
      )
      .slice(0, LIBRARY_VIEW_LIMITS.graphNodes);
  }
  const kept = new Set(list.map((node) => node.path));
  return {
    nodes: list.sort((a, b) => a.path.localeCompare(b.path)),
    edges: [...edges.values()].filter((edge) => kept.has(edge.from) && kept.has(edge.to)),
    truncated,
  };
}
