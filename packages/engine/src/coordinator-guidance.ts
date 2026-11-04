import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  COORDINATOR_GUIDANCE_BYTES,
  type CoordinatorGuidanceState,
  coordinatorGuidanceInput,
  cutText,
  WorkspaceError,
} from '@ai-workspace/shared';

/**
 * The person's standing guidance for every coordinator: one plain Markdown file, `coordinator.md`,
 * next to the agent library (not inside it, so nothing treats it as a worker). It holds no
 * runtime or model. Reads never throw and never block a session; saves are atomic.
 */
export function createCoordinatorGuidance(path: string) {
  /** Read fresh every time, so a hand edit applies to the next session without a restart. */
  function read(): CoordinatorGuidanceState {
    const empty = { body: '', exists: false, limit: COORDINATOR_GUIDANCE_BYTES };
    try {
      const info = lstatSync(path);
      if (!info.isFile())
        return {
          ...empty,
          exists: true,
          problem: 'coordinator.md must be a regular file, not a link',
        };
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        // Only a little over the limit is looked at, whatever size the file has grown to.
        const buffer = Buffer.alloc(COORDINATOR_GUIDANCE_BYTES + 4);
        const count = readSync(fd, buffer, 0, buffer.length, 0);
        const text = buffer.subarray(0, count).toString('utf8');
        if (text.includes('\0'))
          return { ...empty, exists: true, problem: 'coordinator.md is not a text file' };
        const bounded = count > COORDINATOR_GUIDANCE_BYTES;
        return {
          body: bounded
            ? cutText(text, Number.POSITIVE_INFINITY, COORDINATOR_GUIDANCE_BYTES).replace(
                /\uFFFD$/,
                '',
              )
            : text,
          exists: true,
          limit: COORDINATOR_GUIDANCE_BYTES,
          problem: bounded
            ? `coordinator.md is longer than ${COORDINATOR_GUIDANCE_BYTES / 1024} KB; only the first ${COORDINATOR_GUIDANCE_BYTES / 1024} KB is used`
            : null,
        };
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...empty, problem: null };
      return { ...empty, problem: 'coordinator.md could not be read' };
    }
  }

  /** Validates, then writes atomically with owner-only permissions, as agent files are. */
  function save(input: unknown): CoordinatorGuidanceState {
    const parsed = coordinatorGuidanceInput.safeParse(input);
    if (!parsed.success) {
      // Say what is wrong instead of the generic "Invalid request".
      const message = parsed.error.issues[0]?.message ?? 'Invalid request';
      throw new WorkspaceError(message.includes('limited to') ? 413 : 400, message);
    }
    const { body } = parsed.data;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = join(dirname(path), `.coordinator.${randomBytes(6).toString('hex')}.tmp`);
    const fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      try {
        // A write can be partial, so write until every byte is out, or fail.
        const bytes = Buffer.from(body, 'utf8');
        for (let done = 0; done < bytes.length; ) {
          const count = writeSync(fd, bytes, done);
          if (count <= 0) throw new Error('The guidance could not be written');
          done += count;
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
    } catch (error) {
      // Whatever failed, no temporary file is left behind.
      try {
        unlinkSync(temporary);
      } catch {
        /* Already gone. */
      }
      throw error;
    }
    return read();
  }

  return { path, read, save };
}
export type CoordinatorGuidanceFile = ReturnType<typeof createCoordinatorGuidance>;
