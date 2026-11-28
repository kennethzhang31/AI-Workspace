import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, posix, relative, sep } from 'node:path';
import {
  runtimeName,
  SKILL_ERROR_CODE,
  SKILL_LIMITS,
  SKILL_NAME_PATTERN,
  type SkillDetail,
  type SkillMetadata,
  type SkillSelectionInput,
  WorkspaceError,
} from '@ai-workspace/shared';
import { splitFrontmatter } from './agents.js';

/** Where skills are looked for: injectable so tests never read the real home directory. */
export interface SkillEnvironment {
  home: string;
  env: NodeJS.ProcessEnv;
}
export const defaultSkillEnvironment = (): SkillEnvironment => ({
  home: homedir(),
  env: process.env,
});

/**
 * Work one scan may do in total. A scan that reaches a budget stops and says so in one summary
 * row, so a huge or hostile folder cannot hold the engine.
 */
export const SCAN_BUDGET = { bytes: 128 * 1024 * 1024, entries: 20_000 } as const;
/** Installations read at once; enough to hide disk latency without flooding the threadpool. */
const SCAN_CONCURRENCY = 16;

type Runtime = SkillMetadata['runtime'];
type Scope = SkillMetadata['scope'];

interface Root {
  runtime: Runtime;
  scope: Scope;
  dir: string;
}

/**
 * The folders each runtime reads skills from. Codex was checked with `codex app-server`
 * `skills/list` (0.164.0): it reads `$HOME/.agents/skills`, `$CODEX_HOME/skills` (default
 * `~/.codex`), and `<project>/.agents/skills` and `<project>/.codex/skills`. Claude Code reads
 * `$CLAUDE_CONFIG_DIR/skills` (default `~/.claude`) and `<project>/.claude/skills`. OpenCode
 * reads `~/.agents/skills`, `$XDG_CONFIG_HOME/opencode/skills` (default `~/.config/opencode`),
 * `<project>/.agents/skills` and `<project>/.opencode/skills`; this application injects the one
 * picked skill into the turn itself.
 */
export function skillRoots(environment: SkillEnvironment, projectDirectory: string | null): Root[] {
  const claudeHome = claudeHomeOf(environment);
  const codexHome = codexHomeOf(environment);
  const roots: Root[] = [
    { runtime: 'claude', scope: 'personal', dir: join(claudeHome, 'skills') },
    { runtime: 'codex', scope: 'personal', dir: join(environment.home, '.agents', 'skills') },
    { runtime: 'codex', scope: 'personal', dir: join(codexHome, 'skills') },
    { runtime: 'opencode', scope: 'personal', dir: join(environment.home, '.agents', 'skills') },
    { runtime: 'opencode', scope: 'personal', dir: join(openCodeHomeOf(environment), 'skills') },
  ];
  if (projectDirectory)
    roots.push(
      { runtime: 'claude', scope: 'project', dir: join(projectDirectory, '.claude', 'skills') },
      { runtime: 'codex', scope: 'project', dir: join(projectDirectory, '.agents', 'skills') },
      { runtime: 'codex', scope: 'project', dir: join(projectDirectory, '.codex', 'skills') },
      { runtime: 'opencode', scope: 'project', dir: join(projectDirectory, '.agents', 'skills') },
      { runtime: 'opencode', scope: 'project', dir: join(projectDirectory, '.opencode', 'skills') },
    );
  return roots;
}
const claudeHomeOf = (environment: SkillEnvironment) =>
  environment.env.CLAUDE_CONFIG_DIR || join(environment.home, '.claude');
const codexHomeOf = (environment: SkillEnvironment) =>
  environment.env.CODEX_HOME || join(environment.home, '.codex');
const openCodeHomeOf = (environment: SkillEnvironment) =>
  join(environment.env.XDG_CONFIG_HOME || join(environment.home, '.config'), 'opencode');

