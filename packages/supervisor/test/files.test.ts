import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { readPrivateJson, writePrivateJson } from '../src/files.js';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function directory() {
  const value = await mkdtemp(join(tmpdir(), 'aiws-publication-'));
  directories.push(value);
  return value;
}

it('publishes only complete JSON to concurrent polling readers', async () => {
  const root = await directory();
  const value = { token: 'a'.repeat(60000) };
  const readers = Array.from({ length: 8 }, async () => {
    for (;;) {
      const observed = await readPrivateJson(root, 'credential.json');
      if (observed !== null) return observed;
      await setImmediate();
    }
  });
  await writePrivateJson(join(root, 'credential.json'), value);
  expect(await Promise.all(readers)).toEqual(Array(8).fill(value));
  expect(await readdir(root)).toEqual(['credential.json']);
});

it('never overwrites an existing final name and removes its unpublished temporary file', async () => {
  const root = await directory();
  const filename = join(root, 'credential.json');
  await writePrivateJson(filename, { token: 'original' });
  await expect(writePrivateJson(filename, { token: 'replacement' })).rejects.toThrow(
    'Supervisor operation unavailable',
  );
  expect(await readPrivateJson(root, 'credential.json')).toEqual({ token: 'original' });
  expect(await readdir(root)).toEqual(['credential.json']);
});

it('fails closed on a final-name symlink and oversized payload without publishing authority', async () => {
  const root = await directory();
  const target = join(root, 'target');
  await writeFile(target, 'unchanged', { mode: 0o600 });
  const filename = join(root, 'credential.json');
  await symlink(target, filename);
  await expect(writePrivateJson(filename, { token: 'replacement' })).rejects.toThrow();
  expect(await readFile(target, 'utf8')).toBe('unchanged');
  await expect(
    writePrivateJson(join(root, 'too-large.json'), { token: 'a'.repeat(65536) }),
  ).rejects.toThrow();
  expect((await readdir(root)).sort()).toEqual(['credential.json', 'target']);
});
