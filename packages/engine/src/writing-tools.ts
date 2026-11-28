import { z } from 'zod';
import { ToolError } from './chat-tools.js';
import type { LibraryEngine } from './library.js';
import type { WritingTool } from './writing-ai.js';
import { ficScope, filterStateLines, hiddenStateLine } from './writing-context.js';

/** The most vault calls one generation may make. */
const MAX_CALLS = 8;

/**
 * Read-only tools over the Library, limited to one fic and the Canon folders of its fandoms.
 * Anything outside that scope is an error result, not a read.
 */
export function vaultTools(library: LibraryEngine, chapterPath: string): WritingTool[] {
  const fic = library.ficOf(chapterPath);
  if (!fic) return [];
  const { roots, has: inScope, hidden } = ficScope(library, fic);
  const scoped = (path: string) => {
    if (hidden(path)) throw new ToolError("Hidden: after this fic's canon point");
    if (!inScope(path))
      throw new ToolError(`Outside the allowed folders. Allowed: ${roots.join(', ')}`);
    return path;
  };
  // State lines from later chapters or past the canon point are cut from everything returned.
  const hide = hiddenStateLine(library, chapterPath);
  let calls = 0;
  const define = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    run: (args: z.infer<z.ZodObject<S>>) => string,
  ): WritingTool => {
    const input = z.object(shape).strict();
    const { $schema: _, ...parameters } = z.toJSONSchema(input) as Record<string, unknown>;
    return {
      name,
      description,
      parameters,
      input: input as unknown as z.ZodObject<z.ZodRawShape>,
      run: async (args) => {
        if (++calls > MAX_CALLS) throw new ToolError('Tool call limit reached');
        try {
          return run(args as z.infer<z.ZodObject<S>>);
        } catch (error) {
          if (error instanceof ToolError) throw error;
          const status = (error as { status?: number }).status;
          throw new ToolError(status === 404 ? 'No such note' : 'Could not read that');
        }
      },
    };
  };
  return [
    define(
      'search_vault',
      "Search note titles and text in this fic and its fandoms' canon notes.",
      { query: z.string().min(1).max(200) },
      ({ query }) => {
        const hits = library
          .search(query, inScope, (_path, body) => filterStateLines(body, hide))
          .slice(0, 10);
        return hits.length
          ? hits.map((hit) => `${hit.path}: ${hit.snippet}`).join('\n')
          : 'No matching notes.';
      },
    ),
    define(
      'read_note',
      'Read one note by its path in the Library.',
      { path: z.string().min(1).max(1024) },
      ({ path }) => filterStateLines(library.read(scoped(path)).content, hide),
    ),
    define(
      'backlinks',
      'List the notes that link to a note.',
      { path: z.string().min(1).max(1024) },
      ({ path }) => {
        const links = library.backlinks(scoped(path)).filter((link) => inScope(link.path));
        return links.length ? links.map((link) => link.path).join('\n') : 'No notes link here.';
      },
    ),
    define(
      'list_notes',
      `List the notes in a folder. Allowed folders: ${roots.join(', ')}.`,
      { folder: z.string().min(1).max(1024) },
      ({ folder }) => {
        const clean = folder.replace(/\/+$/, '');
        const paths = library.list(scoped(clean)).filter(inScope).slice(0, 200);
        return paths.length ? paths.join('\n') : 'No notes there.';
      },
    ),
  ];
}
