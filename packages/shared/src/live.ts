import { z } from 'zod';
import { tokenUsageSchema } from './agent.js';

/**
 * Live session agents in runner units. The engine queues commands that the runner long-polls;
 * the runner reports through its durable outbox as `live` events on the sequenced message
 * endpoint, so each event is applied exactly once with its receipt.
 */
const unicode = z.string().refine((s) => !/[\uD800-\uDFFF]/u.test(s), 'Invalid Unicode');
/** Text inside one event, chunked so the serialized envelope stays under 16 KiB. */
export const LIVE_CHUNK_BYTES = 8 * 1024;
export const LIVE_LIMITS = {
  /** Long-poll for commands. */
  commandWaitMs: 25_000,
  /** Serialized command response budget, below the 64 KiB body bound. */
  commandBytes: 60 * 1024,
  /** Runner credentials; a busy runner renews before expiry. */
  credentialMs: 12 * 60 * 60 * 1000,
  /** How long an approval request stays answerable. */
  approvalMs: 12 * 60 * 60 * 1000,
} as const;

const toolSet = z
  .object({
    role: z.enum(['coordinator', 'worker']),
    maxWaitSec: z.number().int().min(1).max(3600),
  })
  .strict();
export const liveTurnCommand = z
  .object({
    type: z.literal('turn'),
    turnId: z.string().uuid(),
    text: unicode.max(20_000),
    cwd: z.string().min(1).max(4096),
    permission: z.enum(['ask', 'auto']),
    model: z.string().max(120).nullable(),
    effort: z.string().max(20).nullable(),
    instructions: unicode.max(48 * 1024),
    restrictions: z.object({ readOnly: z.boolean() }).strict().nullable(),
    threadId: z.string().min(1).max(200).nullable(),
    tools: toolSet.nullable(),
    /**
     * Only on turns that pick a skill. An older runner's strict parse rejects the whole poll
     * response, not just this command, so it retries the same cursor and stops receiving commands
     * (stop included). Upgrade runner units before enabling skills on runner-hosted sessions.
     */
    skill: z
      .object({ name: z.string().min(1).max(100), path: z.string().min(1).max(4096) })
      .strict()
      .optional(),
  })
  .strict();
export const liveCommandInput = z.discriminatedUnion('type', [
  liveTurnCommand,
  z.object({ type: z.literal('stop'), turnId: z.string().uuid() }).strict(),
  z.object({ type: z.literal('shutdown') }).strict(),
]);
export type LiveCommand = z.output<typeof liveCommandInput>;
export type LiveTurnCommand = z.output<typeof liveTurnCommand>;
export const liveCommandsResponse = z
  .object({
    commands: z
      .array(
        z.object({ id: z.number().int().positive().safe(), command: liveCommandInput }).strict(),
      )
      .max(64),
  })
  .strict();

const key = z.string().min(1).max(300);
const chunk = unicode.max(LIVE_CHUNK_BYTES);
const itemData = z.record(
  z.string().max(64),
  z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]),
);
/** The `data` of a runner event with kind `live`. */
export const liveEventInput = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('thread'),
      turnId: z.string().uuid(),
      threadId: z.string().min(1).max(200),
      model: z.string().max(200).nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal('item'),
      turnId: z.string().uuid(),
      update: z
        .object({
          key,
          kind: z.enum(['assistant', 'reasoning', 'command', 'fileChange', 'tool', 'notice']),
          status: z.enum(['running', 'complete', 'failed', 'declined']),
          text: chunk,
          detail: chunk.nullable().optional(),
          data: itemData.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal('delta'),
      turnId: z.string().uuid(),
      key,
      kind: z.enum(['assistant', 'reasoning', 'command']),
      text: chunk,
    })
    .strict(),
  /** The runtime stopped waiting for an approval (turn stopped or ended). */
  z
    .object({ type: z.literal('approvalSettled'), requestId: z.string().min(1).max(200) })
    .strict(),
  z
    .object({
      type: z.literal('turnEnded'),
      turnId: z.string().uuid(),
      /** `refused`: a picked skill was not offered, so nothing was sent. Not a failure. */
      outcome: z.enum(['completed', 'interrupted', 'failed', 'refused']),
      error: unicode.max(2000).nullable(),
      /** Absent from older runner units. */
      usage: tokenUsageSchema.optional(),
    })
    .strict(),
  /** The runner exits on idle or shutdown; its run ends. */
  z
    .object({ type: z.literal('exiting') })
    .strict(),
]);
export type LiveEvent = z.output<typeof liveEventInput>;
/** The operation of a live approval request; its canonical hash is the approval fingerprint. */
export const liveApprovalOperation = z
  .object({
    kind: z.literal('liveApproval'),
    turnId: z.string().uuid(),
    key,
    action: z.enum(['command', 'fileChange', 'tool']),
    title: unicode.max(1000),
    detail: chunk.nullable(),
    data: itemData,
  })
  .strict();

export const liveToolCallInput = z
  .object({
    callId: z.string().min(1).max(200),
    name: z.string().min(1).max(64),
    arguments: z.record(z.string(), z.unknown()),
  })
  .strict();
export const liveToolResultInput = z
  .object({
    text: z.string().max(32_000),
    isError: z.boolean().optional(),
  })
  .strict();
export type LiveToolResultMessage = z.output<typeof liveToolResultInput>;

/** Splits text so each piece, JSON-encoded, stays within `bytes`. */
export function chunkText(text: string, bytes = LIVE_CHUNK_BYTES): string[] {
  const pieces: string[] = [];
  let current = '';
  let size = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    // Bytes the character takes inside a JSON string.
    const width =
      code === 0x22 || code === 0x5c
        ? 2
        : code < 0x20
          ? 6
          : code < 0x80
            ? 1
            : code < 0x800
              ? 2
              : code < 0x10000
                ? 3
                : 4;
    if (size + width > bytes && current) {
      pieces.push(current);
      current = '';
      size = 0;
    }
    current += character;
    size += width;
  }
  if (current) pieces.push(current);
  return pieces;
}
