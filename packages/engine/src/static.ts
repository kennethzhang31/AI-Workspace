import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};
/** Paths owned by the engine API; the built UI never answers them. */
const RESERVED = /^\/(api|runner|supervisor|health)(\/|$)/;

/**
 * Serves the built web UI from `root` for GET and HEAD. Returns null when the request is not the
 * UI's (reserved path, other method, or no built UI), so the caller keeps its own answer.
 * Extensionless paths fall back to index.html for the client-side router.
 */
export async function serveWebDist(
  root: string,
  method: string,
  pathname: string,
): Promise<Response | null> {
  if ((method !== 'GET' && method !== 'HEAD') || RESERVED.test(pathname)) return null;
  let relative: string;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const base = await realpath(resolve(root)).catch(() => null);
  if (!base) return null;
  let file = resolve(base, `.${relative}`);
  if (file !== base && !file.startsWith(base + sep)) return null;
  if (relative.endsWith('/') || !extname(relative)) {
    const exact = await stat(file).catch(() => null);
    if (!exact?.isFile()) file = resolve(base, 'index.html');
  }
  // A symlink inside the folder must not lead out of it.
  const real = await realpath(file).catch(() => null);
  if (!real || !real.startsWith(base + sep)) return null;
  const body = await readFile(real).catch(() => null);
  if (!body) return null;
  const type = TYPES[extname(file)] ?? 'application/octet-stream';
  return new Response(method === 'HEAD' ? null : new Uint8Array(body), {
    headers: {
      'Content-Type': type,
      'Content-Length': String(body.length),
      'Cache-Control': file.includes(`${sep}assets${sep}`)
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
