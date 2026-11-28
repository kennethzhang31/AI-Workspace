import { join } from 'node:path';
import { z } from 'zod';
import { privateDirectory, readPrivateJson, writePrivateJson } from './files.js';
import {
  ownedUnitName,
  SupervisorError,
  simpleAbsolutePath,
  type UnitManager,
  type UnitSpec,
} from './systemd.js';

export type { SystemdOptions, UnitManager, UnitSpec, UnitState } from './systemd.js';
export { ownedUnitName, SupervisorError, SystemdUnits } from './systemd.js';

const jobInput = z
  .object({
    runId: z.string().uuid(),
    incarnationId: z.string().uuid(),
    unitName: z.string(),
    status: z.enum(['created', 'running', 'cancelPending']),
    invocationId: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .nullable(),
    prompt: z.string().min(1).max(16000),
    instructions: z.string().max(8000),
    runtime: z.enum(['claude', 'codex']),
    projectId: z.string().uuid(),
    mode: z.enum(['text-only', 'repository']),
    directory: z.string().max(4096).nullable(),
    rootDev: z.string().regex(/^\d+$/).nullable(),
    rootIno: z.string().regex(/^\d+$/).nullable(),
  })
  .strict();
/** A runner unit hosting a live session agent; turns reach it as commands, not a prompt. */
const liveJobInput = z
  .object({
    kind: z.literal('live'),
    runId: z.string().uuid(),
    incarnationId: z.string().uuid(),
    unitName: z.string(),
    status: z.enum(['created', 'running', 'cancelPending']),
    invocationId: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .nullable(),
    // The session agent runtimes; this package takes no dependency on the shared schema.
    runtime: z.enum(['claude', 'codex', 'opencode']),
    projectId: z.string().uuid(),
    cwd: z.string().min(1).max(4096),
  })
  .strict();
const anyJobInput = z
  .union([jobInput, liveJobInput])
  .refine((job) => job.unitName === ownedUnitName(job.runId, job.incarnationId));
export type ManagedJob = z.infer<typeof anyJobInput>;

export interface SupervisorOptions {
  engineUrl: string;
  token: string;
  dataDirectory: string;
  units: UnitManager;
  fetch?: typeof globalThis.fetch;
}

export class Supervisor {
  private readonly base: string;
  private readonly fetcher: typeof globalThis.fetch;
  private busy = false;
  constructor(private readonly options: SupervisorOptions) {
    const url = new URL(options.engineUrl);
    if (
      url.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.origin !== options.engineUrl ||
      !/^[a-f0-9]{64}$/.test(options.token)
    )
      throw new SupervisorError();
    this.base = url.origin;
    simpleAbsolutePath(options.dataDirectory);
    this.fetcher = options.fetch ?? globalThis.fetch;
  }

