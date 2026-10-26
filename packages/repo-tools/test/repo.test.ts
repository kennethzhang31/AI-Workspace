import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RepoToolError, RepoTools } from '../src/index.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
let directory: string, root: string, repo: RepoTools;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'aiws-repo-tools-'));
  root = join(directory, 'repo');
  await mkdir(root);
  repo = await RepoTools.open(root);
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('bounded repository broker', () => {
  it('lists, reads, and applies a prepared create/edit exactly once without shell interpretation', async () => {
    const path = 'literal;$(echo not-a-command).txt';
    const input = { path, content: 'hello 雪\n', expectedSha256: null };
    const create = await repo.prepareWrite(input);
    expect(create.operation).toEqual({
      kind: 'repo.write',
      root,
      rootIdentity: repo.rootIdentity,
      path,
      expectedSha256: null,
      newSha256: digest(input.content),
      content: input.content,
    });
    expect(await readdir(root)).toEqual([]);
    input.content = 'mutated after preparation';
    await expect(create.apply()).resolves.toEqual({ path, sha256: digest('hello 雪\n') });
    await expect(create.apply()).rejects.toMatchObject({ code: 'stale' });
    expect(await repo.read({ path })).toEqual({
      path,
      content: 'hello 雪\n',
      sha256: digest('hello 雪\n'),
    });
    expect(await repo.list()).toEqual({
      path: '.',
      entries: [{ name: path, kind: 'file' }],
      truncated: false,
    });
    const edit = await repo.prepareWrite({
      path,
      content: 'edited\n',
      expectedSha256: digest('hello 雪\n'),
    });
    await edit.apply();
    expect(await readFile(join(root, path), 'utf8')).toBe('edited\n');
    expect(await readdir(root)).toEqual([path]);
  });

  it.each([
    '../outside.txt',
    '/etc/passwd',
    'a/../outside.txt',
    './file',
    'a//file',
    'a\\file',
    'file\u0000',
    'file\n',
  ])('rejects traversal and noncanonical path %j', async (path) => {
    await expect(repo.read({ path })).rejects.toBeInstanceOf(RepoToolError);
    await expect(
      repo.prepareWrite({ path, content: 'bad', expectedSha256: null }),
    ).rejects.toBeInstanceOf(RepoToolError);
  });

  it.each([
    '.git/config',
    '.codex/auth.json',
    '.claude/settings.json',
    '.agents/rules',
    '.aws/config',
    '.config/app',
    '.ssh/id_rsa',
    '.local/state',
    'node_modules/file',
    '.env',
    '.env.local',
    'service.env',
    'managed.env',
    'credential.json',
    'task.json',
    'outbox.sqlite',
    'other.sqlite-wal',
    'private.pem',
    'private.key',
    'credentials.json',
    '.npmrc',
  ])('refuses protected namespace %s before creating an approval', async (path) => {
    await expect(repo.read({ path })).rejects.toBeInstanceOf(RepoToolError);
    await expect(
      repo.prepareWrite({ path, content: 'bad', expectedSha256: null }),
    ).rejects.toBeInstanceOf(RepoToolError);
  });

  it('never follows root, parent, leaf symlinks or hardlinks and filters them from listing', async () => {
    await writeFile(join(directory, 'outside.txt'), 'outside secret');
    await symlink(directory, join(root, 'escape'));
    await symlink(join(directory, 'outside.txt'), join(root, 'leaf'));
    await link(join(directory, 'outside.txt'), join(root, 'hardlink'));
    await mkdir(join(root, '.git'));
    await writeFile(join(root, '.env'), 'secret');
    await writeFile(join(root, 'visible.txt'), 'visible');
    await expect(repo.read({ path: 'escape/outside.txt' })).rejects.toBeInstanceOf(RepoToolError);
    for (const path of ['leaf', 'hardlink']) {
      await expect(repo.read({ path })).rejects.toBeInstanceOf(RepoToolError);
      await expect(
        repo.prepareWrite({ path, content: 'overwrite', expectedSha256: null }),
      ).rejects.toBeInstanceOf(RepoToolError);
    }
    expect((await repo.list()).entries).toEqual([{ name: 'visible.txt', kind: 'file' }]);
    const alias = join(directory, 'alias');
    await symlink(root, alias);
    await expect(RepoTools.open(alias)).rejects.toBeInstanceOf(RepoToolError);
    expect(await readFile(join(directory, 'outside.txt'), 'utf8')).toBe('outside secret');
  });

  it('refuses stale hashes and root replacement after preparation without retrying', async () => {
    await writeFile(join(root, 'file'), 'before');
    await expect(
      repo.prepareWrite({ path: 'file', content: 'after', expectedSha256: null }),
    ).rejects.toMatchObject({ code: 'stale' });
    const write = await repo.prepareWrite({
      path: 'file',
      content: 'after',
      expectedSha256: digest('before'),
    });
    await writeFile(join(root, 'file'), 'external change');
    await expect(write.apply()).rejects.toMatchObject({ code: 'stale' });
    await expect(write.apply()).rejects.toMatchObject({ code: 'stale' });
    expect(await readFile(join(root, 'file'), 'utf8')).toBe('external change');
    const next = await repo.prepareWrite({ path: 'new', content: 'new', expectedSha256: null });
    await rename(root, join(directory, 'moved'));
    await mkdir(root);
    await expect(next.apply()).rejects.toMatchObject({ code: 'stale' });
    await expect(repo.list()).rejects.toMatchObject({ code: 'stale' });
    expect(await readdir(root)).toEqual([]);
  });

  it('rejects a symlink swapped in after preparation without changing the target', async () => {
    await writeFile(join(root, 'file'), 'before');
    await writeFile(join(directory, 'outside'), 'outside');
    const write = await repo.prepareWrite({
      path: 'file',
      content: 'after',
      expectedSha256: digest('before'),
    });
    await rm(join(root, 'file'));
    await symlink(join(directory, 'outside'), join(root, 'file'));
    await expect(write.apply()).rejects.toBeInstanceOf(RepoToolError);
    expect(await readFile(join(directory, 'outside'), 'utf8')).toBe('outside');
  });

  it('bounds file bytes, serialized writes, directory results, and accepts UTF-8 text only', async () => {
    await writeFile(join(root, 'large'), 'x'.repeat(65537));
    await expect(repo.read({ path: 'large' })).rejects.toMatchObject({ code: 'limit' });
    await writeFile(join(root, 'binary'), Buffer.from([0xff]));
    await expect(repo.read({ path: 'binary' })).rejects.toBeInstanceOf(RepoToolError);
    await writeFile(join(root, 'nul'), Buffer.from([0]));
    await expect(repo.read({ path: 'nul' })).rejects.toBeInstanceOf(RepoToolError);
    await expect(
      repo.prepareWrite({ path: 'new', content: 'x'.repeat(8193), expectedSha256: null }),
    ).rejects.toMatchObject({ code: 'limit' });
    await expect(
      repo.prepareWrite({ path: 'new', content: '\n'.repeat(8192), expectedSha256: null }),
    ).rejects.toMatchObject({ code: 'limit' });
    await Promise.all(
      Array.from({ length: 210 }, (_, index) => writeFile(join(root, `file-${index}`), 'x')),
    );
    const listing = await repo.list();
    expect(listing.entries).toHaveLength(200);
    expect(listing.truncated).toBe(true);
  });

  it('refuses broad host roots and app/control write boundaries', async () => {
    for (const forbidden of ['/', homedir(), '/tmp', '/proc', '/etc'])
      await expect(RepoTools.open(forbidden)).rejects.toBeInstanceOf(RepoToolError);
    const installation = fileURLToPath(new URL('../../..', import.meta.url));
    const app = await RepoTools.open(installation.replace(/\/$/, ''));
    const source = await app.read({ path: 'packages/repo-tools/src/helper.py' });
    await expect(
      app.prepareWrite({
        path: source.path,
        content: 'modified authority',
        expectedSha256: source.sha256,
      }),
    ).rejects.toBeInstanceOf(RepoToolError);
    await mkdir(join(root, 'private-state'));
    await writeFile(join(root, 'private-state', 'database.data'), 'engine secret');
    const scoped = await RepoTools.open(root, {
      forbiddenRoots: [join(root, 'private-state')],
      forbiddenWriteRoots: [join(root, 'read-only')],
    });
    await expect(scoped.read({ path: 'private-state/database.data' })).rejects.toBeInstanceOf(
      RepoToolError,
    );
    expect((await scoped.list()).entries).toEqual([]);
    await mkdir(join(root, 'read-only'));
    await writeFile(join(root, 'read-only', 'file'), 'readable');
    expect((await scoped.read({ path: 'read-only/file' })).content).toBe('readable');
    await expect(
      scoped.prepareWrite({ path: 'read-only/new', content: 'bad', expectedSha256: null }),
    ).rejects.toBeInstanceOf(RepoToolError);
  });

  it('keeps the old file intact when the directory refuses temporary writes', async () => {
    await writeFile(join(root, 'file'), 'before');
    const write = await repo.prepareWrite({
      path: 'file',
      content: 'after',
      expectedSha256: digest('before'),
    });
    await chmod(root, 0o500);
    try {
      await expect(write.apply()).rejects.toBeInstanceOf(RepoToolError);
      expect(await readFile(join(root, 'file'), 'utf8')).toBe('before');
    } finally {
      await chmod(root, 0o700);
    }
    expect(await readdir(root)).toEqual(['file']);
  });

  it('passes helper storage-failure and publication-race regressions', async () => {
    const { stdout } = await promisify(execFile)(
      '/usr/bin/python3',
      ['-I', '-S', fileURLToPath(new URL('./helper_test.py', import.meta.url))],
      { timeout: 10000, maxBuffer: 8192 },
    );
    expect(stdout).toContain('helper regression checks passed');
  });
});
