import { execFile } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { type AgentDiff, type AgentWorktree, WorkspaceError } from '@ai-workspace/shared';

const exec = promisify(execFile);
const DIFF_BYTES = 512 * 1024;

function environment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const [key, value] of Object.entries(process.env))
    if (!key.startsWith('AI_WORKSPACE_') && !key.startsWith('GIT_')) env[key] = value;
  return env;
}
async function git(cwd: string, args: string[], maxBuffer = 1024 * 1024) {
  const { stdout } = await exec('git', ['-C', cwd, ...args], {
    env: environment(),
    timeout: 30_000,
    killSignal: 'SIGKILL',
    maxBuffer,
  });
  return stdout;
}
function quote(value: string) {
  return /^[\w./@:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}
function bound(value: string) {
  if (Buffer.byteLength(value) <= DIFF_BYTES) return { text: value, truncated: false };
  return {
    text: Buffer.from(value).subarray(0, DIFF_BYTES).toString('utf8').replace(/�$/u, ''),
    truncated: true,
  };
}

/**
 * Managed per-session worktrees on branch `ai/<short-session-id>`, kept under the app data
 * directory. The engine never merges, pushes or removes one without an explicit discard.
 */
export function createWorktrees(root: string) {
  const top = async (path: string) => (await git(path, ['rev-parse', '--show-toplevel'])).trim();
  const common = async (path: string) =>
    (await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  /** Worktree adds and removes on one repository contend for `.git/worktrees` and ref locks. */
  const queues = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const result = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const settled = result.catch(() => undefined);
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return result;
  };
  return {
    /** The repository a project directory belongs to, or null when it is not in a Git work tree. */
    async repository(directory: string | null) {
      if (!directory) return null;
      try {
        const toplevel = await top(directory);
        const head = (await git(directory, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
        return { toplevel, head };
      } catch {
        return null;
      }
    },
    async create(
      sessionId: string,
      directory: string | null,
    ): Promise<Omit<AgentWorktree, 'status'>> {
      const repository = await this.repository(directory);
      if (!directory || !repository)
        throw new WorkspaceError(
          400,
          'Worktrees need a project directory inside a Git repository with at least one commit',
        );
      const branch = `ai/${sessionId.slice(0, 8)}`;
      const target = join(root, sessionId);
      await mkdir(root, { recursive: true, mode: 0o700 });
      try {
        await serial(await common(repository.toplevel), () =>
          git(repository.toplevel, ['worktree', 'add', '-b', branch, target, repository.head]),
        );
      } catch (error) {
        const detail = (error as { stderr?: string }).stderr?.trim().split('\n').at(-1);
        throw new WorkspaceError(
          409,
          `Could not create the worktree${detail ? `: ${detail}` : ''}`,
        );
      }
      // A project attached to a repository subdirectory works in the same subdirectory.
      const prefix = relative(repository.toplevel, await realpath(directory));
      return {
        path:
          prefix && !prefix.startsWith('..') && !isAbsolute(prefix) ? join(target, prefix) : target,
        branch,
        baseRevision: repository.head,
      };
    },
    async diff(
      worktree: AgentWorktree,
      project: { directory: string | null; title: string },
    ): Promise<AgentDiff> {
      const base = {
        branch: worktree.branch,
        baseRevision: worktree.baseRevision,
        worktreePath: worktree.path,
        status: worktree.status,
      };
      if (worktree.status === 'discarded')
        return { ...base, stat: '', diff: '', untracked: [], truncated: false, mergeCommands: [] };
      const toplevel = await top(worktree.path);
      const [stat, diff, untracked, dirty] = await Promise.all([
        git(toplevel, ['diff', '--stat', worktree.baseRevision]),
        git(
          toplevel,
          ['diff', '--no-color', '--no-ext-diff', worktree.baseRevision],
          16 * 1024 * 1024,
        ),
        git(toplevel, ['ls-files', '--others', '--exclude-standard', '-z']),
        git(toplevel, ['status', '--porcelain']),
      ]);
      const repository = project.directory ? await this.repository(project.directory) : null;
      const message = `${project.title} (${worktree.branch})`;
      const mergeCommands = [
        ...(dirty.trim()
          ? [
              `git -C ${quote(toplevel)} add -A && git -C ${quote(toplevel)} commit -m ${quote(message)}`,
            ]
          : []),
        `git -C ${quote(repository?.toplevel ?? project.directory ?? '.')} merge --no-ff ${quote(worktree.branch)}`,
      ];
      const bounded = bound(diff);
      return {
        ...base,
        stat: stat.trim(),
        diff: bounded.text,
        untracked: untracked.split('\0').filter(Boolean).slice(0, 500),
        truncated: bounded.truncated,
        mergeCommands,
      };
    },
    /** Short `git diff --stat` for task results; empty when nothing changed. */
    async stat(worktree: AgentWorktree) {
      if (worktree.status === 'discarded') return '';
      try {
        const toplevel = await top(worktree.path);
        const [stat, untracked] = await Promise.all([
          git(toplevel, ['diff', '--shortstat', worktree.baseRevision]),
          git(toplevel, ['ls-files', '--others', '--exclude-standard', '-z']),
        ]);
        const added = untracked.split('\0').filter(Boolean).length;
        return [stat.trim(), added ? `${added} untracked file${added === 1 ? '' : 's'}` : '']
          .filter(Boolean)
          .join('; ');
      } catch {
        return 'unavailable';
      }
    },
    /** Paths changed since the base revision, including untracked files; empty when unknown. */
    async changedFiles(worktree: AgentWorktree): Promise<string[]> {
      if (worktree.status === 'discarded') return [];
      try {
        const toplevel = await top(worktree.path);
        const [tracked, untracked] = await Promise.all([
          git(toplevel, ['diff', '--name-only', '-z', worktree.baseRevision]),
          git(toplevel, ['ls-files', '--others', '--exclude-standard', '-z']),
        ]);
        return [...new Set([...tracked.split('\0'), ...untracked.split('\0')].filter(Boolean))];
      } catch {
        return [];
      }
    },
    /** Removes the worktree directory; its branch is kept. Dirty work needs `force`. */
    async discard(worktree: AgentWorktree, force: boolean) {
      const toplevel = await top(worktree.path).catch(() => null);
      if (!toplevel) return;
      if (!force && (await git(toplevel, ['status', '--porcelain'])).trim())
        throw new WorkspaceError(
          409,
          'The worktree has uncommitted changes; confirm to discard them',
        );
      const shared = await common(toplevel);
      await serial(shared, () =>
        git(dirname(shared), ['worktree', 'remove', ...(force ? ['--force'] : []), toplevel]),
      );
    },
  };
}
export type Worktrees = ReturnType<typeof createWorktrees>;
