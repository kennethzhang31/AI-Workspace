import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SupervisorError } from './systemd.js';

export async function privateDirectory(directory: string, create = false): Promise<void> {
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    (await realpath(directory)) !== directory
  )
    throw new SupervisorError();
}

export async function readPrivateJson(directory: string, name: string): Promise<unknown | null> {
  await privateDirectory(directory);
  const filename = join(directory, name);
  let handle: FileHandle | undefined;
  try {
    handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 64 * 1024
    )
      throw new SupervisorError();
    const raw = await handle.readFile();
    if (raw.length > 64 * 1024) throw new SupervisorError();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new SupervisorError();
  } finally {
    await handle?.close();
  }
}

export async function writePrivateJson(filename: string, value: unknown): Promise<void> {
  await privateDirectory(dirname(filename));
  const data = JSON.stringify(value);
  if (data === undefined || Buffer.byteLength(data) > 64 * 1024) throw new SupervisorError();
  const temporary = join(dirname(filename), `.aiws-${randomUUID()}.tmp`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    // Hardlink publication is atomic and exclusive: polling never sees partial JSON.
    await link(temporary, filename);
    const parent = await open(
      dirname(filename),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      // Persist publication before callers may dispatch or hand authority to a runner.
      await parent.sync();
      await unlink(temporary);
      await parent.sync();
    } finally {
      await parent.close();
    }
  } catch {
    throw new SupervisorError();
  } finally {
    await handle?.close();
    await unlink(temporary).catch(() => {});
  }
}
