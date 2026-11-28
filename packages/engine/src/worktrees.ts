import { execFile, spawn } from 'node:child_process';
import { mkdir, readlink, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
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
/**
 * Engine-made commits and merges: no repository hooks, no signing prompt, and a fixed identity,
 * so integrating work never runs code from the repository or waits on the person.
 */
const QUIET = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'user.name=ai-workspace',
  '-c',
  'user.email=ai-workspace@localhost',
];
const CHECK_TIMEOUT_MS = 10 * 60_000;
const CHECK_OUTPUT_CHARS = 4000;
const SETUP_TIMEOUT_MS = 5 * 60_000;
async function git(cwd: string, args: string[], maxBuffer = 1024 * 1024) {
  const { stdout } = await exec('git', ['-C', cwd, ...args], {
    env: environment(),
    timeout: 30_000,
    killSignal: 'SIGKILL',
    maxBuffer,
  });
  return stdout;
}
/** Runs one process to its end; a non-zero exit or a signal rejects with its stderr. */
function finish(child: ReturnType<typeof spawn>, label: string) {
  return new Promise<void>((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-2000);
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`${label} failed: ${stderr.trim() || code}`)),
    );
  });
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
 * One shell command with no input in its own process group, killed whole on timeout or abort;
 * only the tail of its output is kept. Never throws.
 */
