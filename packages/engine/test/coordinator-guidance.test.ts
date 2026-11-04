import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCoordinatorGuidance } from '../src/coordinator-guidance.js';
import { createApp } from '../src/index.js';

describe('coordinator guidance file', () => {
  let directory: string;
  let file: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-guidance-'));
    file = join(directory, 'data', 'coordinator.md');
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('reads as empty when the file is missing, with nothing seeded', () => {
    const guidance = createCoordinatorGuidance(file);
    expect(guidance.read()).toEqual({ body: '', exists: false, problem: null, limit: 8192 });
    expect(existsSync(file)).toBe(false);
  });

  it('saves atomically with owner-only permissions and leaves no temporary file', () => {
    const guidance = createCoordinatorGuidance(file);
    guidance.save({ body: 'First' });
    const saved = guidance.save({ body: 'Second\n\nMore.' });
    expect(saved).toMatchObject({ body: 'Second\n\nMore.', exists: true, problem: null });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(directory, 'data'))).toEqual(['coordinator.md']);
  });

  it('refuses an oversized save with a clear 413 and keeps the old file', () => {
    const guidance = createCoordinatorGuidance(file);
    guidance.save({ body: 'Keep me' });
    expect(() => guidance.save({ body: 'x'.repeat(8193) })).toThrow(/limited to 8 KB/);
    try {
      guidance.save({ body: '漢'.repeat(3000) });
    } catch (error) {
      expect(error).toMatchObject({ status: 413 });
    }
    expect(guidance.read().body).toBe('Keep me');
    expect(() => guidance.save({ body: 'a\0b' })).toThrow(/NUL/);
    expect(() => guidance.save({ body: 1 })).toThrow();
  });

  it('leaves no temporary file when the final rename fails', async () => {
    const guidance = createCoordinatorGuidance(file);
    // A directory where the file belongs makes the rename fail after the temporary was written.
    await mkdir(file, { recursive: true });
    expect(() => guidance.save({ body: 'x' })).toThrow();
    expect(readdirSync(join(directory, 'data'))).toEqual(['coordinator.md']);
  });

  it('picks up a hand edit on the next read, without a restart', async () => {
    const guidance = createCoordinatorGuidance(file);
    guidance.save({ body: 'One' });
    await writeFile(file, 'Edited by hand');
    expect(guidance.read().body).toBe('Edited by hand');
  });

  it('never blocks on a file edited into something unusable', async () => {
    const guidance = createCoordinatorGuidance(file);
    await mkdir(join(directory, 'data'), { recursive: true });
    await writeFile(file, 'y'.repeat(20_000));
    const big = guidance.read();
    expect(big.body.length).toBe(8192);
    expect(big.problem).toMatch(/longer than 8 KB/);
    await writeFile(file, Buffer.from([0x61, 0, 0x62]));
    expect(guidance.read()).toMatchObject({
      body: '',
      problem: expect.stringContaining('not a text file'),
    });
    await rm(file);
    await writeFile(join(directory, 'other.md'), 'target');
    await symlink(join(directory, 'other.md'), file);
    expect(guidance.read()).toMatchObject({
      body: '',
      problem: expect.stringContaining('regular file'),
    });
    await rm(file);
    await mkdir(file);
    expect(guidance.read().body).toBe('');
    chmodSync(directory, 0o700);
  });
});

describe('coordinator guidance routes', () => {
  let directory: string;
  let store: Store;
  let app: ReturnType<typeof createApp>;
  const request = (path: string, body?: unknown, init: RequestInit = {}) =>
    app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Host: 'localhost',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...init,
    });
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aiws-guidance-routes-'));
    store = new Store(join(directory, 'db.sqlite'));
    app = createApp({
      store,
      agentScratchRoot: join(directory, 'scratch'),
      coordinatorGuidance: createCoordinatorGuidance(join(directory, 'coordinator.md')),
    });
  });
  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('reads, saves and re-reads the guidance', async () => {
    expect(await (await request('/api/v1/coordinator-guidance')).json()).toMatchObject({
      body: '',
      exists: false,
    });
    const saved = await request('/api/v1/coordinator-guidance', { body: 'Be brief.' });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ body: 'Be brief.', exists: true });
    expect(await (await request('/api/v1/coordinator-guidance')).json()).toMatchObject({
      body: 'Be brief.',
    });
  });

  it('is not an agent: it never appears in the library listing', async () => {
    await request('/api/v1/coordinator-guidance', { body: 'Be brief.' });
    const listing = (await (await request('/api/v1/agents')).json()) as {
      agents: { id: string; name: string }[];
    };
    expect(listing.agents.some((agent) => /coordinator/i.test(`${agent.id} ${agent.name}`))).toBe(
      false,
    );
  });

  it('says why an oversized or malformed save was refused', async () => {
    const big = await request('/api/v1/coordinator-guidance', { body: 'x'.repeat(9000) });
    expect(big.status).toBe(413);
    expect(((await big.json()) as { error: string }).error).toMatch(/limited to 8 KB/);
    const extra = await request('/api/v1/coordinator-guidance', { body: 'ok', model: 'x' });
    expect(extra.status).toBe(400);
  });

  it('keeps the local-only guards: a foreign host or origin is refused', async () => {
    const foreignHost = await app.request('/api/v1/coordinator-guidance', {
      headers: { Host: 'example.com' },
    });
    expect(foreignHost.status).toBeGreaterThanOrEqual(400);
    const foreignOrigin = await request(
      '/api/v1/coordinator-guidance',
      { body: 'x' },
      {
        headers: {
          Host: 'localhost',
          Origin: 'http://evil.example',
          'Content-Type': 'application/json',
        },
      },
    );
    expect(foreignOrigin.status).toBeGreaterThanOrEqual(400);
  });
});
