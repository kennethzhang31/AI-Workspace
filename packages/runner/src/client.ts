import {
  type ApprovalConsumptionReceipt,
  type ApprovalObservation,
  approvalConsumptionInput,
  approvalConsumptionReceiptInput,
  approvalObservationInput,
  LIVE_LIMITS,
  type LiveToolResultMessage,
  liveCommandsResponse,
  liveToolCallInput,
  liveToolResultInput,
  MAX_BODY_BYTES,
  MAX_EVENT_BYTES,
  type RunnerAck,
  type RunnerMessage,
  type RunnerScope,
  rejectForbiddenJsonKeys,
  requestIdInput,
  runnerAckInput,
  runnerMessageInput,
} from '@ai-workspace/shared';
import { z } from 'zod';
import { RunnerTransportError } from './errors.js';

export const scopeInput = z
  .object({ runId: z.string().uuid(), incarnationId: z.string().uuid() })
  .strict();

export interface RunnerClientOptions {
  engineUrl: string;
  token: string;
  scope: RunnerScope;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export class RunnerClient {
  readonly scope: Readonly<RunnerScope>;
  private readonly base: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof globalThis.fetch;

  constructor(options: RunnerClientOptions) {
    try {
      const url = new URL(options.engineUrl);
      if (
        url.protocol !== 'http:' ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== '/' ||
        /[?#@]/.test(options.engineUrl) ||
        !options.token ||
        /[\r\n]/.test(options.token)
      )
        throw new Error();
      this.base = url.origin;
      this.scope = Object.freeze(scopeInput.parse(options.scope));
      this.token = options.token;
      this.timeoutMs = options.timeoutMs ?? 5000;
      if (
        !Number.isSafeInteger(this.timeoutMs) ||
        this.timeoutMs < 1 ||
        this.timeoutMs > 2_147_483_647
      )
        throw new Error();
      this.fetcher = options.fetch ?? globalThis.fetch;
    } catch {
      throw new RunnerTransportError('Invalid runner client configuration');
    }
  }

  /** For subclasses: one bounded request to the engine. */
  protected call(path: string, body: string | undefined, budgetMs?: number, signal?: AbortSignal) {
    return this.request(path, body, budgetMs, signal);
  }
  private async request(
    path: string,
    body: string | undefined,
    budgetMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const controller = new AbortController();
    const duration = Math.min(this.timeoutMs, budgetMs ?? this.timeoutMs);
    if (!Number.isFinite(duration) || duration <= 0)
      throw new RunnerTransportError('Delivery deadline exceeded');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let cancel: (() => void) | undefined;
    const operation = async () => {
      const response = await this.fetcher(`${this.base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
        body,
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok || response.redirected || !response.body) throw new Error();
      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_BODY_BYTES) throw new Error();
        chunks.push(chunk.value);
      }
      const value: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
      );
      rejectForbiddenJsonKeys(value);
      return value;
    };
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          cancel = () => {
            controller.abort();
            reject(new RunnerTransportError());
          };
          signal?.addEventListener('abort', cancel, { once: true });
          if (signal?.aborted) cancel();
          timer = setTimeout(() => {
            controller.abort();
            reject(new RunnerTransportError());
          }, duration);
        }),
      ]);
    } catch {
      throw new RunnerTransportError();
    } finally {
      clearTimeout(timer);
      if (cancel) signal?.removeEventListener('abort', cancel);
      controller.abort();
      void reader?.cancel().catch(() => {});
    }
  }

  async send(
    message: RunnerMessage,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<RunnerAck> {
    try {
      const parsed = runnerMessageInput.parse(message);
      this.checkScope(parsed);
      const body = JSON.stringify(parsed);
      if (Buffer.byteLength(body) > MAX_EVENT_BYTES) throw new Error();
      const ack = runnerAckInput.parse(
        await this.request('/runner/v1/messages', body, options.timeoutMs, options.signal),
      );
      this.checkScope(ack);
      if (ack.acceptedSequence !== parsed.sequence) throw new Error();
      return ack;
    } catch {
      throw new RunnerTransportError('Runner message was not acknowledged');
    }
  }

  async observeApproval(
    requestId: string,
    expectedFingerprint: string,
  ): Promise<ApprovalObservation> {
    try {
      requestIdInput.parse(requestId);
      z.string()
        .regex(/^[a-fA-F0-9]{64}$/)
        .parse(expectedFingerprint);
      const observation = approvalObservationInput.parse(
        await this.request(
          `/runner/v1/approvals?${new URLSearchParams({ requestId })}`,
          undefined,
          5000,
        ),
      );
      this.checkScope(observation);
      if (observation.requestId !== requestId || observation.fingerprint !== expectedFingerprint)
        throw new Error();
      if (observation.status === 'unavailable' && observation.reason === 'consumed')
        return observation;
      if (Date.parse(observation.expiresAt) <= Date.now()) {
        return {
          ...this.scope,
          requestId,
          fingerprint: expectedFingerprint,
          expiresAt: observation.expiresAt,
          status: 'unavailable',
          reason: 'expired',
        };
      }
      return observation;
    } catch {
      throw new RunnerTransportError('Approval observation unavailable');
    }
  }

  async consumeApproval(
    requestId: string,
    fingerprint: string,
  ): Promise<ApprovalConsumptionReceipt> {
    try {
      const input = approvalConsumptionInput.parse({ requestId, fingerprint });
      const startedAt = Date.now();
      const receipt = approvalConsumptionReceiptInput.parse(
        await this.request('/runner/v1/approvals/consume', JSON.stringify(input), 5000),
      );
      this.checkScope(receipt);
      const now = Date.now();
      if (
        receipt.requestId !== requestId ||
        receipt.fingerprint !== fingerprint ||
        Date.parse(receipt.expiresAt) <= now ||
        Date.parse(receipt.consumedAt) < startedAt ||
        Date.parse(receipt.consumedAt) > now
      )
        throw new Error();
      return receipt;
    } catch {
      throw new RunnerTransportError('Approval consumption uncertain or unavailable');
    }
  }

  private checkScope(value: RunnerScope): void {
    if (value.runId !== this.scope.runId || value.incarnationId !== this.scope.incarnationId)
      throw new Error();
  }

  async status(): Promise<string> {
    try {
      const result = z
        .object({
          ...scopeInput.shape,
          status: z.enum([
            'created',
            'running',
            'cancelPending',
            'cancelled',
            'completed',
            'failed',
            'runtimeUnavailable',
          ]),
        })
        .strict()
        .parse(await this.request('/runner/v1/status', undefined, 5000));
      this.checkScope(result);
      return result.status;
    } catch {
      throw new RunnerTransportError('Runner status unavailable');
    }
  }
}

/** Live runner calls; the client's timeout must cover the longest held tool call. */
export class LiveRunnerClient extends RunnerClient {
  /** Waits for commands after `after`; asking past an ID acknowledges it. */
  async liveCommands(after: number, signal?: AbortSignal) {
    try {
      return liveCommandsResponse.parse(
        await this.call(
          `/runner/v1/live/commands?${new URLSearchParams({ after: String(after) })}`,
          undefined,
          LIVE_LIMITS.commandWaitMs + 10_000,
          signal,
        ),
      ).commands;
    } catch {
      throw new RunnerTransportError('Live commands unavailable');
    }
  }
  /** One workspace tool call; a retry with the same call ID never acts twice. */
  async liveTool(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<LiveToolResultMessage> {
    try {
      const body = JSON.stringify(liveToolCallInput.parse({ callId, name, arguments: args }));
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error();
      return liveToolResultInput.parse(
        await this.call('/runner/v1/live/tools', body, 15 * 60_000, signal),
      );
    } catch {
      throw new RunnerTransportError('Workspace tool call unavailable');
    }
  }
  /** A fresh credential for the same scope; the current one stops working. */
  async renewCredential(): Promise<{ token: string; expiresAt: string }> {
    try {
      return z
        .object({
          token: z.string().regex(/^aw_runner_[a-f0-9]{64}$/),
          expiresAt: z.string().datetime(),
        })
        .strict()
        .parse(await this.call('/runner/v1/live/credential', '{}', 5000));
    } catch {
      throw new RunnerTransportError('Credential renewal unavailable');
    }
  }
}

export function createRunnerClient(options: RunnerClientOptions): RunnerClient {
  return new RunnerClient(options);
}
