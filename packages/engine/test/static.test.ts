import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';

describe('built web UI', () => {
  let directory: string;
  let store: Store;
  let app: ReturnType<typeof createApp>;
  const get = (path: string, method = 'GET') =>
    app.request(path, { method, headers: { Host: 'localhost' } });
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-static-'));
    store = new Store(join(directory, 'state.sqlite'));
    const dist = join(directory, 'dist');
    await mkdir(join(dist, 'assets'), { recursive: true });
    await writeFile(join(dist, 'index.html'), '<!doctype html><title>UI</title>');
    await writeFile(join(dist, 'assets', 'app.js'), 'console.log(1)');
    await writeFile(join(directory, 'secret.txt'), 'secret');
    await symlink(join(directory, 'secret.txt'), join(dist, 'assets', 'link.js'));
    await mkdir(join(directory, 'dist-evil'));
    await writeFile(join(directory, 'dist-evil', 'x.js'), 'evil');
    app = createApp({ store, webDist: dist });
  });
  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('serves the index at the root and for client-side routes', async () => {
    const root = await get('/');
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toContain('text/html');
    expect(await root.text()).toContain('<title>UI</title>');
    const route = await get('/projects/abc/sessions');
    expect(route.status).toBe(200);
    expect(await route.text()).toContain('<title>UI</title>');
    expect((await get('/', 'HEAD')).status).toBe(200);
  });

  it('serves assets with their type and does not fall back for missing files', async () => {
    const asset = await get('/assets/app.js');
    expect(asset.headers.get('content-type')).toContain('text/javascript');
    expect(await asset.text()).toBe('console.log(1)');
    expect((await get('/assets/missing.js')).status).toBe(404);
  });

  it('keeps JSON 404s for engine paths and other methods', async () => {
    for (const path of ['/api/unknown', '/api/']) {
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Not found' });
    }
    for (const path of ['/runner/v1/x', '/supervisor/v1/x'])
      expect((await get(path)).headers.get('content-type')).not.toContain('text/html');
    expect(await (await get('/health')).json()).toEqual({ status: 'ok' });
    const post = await app.request('/', { method: 'POST', headers: { Host: 'localhost' } });
    expect(post.status).toBe(404);
  });

  it('does not serve files outside the folder', async () => {
    for (const path of ['/..%2fsecret.txt', '/%2e%2e/secret.txt', '/..%2f..%2fsecret', '/%00']) {
      const response = await get(path);
      expect(await response.text()).not.toContain('secret');
      expect([404, 200]).toContain(response.status);
    }
    expect((await get('/..%2fsecret.txt')).status).toBe(404);
  });

  it('does not follow symlinks out of the folder or into a sibling with the same prefix', async () => {
    const link = await get('/assets/link.js');
    expect(link.status).toBe(404);
    expect((await get('/..%2fdist-evil%2fx.js')).status).toBe(404);
    expect((await get('/../dist-evil/x.js')).status).toBe(404);
  });

  it('keeps the current behavior when no UI is configured', async () => {
    app = createApp({ store });
    const response = await get('/');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Not found' });
    app = createApp({ store, webDist: join(directory, 'absent') });
    expect((await get('/')).status).toBe(404);
  });
});