  private async request(path: string, body?: unknown): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const operation = async () => {
      const response = await this.fetcher(`${this.base}/supervisor/v1/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${this.options.token}`,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok || response.redirected || !response.body) throw new SupervisorError();
      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 1024 * 1024) throw new SupervisorError();
        chunks.push(value);
      }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    };
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new SupervisorError());
          }, 5000);
        }),
      ]);
    } catch {
      throw new SupervisorError();
    } finally {
      clearTimeout(timer);
      controller.abort();
      void reader?.cancel().catch(() => {});
    }
  }

  async reconcile(): Promise<void> {
    if (this.busy) throw new SupervisorError();
    this.busy = true;
    try {
      await privateDirectory(this.options.dataDirectory, true);
      const { jobs: listed } = z
        .object({ jobs: z.array(z.unknown()).max(64) })
        .strict()
        .parse(await this.request('jobs'));
      // One job that does not parse is skipped, so it cannot block the others.
      const jobs: ManagedJob[] = [];
      for (const item of listed) {
        const parsed = anyJobInput.safeParse(item);
        if (parsed.success) jobs.push(parsed.data);
        else console.error('Supervisor skipped an invalid job:', parsed.error.issues[0]?.message);
      }
      if (new Set(jobs.map((job) => job.runId)).size !== jobs.length) throw new SupervisorError();
      for (const job of jobs) await this.job(job);
    } finally {
      this.busy = false;
    }
  }

  private async lost(
    job: ManagedJob,
    reason: 'dispatchUncertain' | 'runnerLost',
    invocationId = job.invocationId,
  ) {
    await this.request(`jobs/${job.runId}/lost`, {
      incarnationId: job.incarnationId,
      ...(invocationId ? { invocationId } : {}),
      reason,
    });
  }

  private async job(job: ManagedJob) {
    const directory = join(this.options.dataDirectory, job.incarnationId);
    const spec: UnitSpec = { ...job, directory };
    await privateDirectory(directory, true);
    if (job.status === 'created') {
      // Never repeat a start or registration whose result was not durably observed.
      if (
        (await readPrivateJson(directory, 'dispatch.json')) !== null ||
        (await readPrivateJson(directory, 'task.json')) !== null
      ) {
        const registration = await readPrivateJson(directory, 'registration.json');
        const identity =
          registration === null
            ? null
            : z
                .object({ invocationId: z.string().regex(/^[a-f0-9]{32}$/) })
                .strict()
                .parse(registration).invocationId;
        await this.lost(job, 'dispatchUncertain', identity);
        return;
      }
      await writePrivateJson(
        join(directory, 'task.json'),
        'kind' in job
          ? {
              kind: 'live',
              runId: job.runId,
              incarnationId: job.incarnationId,
              runtime: job.runtime,
              cwd: job.cwd,
              engineUrl: this.base,
            }
          : {
              runId: job.runId,
              incarnationId: job.incarnationId,
              prompt: job.prompt,
              instructions: job.instructions,
              runtime: job.runtime,
              projectId: job.projectId,
              mode: job.mode,
              directory: job.directory,
              rootDev: job.rootDev,
              rootIno: job.rootIno,
              engineUrl: this.base,
            },
      );
      await writePrivateJson(join(directory, 'dispatch.json'), { attempted: true });
      let invocationId: string | null = null;
      try {
        await this.options.units.start(spec);
        const state = await this.options.units.inspect(spec);
        if (!state?.active) throw new SupervisorError();
        invocationId = state.invocationId;
        // Creation of this durable marker precedes the one non-retryable POST.
        await writePrivateJson(join(directory, 'registration.json'), {
          invocationId: state.invocationId,
        });
        const credential = z
          .object({
            token: z.string().regex(/^aw_runner_[a-f0-9]{64}$/),
            expiresAt: z.string().datetime(),
          })
          .strict()
          .parse(
            await this.request(`jobs/${job.runId}/register`, {
              incarnationId: job.incarnationId,
              unitName: job.unitName,
              invocationId: state.invocationId,
            }),
          );
        if (Date.parse(credential.expiresAt) <= Date.now()) throw new SupervisorError();
        // Verify that the same service invocation survived the provisioning request.
        const verified = await this.options.units.inspect(spec);
        if (!verified?.active || verified.invocationId !== state.invocationId)
          throw new SupervisorError();
        await writePrivateJson(join(directory, 'credential.json'), {
          ...credential,
          invocationId: state.invocationId,
        });
      } catch {
        await this.lost(job, 'dispatchUncertain', invocationId);
      }
      return;
    }
    const state = await this.options.units.inspect(spec);
    if (!state || !state.active || state.invocationId !== job.invocationId) {
      await this.lost(job, 'runnerLost');
      return;
    }
    if ((await readPrivateJson(directory, 'credential.json')) === null) {
      await this.lost(job, 'dispatchUncertain');
      return;
    }
    if (job.status === 'cancelPending' && (await readPrivateJson(directory, 'stop.json')) === null)
      await writePrivateJson(join(directory, 'stop.json'), {});
  }
}
