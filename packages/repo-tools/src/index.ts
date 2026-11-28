import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Copy code into immutable process memory before a model can edit any repository.
// Never execute the mutable helper file again while serving a run.
const helper = readFileSync(new URL('./helper.py', import.meta.url), 'utf8');
const installation = realpathSync(fileURLToPath(new URL('../../..', import.meta.url)));
const errors = new Set(['denied', 'stale', 'limit', 'uncertain']);
export class RepoToolError extends Error {
  constructor(public readonly code: 'denied' | 'stale' | 'limit' | 'uncertain' = 'denied') {
    super(`Repository operation ${code}`);
    this.name = 'RepoToolError';
  }
}
export interface RootIdentity {
  dev: string;
  ino: string;
}
export interface RepoWriteInput {
  path: string;
  content: string;
  expectedSha256: string | null;
}
export interface RepoWriteOperation extends RepoWriteInput {
  kind: 'repo.write';
  root: string;
  rootIdentity: RootIdentity;
  newSha256: string;
}
export interface RepoWriteResult {
  path: string;
  sha256: string;
}
export interface RepoReadResult extends RepoWriteResult {
  content: string;
}
export interface RepoListResult {
  path: string;
  entries: { name: string; kind: 'directory' | 'file' }[];
  truncated: boolean;
}
export interface RepoOpenOptions {
  /** Additional application state paths that must never be listed, read or edited. */
  forbiddenRoots?: string[];
  /** Additional trusted application state/control paths that must never be edited. */
  forbiddenWriteRoots?: string[];
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RepoToolError();
  return value as Record<string, unknown>;
}
function rootIdentity(value: unknown): RootIdentity {
  const input = record(value);
  if (
    typeof input.dev !== 'string' ||
    typeof input.ino !== 'string' ||
    !/^\d+$/.test(input.dev) ||
    !/^\d+$/.test(input.ino)
  )
    throw new RepoToolError();
  return Object.freeze({ dev: input.dev, ino: input.ino });
}
function writeResult(value: unknown): RepoWriteResult {
  const input = record(value);
  if (
    typeof input.path !== 'string' ||
    typeof input.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.sha256)
  )
    throw new RepoToolError();
  return { path: input.path, sha256: input.sha256 };
}
async function request(input: Record<string, unknown>): Promise<unknown> {
  let payload: string;
  try {
    payload = JSON.stringify(input);
  } catch {
    throw new RepoToolError();
  }
  if (Buffer.byteLength(payload) > 64 * 1024) throw new RepoToolError('limit');
  return new Promise((accept, reject) => {
    const child = execFile(
      '/usr/bin/python3',
      ['-I', '-S', '-B', '-c', helper],
      {
        cwd: '/',
        env: {},
        timeout: 5000,
        killSignal: 'SIGKILL',
        maxBuffer: 128 * 1024,
        encoding: 'utf8',
      },
      (error, stdout) => {
        try {
          if (error || Buffer.byteLength(stdout) > 96 * 1024)
            throw new RepoToolError(input.action === 'write' ? 'uncertain' : 'denied');
          const response = record(JSON.parse(stdout));
          if (response.error !== undefined) {
            if (typeof response.error !== 'string' || !errors.has(response.error))
              throw new RepoToolError();
            throw new RepoToolError(response.error as RepoToolError['code']);
          }
          if (!Object.hasOwn(response, 'result')) throw new RepoToolError();
          accept(response.result);
        } catch (error) {
          reject(
            error instanceof RepoToolError
              ? error
              : new RepoToolError(input.action === 'write' ? 'uncertain' : 'denied'),
          );
        }
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(payload);
  });
}

export class RepoTools {
  private constructor(
    readonly root: string,
    readonly rootIdentity: RootIdentity,
    private readonly forbiddenWriteRoots: readonly string[],
    private readonly forbiddenRoots: readonly string[],
  ) {
    Object.freeze(this);
  }

  static async open(root: string, options: RepoOpenOptions = {}): Promise<RepoTools> {
    if (typeof root !== 'string') throw new RepoToolError();
    const forbidden = [installation, ...(options.forbiddenWriteRoots ?? [])];
    const all = [...(options.forbiddenRoots ?? [])];
    if (
      forbidden.length > 32 ||
      all.length > 32 ||
      [...forbidden, ...all].some(
        (path) => typeof path !== 'string' || !path.startsWith('/') || resolve(path) !== path,
      )
    )
      throw new RepoToolError();
    const identity = rootIdentity(await request({ action: 'open', root, forbiddenRoots: all }));
    return new RepoTools(root, identity, Object.freeze(forbidden), Object.freeze([...all]));
  }

  private request(action: string, payload: unknown): Promise<unknown> {
    return request({
      action,
      root: this.root,
      rootIdentity: this.rootIdentity,
      forbiddenWriteRoots: this.forbiddenWriteRoots,
      forbiddenRoots: this.forbiddenRoots,
      payload,
    });
  }

  async list(input: { path?: string } = {}): Promise<RepoListResult> {
    const response = record(await this.request('list', input));
    if (
      typeof response.path !== 'string' ||
      typeof response.truncated !== 'boolean' ||
      !Array.isArray(response.entries) ||
      response.entries.length > 200
    )
      throw new RepoToolError();
    const entries = response.entries.map((value) => {
      const entry = record(value);
      if (typeof entry.name !== 'string' || !['directory', 'file'].includes(String(entry.kind)))
        throw new RepoToolError();
      return { name: entry.name, kind: entry.kind as 'directory' | 'file' };
    });
    return { path: response.path, entries, truncated: response.truncated };
  }

  async read(input: { path: string }): Promise<RepoReadResult> {
    const response = record(await this.request('read', input));
    const result = writeResult(response);
    if (typeof response.content !== 'string') throw new RepoToolError();
    return { ...result, content: response.content };
  }

  async prepareWrite(input: RepoWriteInput): Promise<{
    operation: Readonly<RepoWriteOperation>;
    apply: () => Promise<RepoWriteResult>;
  }> {
    if (!input || typeof input.path !== 'string') throw new RepoToolError();
    const target = resolve(this.root, input.path);
    if (this.forbiddenWriteRoots.some((path) => target === path || target.startsWith(path + sep)))
      throw new RepoToolError();
    // Snapshot caller input: changing the object after approval cannot widen the operation.
    const payload = Object.freeze({
      path: input.path,
      content: input.content,
      expectedSha256: input.expectedSha256,
    });
    if (Object.keys(input).some((key) => !Object.hasOwn(payload, key))) throw new RepoToolError();
    const response = record(await this.request('prepare', payload));
    const operation = Object.freeze({
      kind: 'repo.write' as const,
      root: this.root,
      rootIdentity: this.rootIdentity,
      path: payload.path,
      expectedSha256: payload.expectedSha256,
      newSha256: writeResult({ path: response.path, sha256: response.newSha256 }).sha256,
      content: payload.content,
    });
    if (JSON.stringify(response) !== JSON.stringify(operation)) throw new RepoToolError();
    let used = false;
    return {
      operation,
      apply: async () => {
        if (used) throw new RepoToolError('stale');
        used = true; // A failed/uncertain write is never implicitly retried.
        return writeResult(await this.request('write', payload));
      },
    };
  }
}