const sha256 = (...parts: string[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
};
const reason = (failure: unknown) =>
  failure instanceof Error
    ? failure.message.split('\n')[0] || 'Could not read this skill'
    : 'Could not read this skill';
const realpathOr = async (path: string) => {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
};

/** Thrown when a scan runs out of budget; ends the whole scan, not just one package. */
class ScanBudgetError extends Error {}
class Budget {
  bytes = 0;
  entries = 0;
  constructor(private readonly limits: { bytes: number; entries: number } = SCAN_BUDGET) {}
  spendBytes(count: number) {
    this.bytes += count;
    if (this.bytes > this.limits.bytes) throw new ScanBudgetError('budget');
  }
  spendEntry() {
    this.entries += 1;
    if (this.entries > this.limits.entries) throw new ScanBudgetError('budget');
  }
}

/** Reads a regular file without following a link at its last component. */
async function readRegularFile(path: string, limit: number, budget: Budget): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error(`${basename(path)} must be a regular file`);
  if (info.size > limit) throw new Error(`${basename(path)} is larger than ${limit / 1024} KB`);
  budget.spendBytes(info.size);
  // The flag refuses a link at the last component, so the file read is the one lstat checked.
  const bytes = await readFile(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  if (bytes.length > limit) throw new Error(`${basename(path)} is larger than ${limit / 1024} KB`);
  return bytes;
}

interface PackageRecord {
  path: string;
  kind: 'file' | 'link';
  bytes: Buffer;
}

/**
 * Every entry under an installation, sorted. Directories count toward the entry cap too.
 * Symlinks are recorded by their target string and never followed, so a package cannot pull in
 * files from outside itself.
 */
async function readPackage(dir: string, budget: Budget): Promise<PackageRecord[]> {
  const records: PackageRecord[] = [];
  let entries = 0;
  let total = 0;
  const walk = async (relDir: string) => {
    for (const name of (await readdir(join(dir, relDir))).sort()) {
      const rel = relDir ? posix.join(relDir, name) : name;
      const abs = join(dir, rel);
      const info = await lstat(abs);
      budget.spendEntry();
      entries += 1;
      if (entries > SKILL_LIMITS.packageFiles)
        throw new Error(
          `The skill folder has more than ${SKILL_LIMITS.packageFiles} files or folders`,
        );
      if (info.isDirectory()) {
        await walk(rel);
      } else if (info.isSymbolicLink()) {
        records.push({ path: rel, kind: 'link', bytes: Buffer.from(await readlink(abs)) });
      } else if (info.isFile()) {
        const bytes = await readRegularFile(abs, SKILL_LIMITS.fileBytes, budget);
        total += bytes.length;
        if (total > SKILL_LIMITS.packageBytes)
          throw new Error(
            `The skill folder is larger than ${SKILL_LIMITS.packageBytes / 1048576} MB`,
          );
        records.push({ path: rel, kind: 'file', bytes });
      } else {
        throw new Error(`${rel} is not a regular file or link`);
      }
    }
  };
  await walk('');
  return records;
}

/** SHA-256 over the sorted package: each entry's relative path, kind, length and bytes. */
function hashPackage(records: PackageRecord[]): string {
  const hash = createHash('sha256');
  for (const record of records) {
    hash.update(`${record.path}\0${record.kind}\0${record.bytes.length}\0`);
    hash.update(record.bytes);
  }
  return hash.digest('hex');
}

type Parsed =
  | { ok: true; name: string; description: string }
  | { ok: false; name: string; error: string };

/**
 * Frontmatter needs a name and a description; other keys are tolerated. Claude Code's own
 * `user-invocable: false` keeps a skill out of `/`, so it is listed but not selectable.
 */
export function parseSkillFile(
  text: string,
  fallbackName: string,
  runtime: Runtime = 'claude',
): Parsed {
  const split = splitFrontmatter(text);
  if (!split.ok) return { ok: false, name: fallbackName, error: split.error };
  const data = split.data;
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return { ok: false, name: fallbackName, error: 'The frontmatter must be key: value pairs' };
  const fields = data as Record<string, unknown>;
  const name = typeof fields.name === 'string' ? fields.name.trim() : '';
  const description = typeof fields.description === 'string' ? fields.description.trim() : '';
  if (!name) return { ok: false, name: fallbackName, error: 'Missing name in the frontmatter' };
  if (name.length > SKILL_LIMITS.nameChars || !SKILL_NAME_PATTERN.test(name))
    return {
      ok: false,
      name: fallbackName,
      error: `The name must use letters, numbers, dots, dashes or underscores (up to ${SKILL_LIMITS.nameChars} characters)`,
    };
  if (!description) return { ok: false, name, error: 'Missing description in the frontmatter' };
  if (description.length > SKILL_LIMITS.descriptionChars)
    return {
      ok: false,
      name,
      error: `The description is longer than ${SKILL_LIMITS.descriptionChars} characters`,
    };
  if (
    runtime === 'claude' &&
    (fields['user-invocable'] === false || fields['user-invocable'] === 'false')
  )
    return {
      ok: false,
      name,
      error: 'Not selectable here: user-invocable is false, so Claude Code does not run it with /',
    };
  return { ok: true, name, description };
}

/** Metadata for one listed skill. */
export type SkillEntry = SkillMetadata;

/**
 * Lists the installations the runtimes would see. Passive: it only reads files, never runs a
 * runtime, a script or the network. Asynchronous, so a scan never blocks the event loop.
 */
export async function scanSkills(options: {
  environment: SkillEnvironment;
  projectDirectory: string | null;
  /** Tests lower the budget to reach it; the engine uses SCAN_BUDGET. */
  budget?: { bytes: number; entries: number };
}): Promise<SkillEntry[]> {
  const { environment, projectDirectory } = options;
  const entries: SkillEntry[] = [];
  /** Listed for ambiguity only, never returned. */
  const hidden: SkillEntry[] = [];
  const seen = new Set<string>();
  const budget = new Budget(options.budget);
  const pluginRoots = await Promise.all(
    [join(claudeHomeOf(environment), 'plugins'), join(codexHomeOf(environment), 'plugins')].map(
      realpathOr,
    ),
  );
  try {
    for (const root of skillRoots(environment, projectDirectory)) {
      let names: string[];
      try {
        if (!(await stat(root.dir)).isDirectory()) continue;
        names = (await readdir(root.dir)).sort();
      } catch {
        continue; // A missing root is normal.
      }
      // Deciding which folders are installations is cheap and stays in order; reading their
      // contents runs a few at a time, so the scan is not one disk round trip after another.
      const candidates: { dir: string; id: string }[] = [];
      for (const name of names) {
        // Dot-directories are not listed: `.system` is the runtime's own. Claude Code loads its
        // dot-folders too, though, so one can shadow a name; those are counted for ambiguity only.
        if (name.startsWith('.')) {
          if (root.runtime === 'claude')
            hidden.push(...(await hiddenClaudeEntry(root, join(root.dir, name))));
          continue;
        }
        const dir = join(root.dir, name);
        let real: string;
        try {
          // A root-level link is followed; the SKILL.md inside it is checked when it is read.
          real = await realpath(dir);
          if (!(await stat(real)).isDirectory()) continue;
          await lstat(join(dir, 'SKILL.md'));
        } catch {
          continue; // Not an installation.
        }
        if (pluginRoots.some((plugins) => real === plugins || real.startsWith(plugins + sep)))
          continue;
        const key = `${root.runtime}\0${real}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // The per-root cap: the first installations are listed, then one summary row says more exist.
        if (candidates.length === SKILL_LIMITS.installationsPerRoot) {
          entries.push(
            summaryEntry(
              root,
              `More than ${SKILL_LIMITS.installationsPerRoot} skills in this folder; the rest are not listed`,
            ),
          );
          break;
        }
        // Personal skills are identified by where they really are; project skills by their place
        // in the project, so the same skill keeps its ID in a session's worktree copy.
        const id =
          root.scope === 'personal'
            ? sha256(`${root.runtime}|personal|${real}`)
            : sha256(
                `${root.runtime}|project|${posix.normalize(
                  relative(projectDirectory ?? '', dir)
                    .split(sep)
                    .join('/'),
                )}`,
              );
        candidates.push({ dir, id });
      }
      for (let index = 0; index < candidates.length; index += SCAN_CONCURRENCY) {
        const chunk = candidates.slice(index, index + SCAN_CONCURRENCY);
        entries.push(
          ...(await Promise.all(
            chunk.map((item) => scanInstallation(root, item.dir, item.id, budget)),
          )),
        );
      }
    }
  } catch (failure) {
    if (!(failure instanceof ScanBudgetError)) throw failure;
    // The budget ran out: what was read is kept, and the scan says it stopped.
    entries.push({
      ...summaryEntry(
        { runtime: 'claude', scope: 'personal', dir: 'scan' },
        'The scan stopped early: this folder is too large to list in full',
      ),
      id: sha256('budget'),
      name: 'More skills',
      runtime: 'claude',
    });
  }
  // Ambiguity is judged over everything Claude Code could run; only the visible rows are returned.
  return markAmbiguous([...entries, ...hidden]).slice(0, entries.length);
}

/** A dot-folder Claude Code would load, reduced to its name. Not listed, so nothing else is read. */
async function hiddenClaudeEntry(root: Root, dir: string): Promise<SkillEntry[]> {
  try {
    const text = (
      await readRegularFile(join(dir, 'SKILL.md'), SKILL_LIMITS.fileBytes, new Budget())
    ).toString('utf8');
    const parsed = parseSkillFile(text, basename(dir), root.runtime);
    return [
      {
        id: sha256('hidden', dir),
        name: parsed.name,
        description: '',
        runtime: root.runtime,
        scope: root.scope,
        path: join(dir, 'SKILL.md'),
        contentHash: sha256('hidden', dir),
        status: 'ok',
        error: null,
        ambiguous: false,
      },
    ];
  } catch {
    return []; // Not a skill folder.
  }
}

function summaryEntry(root: Root, text: string): SkillEntry {
  return {
    id: sha256('summary', root.runtime, root.scope, root.dir),
    name: 'More skills',
    description: '',
    runtime: root.runtime,
    scope: root.scope,
    path: root.dir,
    contentHash: sha256('summary', text),
    status: 'invalid',
    error: text,
    ambiguous: false,
  };
}

async function scanInstallation(
  root: Root,
  dir: string,
  id: string,
  budget: Budget,
): Promise<SkillEntry> {
  const skillPath = join(dir, 'SKILL.md');
  const fallback = basename(dir);
  const invalid = (error: string, name = fallback): SkillEntry => ({
    id,
    name,
    description: '',
    runtime: root.runtime,
    scope: root.scope,
    path: skillPath,
    contentHash: sha256('incomplete', error, dir),
    status: 'invalid',
    error,
    ambiguous: false,
  });
  let records: PackageRecord[];
  try {
    records = await readPackage(dir, budget);
  } catch (failure) {
    if (failure instanceof ScanBudgetError) throw failure;
    return invalid(reason(failure));
  }
  const contentHash = hashPackage(records);
  const skillFile = records.find((record) => record.path === 'SKILL.md' && record.kind === 'file');
  let parsed: Parsed;
  if (!skillFile) parsed = { ok: false, name: fallback, error: 'SKILL.md must be a regular file' };
  else parsed = parseSkillFile(skillFile.bytes.toString('utf8'), fallback, root.runtime);
  return {
    id,
    name: parsed.name,
    description: parsed.ok ? parsed.description : '',
    runtime: root.runtime,
    scope: root.scope,
    path: skillPath,
    contentHash,
    status: parsed.ok ? 'ok' : 'invalid',
    error: parsed.ok ? null : parsed.error,
    ambiguous: false,
  };
}

/**
 * Claude exposes names only, so every installation of one name, valid or not, makes the name
 * ambiguous: an invalid copy can still be a command Claude Code runs under that name.
 */
function markAmbiguous(entries: SkillEntry[]): SkillEntry[] {
  const ids = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (entry.runtime !== 'claude') continue;
    const set = ids.get(entry.name) ?? new Set<string>();
    set.add(entry.id);
    ids.set(entry.name, set);
  }
  return entries.map((entry) =>
    entry.runtime === 'claude' && (ids.get(entry.name)?.size ?? 0) > 1
      ? { ...entry, ambiguous: true }
      : entry,
  );
}

/** Metadata for the list view, sorted by runtime, scope, then name. */
export async function listSkills(options: {
  environment: SkillEnvironment;
  projectDirectory: string | null;
}): Promise<SkillMetadata[]> {
  return (await scanSkills(options)).sort(
    (a, b) =>
      a.runtime.localeCompare(b.runtime) ||
      a.scope.localeCompare(b.scope) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
}

/** The SKILL.md of one scanned installation. The ID must come from the scan; no paths are taken. */
export async function readSkillDetail(options: {
  environment: SkillEnvironment;
  projectDirectory: string | null;
  id: string;
}): Promise<SkillDetail> {
  const entry = (await scanSkills(options)).find((item) => item.id === options.id);
  if (!entry) throw new WorkspaceError(404, 'Skill not found');
  let body: string;
  try {
    body = (await readRegularFile(entry.path, SKILL_LIMITS.fileBytes, new Budget())).toString(
      'utf8',
    );
  } catch (failure) {
    body = `Could not read this skill: ${reason(failure)}`;
  }
  return { ...entry, body };
}

/**
 * The skill a send names, checked against a fresh scan of the session's own folder. Fails
 * closed: any reason to doubt the selection is a 4xx before a turn begins.
 */
export async function resolveSkillSelection(options: {
  environment: SkillEnvironment;
  projectDirectory: string | null;
  runtime: Runtime;
  /** A read-only Claude session loads user settings only, so project skills are invisible. */
  restricted: boolean;
  selection: SkillSelectionInput;
}): Promise<{ id: string; name: string; path: string; contentHash: string }> {
  const { selection, runtime } = options;
  const entry = (await scanSkills(options)).find((item) => item.id === selection.installationId);
  if (!entry)
    throw new WorkspaceError(
      404,
      "That skill is not in this session's folder. Choose it again.",
      SKILL_ERROR_CODE,
    );
  if (entry.runtime !== runtime)
    throw new WorkspaceError(
      400,
      `${runtimeName(entry.runtime)} skills cannot run in this session`,
      SKILL_ERROR_CODE,
    );
  if (entry.runtime === 'claude' && entry.scope === 'project' && options.restricted)
    throw new WorkspaceError(
      400,
      'Project skills are not available in this read-only session',
      SKILL_ERROR_CODE,
    );
  if (entry.status !== 'ok')
    throw new WorkspaceError(
      400,
      `This skill is invalid: ${entry.error ?? 'unreadable'}`,
      SKILL_ERROR_CODE,
    );
  if (entry.ambiguous)
    throw new WorkspaceError(
      400,
      `Claude Code cannot tell apart two skills named ${entry.name}. Rename one of them.`,
      SKILL_ERROR_CODE,
    );
  if (entry.contentHash !== selection.contentHash)
    throw new WorkspaceError(
      409,
      'This skill changed since you picked it. Select it again.',
      SKILL_ERROR_CODE,
    );
  return { id: entry.id, name: entry.name, path: entry.path, contentHash: entry.contentHash };
}
