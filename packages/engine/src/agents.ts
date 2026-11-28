import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  type FSWatcher,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  watch,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import type { IndexedAgent, Store } from '@ai-workspace/db';
import {
  AGENT_FILE_LIMITS,
  type AgentConfig,
  agentConfigInput,
  agentConfigUpdateInput,
  agentIdSchema,
  WorkspaceError,
} from '@ai-workspace/shared';
import { parse, stringify } from 'yaml';
import type { ZodError, z } from 'zod';

/** The two configs seeded by migration 0010 keep short, readable file names. */
const SEEDED: Record<string, string> = {
  '00000000-0000-4000-8000-000000000001': 'codex',
  '00000000-0000-4000-8000-000000000002': 'claude-code',
};
const fields = agentConfigInput.omit({ prompt: true });
type Fields = z.infer<typeof fields>;

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const issue = (error: ZodError) => {
  const first = error.issues[0];
  if (!first) return 'Invalid agent file';
  if (first.code === 'unrecognized_keys') return `Unknown field: ${first.keys.join(', ')}`;
  const path = first.path.join('.');
  return path ? `${path}: ${first.message}` : first.message;
};

/** A readable, stable file name stem from an agent's name. */
export function slugify(name: string) {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return slug || 'agent';
}

/**
 * The YAML fields between `---` lines and the text after them. Agent files and skill packages
 * (`SKILL.md`) share this, so both reject the same malformed YAML.
 */
export function splitFrontmatter(
  text: string,
): { ok: true; data: unknown; body: string } | { ok: false; error: string } {
  const normalized = text.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n?---(?:\n|$)([\s\S]*)$/.exec(normalized);
  if (!match) return { ok: false, error: 'The file must start with YAML fields between --- lines' };
  try {
    const data = parse(match[1] ?? '', { uniqueKeys: true, maxAliasCount: 0, schema: 'core' });
    return { ok: true, data: data ?? {}, body: match[2] ?? '' };
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : 'unreadable';
    return { ok: false, error: `Invalid YAML: ${reason}` };
  }
}

/** One agent file: YAML fields between `---` lines, then the prompt. */
export function parseAgentFile(
  text: string,
): { ok: true; fields: Fields; prompt: string } | { ok: false; error: string; name: string } {
  const split = splitFrontmatter(text);
  if (!split.ok) return { ok: false, error: split.error, name: '' };
  const data = split.data;
  const name =
    data && typeof data === 'object' && typeof (data as { name?: unknown }).name === 'string'
      ? ((data as { name: string }).name.trim().slice(0, AGENT_FILE_LIMITS.nameChars) ?? '')
      : '';
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return { ok: false, error: 'The YAML fields must be key: value pairs', name };
  const parsed = fields.safeParse(data);
  if (!parsed.success) return { ok: false, error: issue(parsed.error), name };
  const prompt = split.body.replace(/^\n+/, '').trimEnd();
  if (Buffer.byteLength(prompt) > AGENT_FILE_LIMITS.promptBytes)
    return {
      ok: false,
      error: `The prompt is limited to ${AGENT_FILE_LIMITS.promptBytes / 1024} KB`,
      name,
    };
  return { ok: true, fields: parsed.data, prompt };
}

export function serializeAgentFile(
  values: Omit<Fields, 'role' | 'useFor'> &
    Partial<Pick<Fields, 'role' | 'useFor'>> & { prompt: string },
) {
  const { prompt, ...rest } = values;
  const front = stringify(
    {
      name: rest.name,
      description: rest.description,
      // Unset fields stay out of the file, so files from before roles read the same.
      ...(rest.role ? { role: rest.role } : {}),
      ...(rest.useFor ? { useFor: rest.useFor } : {}),
      runtime: rest.runtime,
      model: rest.model,
      effort: rest.effort,
    },
    { lineWidth: 0 },
  );
  const body = prompt.trimEnd();
  return `---\n${front}---\n${body ? `${body}\n` : ''}`;
}

