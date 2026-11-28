import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceError } from '@ai-workspace/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  listSkills,
  readSkillDetail,
  resolveSkillSelection,
  type SkillEnvironment,
  scanSkills,
} from '../src/skills.js';

const body = (name: string, extra = '') =>
  `---\nname: ${name}\ndescription: Does ${name} things.\n${extra}---\n# ${name}\n`;

describe('skills inventory', () => {
  let base: string;
  let home: string;
  let environment: SkillEnvironment;
  const write = async (path: string, text: string) => {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, text);
  };
  const skill = async (root: string, name: string, text = body(name)) => {
    await write(join(root, name, 'SKILL.md'), text);
    return join(root, name);
  };
  const list = (projectDirectory: string | null = null) =>
    listSkills({ environment, projectDirectory });

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'aiws-skills-'));
    home = join(base, 'home');
    environment = { home, env: {} };
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('reads the personal roots of each runtime and skips system and dot folders', async () => {
    await skill(join(home, '.claude', 'skills'), 'alpha');
    await skill(join(home, '.agents', 'skills'), 'beta');
    await skill(join(home, '.codex', 'skills', '.system'), 'gamma');
    await skill(join(home, '.claude', 'skills', '.cache'), 'delta');
    await mkdir(join(home, '.claude', 'skills', 'no-skill-md'), { recursive: true });
    const listed = (await list()).map((entry) => `${entry.runtime}:${entry.name}:${entry.status}`);
    expect(listed).toEqual(['claude:alpha:ok', 'codex:beta:ok', 'opencode:beta:ok']);
  });

  it('reads the OpenCode roots, honouring XDG_CONFIG_HOME', async () => {
    const project = join(base, 'project');
    await skill(join(home, '.config', 'opencode', 'skills'), 'one');
    await skill(join(project, '.opencode', 'skills'), 'two');
    await skill(join(project, '.agents', 'skills'), 'three');
    const found = (await listSkills({ environment, projectDirectory: project }))
      .filter((entry) => entry.runtime === 'opencode')
      .map((entry) => `${entry.scope}:${entry.name}`)
      .sort();
    expect(found).toEqual(['personal:one', 'project:three', 'project:two']);
    environment = { home, env: { XDG_CONFIG_HOME: join(base, 'xdg') } };
    await skill(join(base, 'xdg', 'opencode', 'skills'), 'four');
    expect(
      (await list()).filter((entry) => entry.runtime === 'opencode').map((entry) => entry.name),
    ).toEqual(['four']);
  });

  it('honours CLAUDE_CONFIG_DIR and CODEX_HOME', async () => {
    environment = {
      home,
      env: { CLAUDE_CONFIG_DIR: join(base, 'cc'), CODEX_HOME: join(base, 'cx') },
    };
    await skill(join(base, 'cc', 'skills'), 'one');
    await skill(join(base, 'cx', 'skills'), 'two');
    expect((await list()).map((entry) => `${entry.runtime}:${entry.name}`)).toEqual([
      'claude:one',
      'codex:two',
    ]);
  });

  it('follows root-level symlinks and dedupes by realpath within a runtime', async () => {
    const real = await skill(join(home, '.agents', 'skills'), 'shared');
    await mkdir(join(home, '.claude', 'skills'), { recursive: true });
    await symlink(real, join(home, '.claude', 'skills', 'shared'));
    await mkdir(join(home, '.codex', 'skills'), { recursive: true });
    await symlink(real, join(home, '.codex', 'skills', 'shared'));
    const listed = await list();
    expect(listed.map((entry) => entry.runtime).sort()).toEqual(['claude', 'codex', 'opencode']);
    expect(listed.every((entry) => entry.status === 'ok')).toBe(true);
    expect(listed.find((entry) => entry.runtime === 'codex')?.path).toBe(
      join(home, '.agents', 'skills', 'shared', 'SKILL.md'),
    );
  });

  it('lists malformed skills as invalid with the reason, and tolerates extra keys', async () => {
    const root = join(home, '.agents', 'skills');
    await write(join(root, 'no-front', 'SKILL.md'), '# just text\n');
    await write(join(root, 'bad-yaml', 'SKILL.md'), '---\nname: [unclosed\n---\n');
    await write(join(root, 'dup-keys', 'SKILL.md'), '---\nname: a\nname: b\ndescription: x\n---\n');
    await write(join(root, 'no-desc', 'SKILL.md'), '---\nname: no-desc\n---\n');
    await write(join(root, 'spaced', 'SKILL.md'), '---\nname: has space\ndescription: x\n---\n');
    await skill(root, 'extra', body('extra', 'allowed-tools: [Bash]\nmetadata:\n  team: x\n'));
    const byName = Object.fromEntries(
      (await list())
        .filter((entry) => entry.runtime === 'codex')
        .map((entry) => [entry.name, entry]),
    );
    expect(byName.extra?.status).toBe('ok');
    for (const name of ['no-front', 'bad-yaml', 'dup-keys', 'no-desc', 'spaced'])
      expect(byName[name]).toMatchObject({ status: 'invalid', runtime: 'codex' });
    expect(byName['no-desc']?.error).toMatch(/description/);
    expect(byName['bad-yaml']?.error).toMatch(/YAML/);
  });

  it('keeps a Claude name with an invalid copy ambiguous, and never a Codex name', async () => {
    const project = join(base, 'project');
    // Claude accepts a package without a description, so the invalid copy is a real collision.
    await skill(join(home, '.claude', 'skills'), 'plain');
    await write(
      join(project, '.claude', 'skills', 'nodescdup', 'SKILL.md'),
      '---\nname: plain\n---\n',
    );
    await skill(join(home, '.agents', 'skills'), 'solo');
    await skill(join(project, '.agents', 'skills'), 'solo');
    const listed = await list(project);
    const claude = listed.filter((entry) => entry.runtime === 'claude' && entry.name === 'plain');
    expect(claude).toHaveLength(2);
    expect(claude.every((entry) => entry.ambiguous)).toBe(true);
    expect(claude.find((entry) => entry.status === 'invalid')?.error).toMatch(/description/);
    expect(
      listed.filter((entry) => entry.runtime === 'codex').some((entry) => entry.ambiguous),
    ).toBe(false);
    await expect(
      resolveSkillSelection({
        environment,
        projectDirectory: project,
        runtime: 'claude',
        restricted: false,
        selection: {
          installationId: claude[0]?.id ?? '',
          contentHash: claude[0]?.contentHash ?? '',
        },
      }),
    ).rejects.toThrow(/cannot tell apart/);
  });

  it('refuses names over 64 characters and skills Claude does not run with /', async () => {
    const root = join(home, '.agents', 'skills');
    const long = 'x'.repeat(65);
    await write(join(root, 'long', 'SKILL.md'), `---\nname: ${long}\ndescription: Long.\n---\n`);
    await skill(root, 'hidden', body('hidden', 'user-invocable: false\n'));
    const claudeRoot = join(home, '.claude', 'skills');
    await write(join(claudeRoot, 'hidden', 'SKILL.md'), body('hidden', 'user-invocable: false\n'));
    const listed = await list();
    const longEntry = listed.find(
      (entry) => entry.runtime === 'codex' && entry.path.includes('/long/'),
    );
    expect(longEntry).toMatchObject({ status: 'invalid' });
    expect(longEntry?.error).toMatch(/64 characters/);
    const claudeHidden = listed.find(
      (entry) => entry.runtime === 'claude' && entry.name === 'hidden',
    );
    expect(claudeHidden).toMatchObject({ status: 'invalid' });
    expect(claudeHidden?.error).toMatch(/user-invocable is false/);
    // Codex has no such key, so the same file stays selectable there.
    expect(
      listed.find((entry) => entry.runtime === 'codex' && entry.name === 'hidden')?.status,
    ).toBe('ok');
  });

  it('keeps inner symlinks unfollowed: the link target is hashed, its file is not', async () => {
    const outside = join(base, 'outside.txt');
    await writeFile(outside, 'first');
    const dir = await skill(join(home, '.agents', 'skills'), 'linky');
    await symlink(outside, join(dir, 'data.txt'));
    const first = (await list()).find((entry) => entry.name === 'linky');
    expect(first?.status).toBe('ok');
    await writeFile(outside, 'changed outside the package');
    expect((await list()).find((entry) => entry.name === 'linky')?.contentHash).toBe(
      first?.contentHash,
    );
    await unlink(join(dir, 'data.txt'));
    await symlink(join(base, 'elsewhere.txt'), join(dir, 'data.txt'));
    expect((await list()).find((entry) => entry.name === 'linky')?.contentHash).not.toBe(
      first?.contentHash,
    );
  });

  it('does not list a plugin folder, even when a root links into it', async () => {
    const plugin = await skill(join(home, '.claude', 'plugins', 'cache'), 'bundled');
    await mkdir(join(home, '.claude', 'skills'), { recursive: true });
    await symlink(plugin, join(home, '.claude', 'skills', 'bundled'));
    expect((await list()).filter((entry) => entry.runtime === 'claude')).toHaveLength(0);
  });

  it('enforces the per-file, per-package and entry caps as invalid, not a crash', async () => {
    const root = join(home, '.agents', 'skills');
    const big = Buffer.alloc(2 * 1024 * 1024 + 1, 'a');
    await write(join(root, 'huge-file', 'SKILL.md'), body('huge-file'));
    await writeFile(join(root, 'huge-file', 'data.bin'), big);
    const pkg = join(root, 'heavy-package');
    await write(join(pkg, 'SKILL.md'), body('heavy-package'));
    const chunk = Buffer.alloc(2 * 1024 * 1024, 'b');
    for (let i = 0; i < 17; i++) await writeFile(join(pkg, `chunk-${i}.bin`), chunk);
    const many = join(root, 'many-files');
    await write(join(many, 'SKILL.md'), body('many-files'));
    for (let i = 0; i < 1023; i++) await writeFile(join(many, `f${i}.txt`), 'x');
    const byName = Object.fromEntries((await list()).map((entry) => [entry.name, entry]));
    expect(byName['huge-file']).toMatchObject({ status: 'invalid' });
    expect(byName['huge-file']?.error).toMatch(/larger than 2048 KB/);
    expect(byName['heavy-package']).toMatchObject({ status: 'invalid' });
    expect(byName['heavy-package']?.error).toMatch(/32 MB/);
    // SKILL.md plus 1023 files is 1024 entries; one more folder is over the cap.
    await mkdir(join(many, 'folder'));
    expect((await list()).find((entry) => entry.name === 'many-files')).toMatchObject({
      status: 'invalid',
    });
    expect((await list()).find((entry) => entry.name === 'many-files')?.error).toMatch(
      /more than 1024 files or folders/,
    );
  }, 60_000);

  it('lists the first 500 installations of a root, then one summary row instead of more invalid rows', async () => {
    const root = join(home, '.agents', 'skills');
    for (let i = 0; i < 501; i++) await skill(root, `s${String(i).padStart(3, '0')}`);
    const listed = await list();
    const codex = listed.filter((entry) => entry.runtime === 'codex');
    expect(codex).toHaveLength(501);
    const summary = codex.filter((entry) => entry.status === 'invalid');
    expect(summary).toHaveLength(1);
    expect(summary[0]?.error).toMatch(/More than 500 skills/);
    expect(codex.filter((entry) => entry.status === 'ok')).toHaveLength(500);
  }, 60_000);

  it('stops at the scan budget and says so in one row, keeping what was read', async () => {
    const root = join(home, '.agents', 'skills');
    for (let i = 0; i < 4; i++) await skill(root, `b${i}`);
    const entries = await scanSkills({
      environment,
      projectDirectory: null,
      budget: { bytes: 1 << 30, entries: 2 },
    });
    expect(entries.some((entry) => entry.error?.includes('scan stopped early'))).toBe(true);
    expect(entries.filter((entry) => entry.status === 'ok').length).toBeLessThan(4);
  });

  it('counts a Claude dot-folder for ambiguity without listing it', async () => {
    // Claude Code loads dot-folders too; this one shadows the visible name, so both are ambiguous.
    await skill(join(home, '.claude', 'skills'), 'dup');
    await skill(join(home, '.claude', 'skills'), '.hidden');
    await write(join(home, '.claude', 'skills', '.hidden', 'SKILL.md'), body('dup'));
    // A Codex dot-folder is the runtime's own and never affects Claude names.
    await write(join(home, '.agents', 'skills', '.hidden', 'SKILL.md'), body('other'));
    const listed = await list();
    expect(listed.filter((entry) => entry.name === 'dup').every((entry) => entry.ambiguous)).toBe(
      true,
    );
    expect(listed.some((entry) => entry.name === 'dup' && entry.path.includes('.hidden'))).toBe(
      false,
    );
    expect(listed.some((entry) => entry.path.includes('/.hidden/'))).toBe(false);
  });

  it('marks a Claude name in two installations ambiguous, and never a Codex name', async () => {
    const project = join(base, 'project');
    await skill(join(home, '.claude', 'skills'), 'dup');
    await skill(join(project, '.claude', 'skills'), 'dup');
    await skill(join(home, '.agents', 'skills'), 'solo');
    await skill(join(project, '.agents', 'skills'), 'solo');
    const listed = await list(project);
    const claude = listed.filter((entry) => entry.runtime === 'claude' && entry.name === 'dup');
    expect(claude).toHaveLength(2);
    expect(claude.every((entry) => entry.ambiguous)).toBe(true);
    expect(
      listed.filter((entry) => entry.runtime === 'codex').some((entry) => entry.ambiguous),
    ).toBe(false);
  });

  it('keeps a project skill ID the same in the worktree copy, and reports hash changes', async () => {
    const project = join(base, 'project');
    const worktree = join(base, 'worktree');
    await skill(join(project, '.claude', 'skills'), 'deploy');
    await skill(join(worktree, '.claude', 'skills'), 'deploy');
    const here = (await list(project)).find((entry) => entry.scope === 'project');
    const there = (await list(worktree)).find((entry) => entry.scope === 'project');
    expect(here?.id).toBe(there?.id);
    expect(here?.path).not.toBe(there?.path);
    await write(
      join(worktree, '.claude', 'skills', 'deploy', 'SKILL.md'),
      body('deploy', 'x: 1\n'),
    );
    expect((await list(worktree)).find((entry) => entry.scope === 'project')?.contentHash).not.toBe(
      here?.contentHash,
    );
  });

  it('shows project skills only for a project folder, and details come from the scan', async () => {
    const project = join(base, 'project');
    await skill(join(project, '.agents', 'skills'), 'local');
    expect((await list(null)).some((entry) => entry.scope === 'project')).toBe(false);
    const found = (await list(project)).find((entry) => entry.name === 'local');
    expect(found).toBeDefined();
    const detail = await readSkillDetail({
      environment,
      projectDirectory: project,
      id: found?.id ?? '',
    });
    expect(detail.body).toContain('# local');
    await expect(
      readSkillDetail({ environment, projectDirectory: project, id: 'f'.repeat(64) }),
    ).rejects.toBeInstanceOf(WorkspaceError);
  });

  it('resolves a selection only when it matches a fresh, usable scan', async () => {
    const project = join(base, 'project');
    await skill(join(project, '.claude', 'skills'), 'review');
    await skill(join(home, '.agents', 'skills'), 'helper');
    const listed = await list(project);
    const review = listed.find((entry) => entry.name === 'review');
    const helper = listed.find((entry) => entry.name === 'helper');
    const pick = (entry: { id?: string; contentHash?: string } | undefined, hash?: string) => ({
      installationId: entry?.id ?? '',
      contentHash: hash ?? entry?.contentHash ?? '',
    });
    const resolve = (
      selection: { installationId: string; contentHash: string },
      runtime: 'claude' | 'codex' = 'claude',
      restricted = false,
    ) =>
      resolveSkillSelection({
        environment,
        projectDirectory: project,
        runtime,
        restricted,
        selection,
      });
    expect(await resolve(pick(review))).toMatchObject({
      name: 'review',
      path: join(project, '.claude', 'skills', 'review', 'SKILL.md'),
    });
    await expect(resolve(pick(review, 'a'.repeat(64)))).rejects.toMatchObject({ status: 409 });
    await expect(resolve(pick(helper), 'claude')).rejects.toMatchObject({ status: 400 });
    await expect(resolve(pick(review), 'codex')).rejects.toMatchObject({ status: 400 });
    await expect(resolve(pick(review), 'claude', true)).rejects.toMatchObject({ status: 400 });
    await expect(resolve(pick({ id: 'e'.repeat(64) }))).rejects.toMatchObject({ status: 404 });
    await skill(join(home, '.claude', 'skills'), 'personal');
    const personal = (await list(project)).find((entry) => entry.name === 'personal');
    expect((await resolve(pick(personal), 'claude', true)).name).toBe('personal');
  });
});
