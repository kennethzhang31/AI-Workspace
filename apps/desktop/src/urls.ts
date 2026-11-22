/** True for plain-HTTP URLs on 127.0.0.1, the address the engine binds. */
export function isLoopbackHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'http:' && !url.username && !url.password && url.hostname === '127.0.0.1'
    );
  } catch {
    return false;
  }
}

/** The engine URL from the environment, or the default when it is unset or not loopback HTTP. */
export function engineUrl(configured: string | undefined): string {
  const fallback = 'http://127.0.0.1:3001';
  if (!configured || !isLoopbackHttpUrl(configured)) return fallback;
  return new URL(configured).origin;
}

/** The window may only show the engine's origin and the local offline page. */
export function isAllowedUrl(value: string, engineOrigin: string, offlineUrl?: string): boolean {
  if (offlineUrl !== undefined && value === offlineUrl) return true;
  try {
    return new URL(value).origin === engineOrigin;
  } catch {
    return false;
  }
}

/** Links that may leave the app for the system browser. */
export function isExternalHttpUrl(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}