/**
 * The shared agent library: one Markdown file per agent under `directory`, indexed into the
 * database. The engine rescans on startup and when the folder changes; saves from the app are
 * atomic and refused when the file changed on disk since it was loaded.
 */
export function createAgentLibrary(options: { store: Store; directory: string; watch?: boolean }) {
  const { store, directory } = options;
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const path = (id: string) => join(directory, `${id}.md`);

  function read(id: string): { bytes: Buffer } | { error: string } | null {
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(path(id));
    } catch {
      return null;
    }
    if (!info.isFile()) return { error: 'Agent files must be regular files, not links' };
    if (info.size > AGENT_FILE_LIMITS.fileBytes)
      return { error: `Agent files are limited to ${AGENT_FILE_LIMITS.fileBytes / 1024} KB` };
    const fd = openSync(path(id), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return { bytes: readFileSync(fd) };
    } finally {
      closeSync(fd);
    }
  }
  function describe(id: string, file: { bytes: Buffer } | { error: string }): IndexedAgent {
    const base = {
      id,
      description: '',
      role: null,
      useFor: '',
      runtime: 'claude' as const,
      model: '',
      effort: '',
      prompt: '',
    };
    if ('error' in file)
      return {
        ...base,
        status: 'invalid',
        name: '',
        sha256: sha256(file.error),
        error: file.error,
      };
    const hash = sha256(file.bytes);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
    } catch {
      return { ...base, status: 'invalid', name: '', sha256: hash, error: 'The file is not UTF-8' };
    }
    const parsed = parseAgentFile(text);
    if (!parsed.ok)
      return { ...base, status: 'invalid', name: parsed.name, sha256: hash, error: parsed.error };
    return {
      id,
      status: 'ok',
      ...parsed.fields,
      prompt: parsed.prompt,
      sha256: hash,
      error: null,
    };
  }

  /** Reads every agent file and brings the index in line with the folder. */
  function scan() {
    let names: string[] = [];
    try {
      names = readdirSync(directory);
    } catch {
      /* A missing folder is an empty library; init recreates it. */
    }
    const ids = names
      .filter((name) => name.endsWith('.md'))
      .map((name) => name.slice(0, -3))
      .filter((id) => agentIdSchema.safeParse(id).success)
      .sort()
      .slice(0, AGENT_FILE_LIMITS.files);
    const seen = new Set<string>();
    const named = new Map<string, string>();
    for (const id of ids) {
      const file = read(id);
      if (!file) continue;
      let agent = describe(id, file);
      const key = agent.name.toLowerCase();
      if (agent.status === 'ok' && named.has(key))
        agent = {
          ...agent,
          status: 'invalid',
          error: `Another agent (${named.get(key)}.md) is already named "${agent.name}"`,
        };
      if (agent.status === 'ok') named.set(key, id);
      store.orchestration.indexAgent(agent);
      seen.add(id);
    }
    // Pending rows are left alone; forgetAgent skips them until init writes their files.
    for (const config of store.orchestration.configs())
      if (!seen.has(config.id)) store.orchestration.forgetAgent(config.id);
  }

  /** Writes `bytes` to the agent's file atomically; `create` never replaces an existing file. */
  function write(id: string, bytes: string, create: boolean) {
    const temporary = join(directory, `.${id}.${randomBytes(6).toString('hex')}.tmp`);
    const fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      if (create) {
        linkSync(temporary, path(id));
        unlinkSync(temporary);
      } else renameSync(temporary, path(id));
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        /* Already gone. */
      }
      throw error;
    }
  }
  function freeId(name: string) {
    const taken = new Set(store.orchestration.configs().map((config) => config.id));
    const base = slugify(name);
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base.slice(0, 56)}-${n}`;
      if (!taken.has(id) && !read(id)) return id;
    }
  }
  function uniqueName(name: string, except?: string) {
    const clash = store.orchestration
      .configs()
      .find(
        (config) =>
          config.id !== except &&
          config.status === 'ok' &&
          config.name.toLowerCase() === name.toLowerCase(),
      );
    if (clash) throw new WorkspaceError(409, 'An agent with this name already exists');
  }
  /** Writes rows from before agent files to files and re-keys them to their file names. */
  function adopt() {
    const renames = new Map<string, string>();
    for (const config of store.orchestration.pendingConfigs()) {
      const values = {
        name: config.name,
        description: config.description,
        role: config.role,
        useFor: config.useFor,
        runtime: config.runtime,
        model: config.model,
        effort: config.effort as Fields['effort'],
        prompt: config.prompt,
      };
      const preferred = SEEDED[config.id] ?? slugify(config.name);
      // A previous start may have written the file before it could re-key the row.
      const existing = read(preferred);
      const same =
        existing &&
        'bytes' in existing &&
        existing.bytes.toString('utf8') === serializeAgentFile(values);
      const id = same ? preferred : read(preferred) ? freeId(config.name) : preferred;
      if (!same) write(id, serializeAgentFile(values), true);
      if (id !== config.id) renames.set(config.id, id);
    }
    store.orchestration.renameConfigs(renames);
  }

  return {
    directory,
    /** Creates the folder, adopts legacy rows, indexes the files and starts watching. */
    init() {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      adopt();
      scan();
      if (options.watch === false || watcher) return;
      try {
        watcher = watch(directory, { persistent: false }, () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            try {
              scan();
            } catch {
              /* Retried on the next change or restart. */
            }
          }, 150);
          timer.unref?.();
        });
        watcher.on('error', () => {});
      } catch {
        /* Without a watcher the library still rescans on startup and after app saves. */
      }
    },
    scan,
    get(id: string): AgentConfig {
      return store.orchestration.config(agentIdSchema.parse(id));
    },
    create(input: unknown): AgentConfig {
      const values = agentConfigInput.parse(input);
      uniqueName(values.name);
      const id = freeId(values.name);
      write(id, serializeAgentFile(values), true);
      scan();
      return store.orchestration.config(id);
    },
    update(id: string, input: unknown): AgentConfig {
      const { sha256: loaded, ...changes } = agentConfigUpdateInput.parse(input);
      const current = store.orchestration.config(agentIdSchema.parse(id));
      if (current.status === 'missing')
        throw new WorkspaceError(409, 'This agent was removed; create it again');
      const file = read(id);
      const onDisk = file && 'bytes' in file ? sha256(file.bytes) : (current.sha256 ?? null);
      if (!file || onDisk !== loaded) {
        scan();
        throw new WorkspaceError(
          409,
          'The agent file changed on disk since you opened it; it has been reloaded',
        );
      }
      const values = agentConfigInput.parse({
        name: current.name,
        description: current.description,
        role: current.role,
        useFor: current.useFor,
        runtime: current.runtime,
        model: current.model,
        effort: current.effort,
        prompt: current.prompt,
        ...changes,
      });
      uniqueName(values.name, id);
      // A runtime change would orphan native threads bound to sessions using this agent.
      if (
        current.status === 'ok' &&
        values.runtime !== current.runtime &&
        store.orchestration.usedBySessions(id)
      )
        throw new WorkspaceError(
          409,
          'Sessions use this agent; create a new one for another runtime',
        );
      write(id, serializeAgentFile(values), false);
      scan();
      return store.orchestration.config(id);
    },
    remove(id: string) {
      const current = store.orchestration.config(agentIdSchema.parse(id));
      const teams = store.orchestration.teamsUsing(current.id);
      if (teams.length)
        throw new WorkspaceError(
          409,
          `Remove this agent from the team of ${teams.join(', ')} first`,
        );
      try {
        unlinkSync(path(current.id));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      store.orchestration.forgetAgent(current.id);
    },
    close() {
      clearTimeout(timer);
      watcher?.close();
      watcher = undefined;
    },
  };
}
export type AgentLibrary = ReturnType<typeof createAgentLibrary>;