function shell(cwd: string, command: string, timeoutMs: number, signal?: AbortSignal) {
  return new Promise<{
    passed: boolean;
    output: string;
    timedOut: boolean;
    cancelled: boolean;
    code: number | null;
  }>((resolve) => {
    let output = '';
    let timedOut = false;
    const child = spawn('sh', ['-c', command], {
      cwd,
      env: environment(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* Already gone. */
      }
    };
    const keep = (chunk: Buffer) => {
      output = `${output}${chunk.toString('utf8')}`.slice(-CHECK_OUTPUT_CHARS * 2);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const stop = () => kill();
    if (signal?.aborted) kill();
    signal?.addEventListener('abort', stop, { once: true });
    let finished = false;
    const end = (code: number | null, extra = '') => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve({
        passed: code === 0 && !timedOut && !signal?.aborted,
        output: `${output}${extra}`.slice(-CHECK_OUTPUT_CHARS),
        timedOut,
        cancelled: !!signal?.aborted,
        code,
      });
    };
    child.on('error', (error) => end(null, `\n${error.message}`));
    // A process the command left running can hold the pipes open long after the shell
    // exits, so the exit decides, with a short grace for the last output.
    child.on('exit', (code) => {
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        end(code);
      }, 250).unref?.();
    });
    child.on('close', (code) => end(code));
  });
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
    /** A worktree on a new branch from the project's HEAD, or from `from` when given. */
    async create(
      sessionId: string,
      directory: string | null,
      from?: string,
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
          git(repository.toplevel, [
            'worktree',
            'add',
            '-b',
            branch,
            target,
            from ?? repository.head,
          ]),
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
        baseRevision: from ?? repository.head,
      };
    },
    /** The full commit a revision names in the project's repository, or null. */
    async resolve(directory: string, revision: string) {
      try {
        const repository = await this.repository(directory);
        if (!repository) return null;
        return (
          await git(repository.toplevel, ['rev-parse', '--verify', `${revision}^{commit}`])
        ).trim();
      } catch {
        return null;
      }
    },
    /**
     * The project's folder inside its repository ('' when it is the top level), the same prefix
     * `create` applies to a worker's working directory.
     */
    async subdirectory(directory: string) {
      const repository = await this.repository(directory);
      if (!repository) return '';
      const prefix = relative(repository.toplevel, await realpath(directory));
      return prefix && !prefix.startsWith('..') && !isAbsolute(prefix) ? prefix : '';
    },
    /**
     * Points `ref` at a commit, so it stays reachable after the branch that held it is deleted.
     * Used for eval bases only, under refs/ai-workspace/evals/, never under refs/heads.
     */
    async pin(directory: string, ref: string, revision: string) {
      if (!ref.startsWith('refs/ai-workspace/'))
        throw new WorkspaceError(400, 'Only refs under refs/ai-workspace/ can be pinned');
      const repository = await this.repository(directory);
      if (!repository) throw new WorkspaceError(400, 'The project is not in a Git repository');
      try {
        await git(repository.toplevel, ['update-ref', ref, `${revision}^{commit}`]);
      } catch {
        throw new WorkspaceError(409, 'The base commit is gone from the repository');
      }
    },
    /** Removes a pin made by `pin`; a missing ref is not an error. */
    async unpin(directory: string, ref: string) {
      if (!ref.startsWith('refs/ai-workspace/')) return;
      const repository = await this.repository(directory);
      if (repository) await git(repository.toplevel, ['update-ref', '-d', ref]).catch(() => {});
    },
    /**
     * Marks untracked files intent-to-add, so a diff from the base shows their content too.
     * For a standalone eval copy only: it writes that copy's index.
     */
    async trackNew(worktree: Omit<AgentWorktree, 'status'>) {
      await git(await top(worktree.path), ['add', '-A', '-N']);
    },
    /**
     * Records the copy's state as the base to grade from: everything not ignored, as a tree
     * (nothing is committed). Run it after the setup command, so what setup wrote is not
     * counted as the agent's change. For a standalone eval copy only: it writes that copy's index.
     */
    async markBase(worktree: Omit<AgentWorktree, 'status'>) {
      const toplevel = await top(worktree.path);
      await git(toplevel, ['add', '-A']);
      return (await git(toplevel, ['write-tree'])).trim();
    },
    /**
     * Refuses a standalone copy whose repository is not its own: a `.git` file or directory the
     * trial replaced with a pointer at another repository would send every later git command
     * (and the diff the grade reads) there. Throws unless git's directory and top level resolve
     * inside `root`.
     */
    async confine(worktree: Omit<AgentWorktree, 'status'>, root: string) {
      const inside = async (path: string) => {
        const from = relative(await realpath(root), await realpath(path));
        return !from.startsWith('..') && !isAbsolute(from);
      };
      let gitDir: string | undefined;
      let toplevel: string | undefined;
      try {
        [gitDir, toplevel] = (
          await git(worktree.path, ['rev-parse', '--absolute-git-dir', '--show-toplevel'])
        )
          .trim()
          .split('\n');
      } catch {
        throw new WorkspaceError(409, 'The trial copy is no longer a Git repository');
      }
      if (!gitDir || !toplevel || !(await inside(gitDir)) || !(await inside(toplevel)))
        throw new WorkspaceError(409, 'The trial copy points at a repository outside itself');
    },
    /**
     * Tracked symbolic links in a standalone copy that lead outside `root` (the copy), as the
     * link's path and target. A link the archive carried, or one the agent made, can read or
     * write the project through it.
     */
    async escapingLinks(worktree: Omit<AgentWorktree, 'status'>, root: string) {
      const toplevel = await top(worktree.path);
      const listed = await git(toplevel, ['ls-files', '-s', '-z'], 16 * 1024 * 1024);
      const base = await realpath(root);
      const found: string[] = [];
      for (const entry of listed.split('\0')) {
        const match = /^120000 [0-9a-f]+ \d\t(.+)$/.exec(entry);
        if (!match?.[1]) continue;
        const link = join(toplevel, match[1]);
        try {
          const target = resolve(dirname(link), await readlink(link));
          const real = await realpath(target).catch(() => target);
          for (const path of [target, real]) {
            const from = relative(base, path);
            if (from.startsWith('..') || isAbsolute(from)) {
              found.push(`${match[1]} -> ${target}`);
              break;
            }
          }
        } catch {
          /* The link is gone. */
        }
      }
      return found;
    },
    /**
     * A standalone repository for one eval trial: the files of `revision` (read with `git
     * archive`, so nothing is checked out in the project) in a new directory with its own
     * `git init` and one root commit. It shares no object store, branch, remote or reflog with
     * the project, which a `git worktree add` would. Files marked export-ignore are left out
     * and submodules are empty, as `git archive` does. A project attached to a repository
     * subdirectory works in the same subdirectory of the copy.
     */
    async standalone(
      directory: string,
      revision: string,
      target: string,
      subdirectory = '',
    ): Promise<Omit<AgentWorktree, 'status'> & { root: string }> {
      const repository = await this.repository(directory);
      if (!repository) throw new WorkspaceError(400, 'The project is not in a Git repository');
      await rm(target, { recursive: true, force: true });
      await mkdir(target, { recursive: true, mode: 0o700 });
      try {
        const archive = spawn(
          'git',
          ['-C', repository.toplevel, 'archive', '--format=tar', revision],
          { env: environment(), stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const unpack = spawn('tar', ['-x', '-C', target], { stdio: ['pipe', 'ignore', 'pipe'] });
        archive.stdout?.pipe(unpack.stdin as NodeJS.WritableStream);
        await Promise.all([finish(archive, 'git archive'), finish(unpack, 'tar')]);
        await git(target, [...QUIET, 'init', '-q', '-b', 'main']);
        await git(target, ['add', '-A', '-f']);
        await git(target, [
          ...QUIET,
          'commit',
          '-q',
          '--no-verify',
          '--allow-empty',
          '-m',
          'Eval base',
        ]);
      } catch (error) {
        await rm(target, { recursive: true, force: true });
        throw new WorkspaceError(
          409,
          `Could not build the clean copy: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
      return {
        root: target,
        path: subdirectory ? join(target, subdirectory) : target,
        branch: 'main',
        baseRevision: (await git(target, ['rev-parse', 'HEAD'])).trim(),
      };
    },
    async head(worktree: Omit<AgentWorktree, 'status'>) {
      return (await git(worktree.path, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    },
    /**
     * Whether `ancestor` is reachable from `descendant` in the repository at `repo`. Read-only:
     * nothing is checked out or written. Git answers 1 for "no"; any other failure (an unknown
     * commit, not a repository) throws.
     */
    async isAncestor(repo: string, ancestor: string, descendant: string) {
      try {
        await git(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
        return true;
      } catch (error) {
        if ((error as { code?: unknown }).code === 1) return false;
        throw error;
      }
    },
    /**
     * Commits everything in the worktree, concluding a merge in progress; returns HEAD. Nothing
     * is committed when there is nothing to commit.
     */
    async commitAll(worktree: Omit<AgentWorktree, 'status'>, message: string) {
      const toplevel = await top(worktree.path);
      await git(toplevel, ['add', '-A']);
      const merging = await git(toplevel, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(
        () => '',
      );
      const staged = await git(toplevel, ['diff', '--cached', '--quiet']).then(
        () => false,
        () => true,
      );
      if (staged || merging.trim())
        await git(toplevel, [...QUIET, 'commit', '--no-verify', '-q', '-m', message]);
      return this.head(worktree);
    },
    /**
     * Merges `branch` into the worktree. With `commit`, a conflict is aborted and reported;
     * without, the merge is left in progress, conflict markers and all, for a worker to finish.
     */
    async merge(
      worktree: Omit<AgentWorktree, 'status'>,
      branch: string,
      options: { message: string; commit: boolean },
    ): Promise<{ conflicts: string[] }> {
      const toplevel = await top(worktree.path);
      try {
        await git(toplevel, [
          ...QUIET,
          'merge',
          '--no-ff',
          '--no-verify',
          ...(options.commit ? ['-m', options.message] : ['--no-commit']),
          branch,
        ]);
        return { conflicts: [] };
      } catch (error) {
        const conflicts = (await git(toplevel, ['diff', '--name-only', '-z', '--diff-filter=U']))
          .split('\0')
          .filter(Boolean);
        if (!conflicts.length) throw error;
        if (options.commit) await git(toplevel, ['merge', '--abort']);
        return { conflicts };
      }
    },
    /** Moves the worktree's branch back to `revision`, dropping a failed merge. */
    async reset(worktree: Omit<AgentWorktree, 'status'>, revision: string) {
      await git(await top(worktree.path), ['reset', '-q', '--hard', revision]);
    },
    /**
     * Runs a check command in the worktree with a time limit (its process group is killed on
     * timeout or when `signal` aborts); returns whether it passed and the tail of its output.
     */
    async run(
      worktree: Omit<AgentWorktree, 'status'>,
      command: string,
      options: { signal?: AbortSignal; timeoutMs?: number } = {},
    ) {
      const result = await shell(
        worktree.path,
        command,
        options.timeoutMs ?? CHECK_TIMEOUT_MS,
        options.signal,
      );
      if (result.passed) return { passed: true, output: result.output };
      return {
        passed: false,
        output: result.timedOut
          ? `${result.output}\n(stopped after ${(options.timeoutMs ?? CHECK_TIMEOUT_MS) / 60_000} minutes)`
          : result.output || String(result.cancelled ? 'stopped' : (result.code ?? 'failed')),
      };
    },
    /**
     * Runs the person's setup command in a new worktree: a non-interactive shell with no input,
     * its own process group (killed whole on timeout or abort), and only the tail of its output
     * kept. Never throws; `cancelled` says the signal stopped it.
     */
    setup(
      worktree: Omit<AgentWorktree, 'status'>,
      command: string,
      options: { signal?: AbortSignal; timeoutMs?: number } = {},
    ) {
      return shell(worktree.path, command, options.timeoutMs ?? SETUP_TIMEOUT_MS, options.signal);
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
    /** The checked-out branch (null when detached) and HEAD; throws when it is not a work tree. */
    async inspect(worktree: Omit<AgentWorktree, 'status'>) {
      const toplevel = await top(worktree.path);
      const [branch, head] = await Promise.all([
        git(toplevel, ['symbolic-ref', '-q', '--short', 'HEAD']).catch(() => ''),
        git(toplevel, ['rev-parse', '--verify', 'HEAD^{commit}']),
      ]);
      return { branch: branch.trim() || null, head: head.trim() };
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
    /** Whether the worktree has uncommitted or untracked changes; false when its directory is gone. */
    async dirty(worktree: Omit<AgentWorktree, 'status'>) {
      const toplevel = await top(worktree.path).catch(() => null);
      if (!toplevel) return false;
      // Submodules are checked too: `.gitmodules` can hide their changes from a plain status.
      const status = await git(toplevel, [
        'status',
        '--porcelain',
        '--ignore-submodules=none',
        '--untracked-files=normal',
      ]);
      return status.trim().length > 0;
    },
    /** Removes the worktree directory; its branch is kept. Dirty work needs `force`. */
    async discard(worktree: AgentWorktree, force: boolean) {
      const toplevel = await top(worktree.path).catch(() => null);
      if (!toplevel) return;
      if (!force && (await this.dirty(worktree)))
        throw new WorkspaceError(
          409,
          'The worktree has uncommitted changes; confirm to discard them',
        );
      const shared = await common(toplevel);
      // The clean check above is the safety. Git refuses a plain remove of any worktree that has a
      // submodule, even a clean one, so the removal itself is always forced.
      try {
        await serial(shared, () =>
          git(dirname(shared), ['worktree', 'remove', '--force', toplevel]),
        );
      } catch (error) {
        const detail = (error as { stderr?: string }).stderr?.trim().split('\n').at(-1);
        throw new WorkspaceError(
          409,
          `Could not remove the worktree${detail ? `: ${detail}` : ''}`,
        );
      }
    },
  };
}
export type Worktrees = ReturnType<typeof createWorktrees>;
