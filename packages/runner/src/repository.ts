import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RepoToolError, type RepoTools } from '@ai-workspace/repo-tools';
import type { RepositoryToolHandler } from '@ai-workspace/runtimes';
import { jsonObject, type RunnerRecord, rejectForbiddenJsonKeys } from '@ai-workspace/shared';
import { z } from 'zod';
import type { RunnerClient } from './client.js';

const path = z.string().min(1).max(4096);
const list = z.object({ path: path.optional() }).strict();
const read = z.object({ path }).strict();
const write = z
  .object({
    path,
    content: z.string().max(12 * 1024),
    expectedSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  })
  .strict();
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('Approval operation must be JSON');
  return encoded;
}
export function repositoryFingerprint(operation: Record<string, unknown>): string {
  return createHash('sha256').update(canonical(operation)).digest('hex');
}
export class RepositoryEffectUnknown extends Error {
  constructor() {
    super('Repository authority or write outcome is unknown; no automatic retry');
  }
}
export interface RepositoryControllerOptions {
  repo: RepoTools;
  projectId: string;
  signal: AbortSignal;
  client: RunnerClient;
  record: (record: RunnerRecord) => Promise<void>;
  drain: () => Promise<void>;
  /** Abort the vendor on uncertain authority/effect, rather than allowing a fresh tool retry. */
  unknown: () => void;
  approvalMs?: number;
  pollMs?: number;
}
export function createRepositoryController(options: RepositoryControllerOptions) {
  const active = new Set<Promise<{ success: boolean; text: string }>>();
  const seen = new Set<string>();
  let serial = Promise.resolve();
  let poisoned = false;
  const failure = () => {
    poisoned = true;
    options.unknown();
    return new RepositoryEffectUnknown();
  };
  const audit = (tool: string, path: string, status: string) =>
    options.record({
      type: 'event',
      event: { kind: 'progress', data: { tool, path, status } },
    });
  const execute: RepositoryToolHandler = async (name, args, callId, runtimeSignal) => {
    if (!['repo_list', 'repo_read', 'repo_write'].includes(name))
      throw new Error('Unknown repository tool');
    if (poisoned) throw new RepositoryEffectUnknown();
    const signal = runtimeSignal
      ? AbortSignal.any([options.signal, runtimeSignal])
      : options.signal;
    if (signal.aborted)
      return { success: false, text: 'Task stopped. No new repository action is authorized.' };
    if (seen.has(callId) || seen.size >= 128) throw failure();
    seen.add(callId);
    rejectForbiddenJsonKeys(args);
    try {
      if (name === 'repo_list') {
        const input = list.parse(args);
        const result = await options.repo.list(input);
        await audit(name, input.path ?? '.', 'read');
        return { success: true, text: JSON.stringify(result) };
      }
      if (name === 'repo_read') {
        const input = read.parse(args);
        const result = await options.repo.read(input);
        await audit(name, input.path, 'read');
        return { success: true, text: JSON.stringify(result) };
      }
      const input = write.parse(args);
      const prepared = await options.repo.prepareWrite(input);
      const operation = jsonObject.parse({ ...prepared.operation, projectId: options.projectId });
      const fingerprint = repositoryFingerprint(operation);
      const requestId = randomUUID();
      const expiresAt = new Date(Date.now() + (options.approvalMs ?? 5 * 60_000)).toISOString();
      if (signal.aborted) return { success: false, text: 'Task stopped before approval.' };
      await options.record({
        type: 'approvalRequested',
        request: { requestId, operation, expiresAt },
      });
      while (Date.now() < Date.parse(expiresAt)) {
        if (signal.aborted || poisoned)
          return { success: false, text: 'Write was not applied. Task stopped.' };
        await options.drain();
        let observation: Awaited<ReturnType<typeof options.client.observeApproval>>;
        try {
          observation = await options.client.observeApproval(requestId, fingerprint);
        } catch {
          await delay(options.pollMs ?? 250);
          continue;
        }
        if (observation.status === 'unavailable')
          return { success: false, text: 'Write approval is unavailable. No write was applied.' };
        if (observation.status === 'pending') {
          await delay(options.pollMs ?? 250);
          continue;
        }
        if (observation.decision === 'deny') {
          await audit(name, input.path, 'denied');
          return {
            success: false,
            text: 'The user denied this exact write. No write was applied.',
          };
        }
        if (signal.aborted)
          return { success: false, text: 'Task stopped before consuming authority.' };
        // This claim is deliberately outside every retry loop. Never infer authority from observation.
        try {
          await options.client.consumeApproval(requestId, fingerprint);
        } catch {
          throw failure();
        }
        if (signal.aborted)
          return {
            success: false,
            text: 'Task stopped after the grant was spent. No write was started.',
          };
        let result: Awaited<ReturnType<typeof prepared.apply>>;
        try {
          result = await prepared.apply();
        } catch (error) {
          if (error instanceof RepoToolError && error.code !== 'uncertain') throw error;
          throw failure();
        }
        try {
          await audit(name, input.path, 'applied');
        } catch {
          throw failure();
        }
        return { success: true, text: JSON.stringify(result) };
      }
      await audit(name, input.path, 'expired');
      return { success: false, text: 'Exact write approval expired. No write was applied.' };
    } catch (error) {
      if (error instanceof RepositoryEffectUnknown) throw error;
      if (error instanceof RepoToolError) return { success: false, text: error.message };
      if (error instanceof z.ZodError)
        return { success: false, text: 'Invalid repository tool arguments.' };
      throw error;
    }
  };
  const handler: RepositoryToolHandler = (name, args, callId, signal) => {
    const pending = serial.then(() => execute(name, args, callId, signal));
    serial = pending.then(
      () => {},
      () => {},
    );
    active.add(pending);
    void pending.finally(() => active.delete(pending)).catch(() => {});
    return pending;
  };
  return {
    handler,
    settle: async () => {
      await Promise.allSettled([...active]);
    },
    get unknown() {
      return poisoned;
    },
  };
}
