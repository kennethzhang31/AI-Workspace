import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  MAX_EVENT_BYTES,
  type RunnerAck,
  type RunnerMessage,
  type RunnerRecord,
  type RunnerScope,
  runnerAckInput,
  runnerMessageInput,
  runnerRecordInput,
} from '@ai-workspace/shared';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { type RunnerClient, scopeInput } from './client.js';
import { OutboxUnavailable, RunnerTransportError } from './errors.js';

export interface OutboxOptions {
  filename: string;
  scope: RunnerScope;
  maxMessages?: number;
  maxBytes?: number;
  maxPages?: number;
}
export interface DeliveryResult {
  delivered: number;
  remaining: number;
}
const positive = z.number().int().positive().safe();
const metadataInput = scopeInput
  .extend({
    maxMessages: positive,
    maxBytes: positive,
    maxPages: positive.min(4).max(1_000_000),
    nextSequence: z
      .number()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER + 1)
      .refine(Number.isInteger),
  })
  .strict();
type Metadata = z.infer<typeof metadataInput>;
const rowInput = z.object({ sequence: positive, payload: z.string(), bytes: positive }).strict();

function secureFile(filename: string, existing: boolean): void {
  let fd: number | undefined;
  try {
    if (!existing) {
      try {
        fd = openSync(
          filename,
          constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
          0o600,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const stat = lstatSync(filename);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
      throw new Error();
    if (fd === undefined) fd = openSync(filename, constants.O_RDWR | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export class RunnerOutbox {
  readonly scope: Readonly<RunnerScope>;
  private readonly db: Database.Database;
  private draining = false;

  constructor(options: OutboxOptions, existingOnly = false) {
    let db: Database.Database | undefined;
    try {
      secureFile(options.filename, existingOnly);
      db = new Database(options.filename, { fileMustExist: true, timeout: 0 });
      this.db = db;
      db.pragma('trusted_schema = OFF');
      db.pragma('journal_mode = DELETE');
      db.pragma('synchronous = FULL');
      db.pragma('cache_size = -256');
      db.pragma('journal_size_limit = 0');
      const present = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_metadata'")
        .get();
      if (!present) {
        if (existingOnly || db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get())
          throw new Error();
        const meta = metadataInput.parse({
          ...options.scope,
          maxMessages: options.maxMessages ?? 256,
          maxBytes: options.maxBytes ?? 1024 * 1024,
          maxPages: options.maxPages ?? 512,
          nextSequence: 1,
        });
        db.pragma(`max_page_count = ${meta.maxPages}`);
        db.transaction(() => {
          db?.exec(
            'CREATE TABLE runner_metadata (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL); CREATE TABLE runner_messages (sequence INTEGER PRIMARY KEY, payload TEXT NOT NULL, bytes INTEGER NOT NULL);',
          );
          db?.prepare('INSERT INTO runner_metadata VALUES (1, ?)').run(JSON.stringify(meta));
        }).immediate();
      }
      const meta = this.metadata();
      if (!existingOnly) {
        const requested = metadataInput.parse({
          ...options.scope,
          maxMessages: options.maxMessages ?? 256,
          maxBytes: options.maxBytes ?? 1024 * 1024,
          maxPages: options.maxPages ?? 512,
          nextSequence: meta.nextSequence,
        });
        if (JSON.stringify(requested) !== JSON.stringify(meta)) throw new Error();
      }
      this.scope = Object.freeze(
        scopeInput.parse({ runId: meta.runId, incarnationId: meta.incarnationId }),
      );
      if (
        Number(db.pragma(`max_page_count = ${meta.maxPages}`, { simple: true })) !== meta.maxPages
      )
        throw new Error();
      if (db.pragma('quick_check', { simple: true }) !== 'ok') throw new Error();
      this.validateRows(meta);
    } catch {
      db?.close();
      throw new OutboxUnavailable();
    }
  }

  static openExisting(filename: string): RunnerOutbox {
    // Scope and all capacities come exclusively from validated existing metadata.
    return new RunnerOutbox({ filename, scope: { runId: '', incarnationId: '' } }, true);
  }

  private metadata(): Metadata {
    const rows = this.db.prepare('SELECT id, payload FROM runner_metadata').all() as {
      id: number;
      payload: string;
    }[];
    if (rows.length !== 1 || rows[0]?.id !== 1) throw new Error();
    const meta = metadataInput.parse(JSON.parse(rows[0].payload));
    if (
      this.scope &&
      (meta.runId !== this.scope.runId || meta.incarnationId !== this.scope.incarnationId)
    )
      throw new Error();
    return meta;
  }

  private decode(row: unknown, meta: Metadata): RunnerMessage {
    const stored = rowInput.parse(row);
    if (Buffer.byteLength(stored.payload) !== stored.bytes || stored.bytes > MAX_EVENT_BYTES)
      throw new Error();
    const message = runnerMessageInput.parse(JSON.parse(stored.payload));
    if (
      message.sequence !== stored.sequence ||
      message.runId !== meta.runId ||
      message.incarnationId !== meta.incarnationId ||
      message.sequence >= meta.nextSequence
    )
      throw new Error();
    return message;
  }

  private validateRows(meta: Metadata): void {
    const rows = this.db
      .prepare('SELECT sequence, payload, bytes FROM runner_messages ORDER BY sequence')
      .all();
    let bytes = 0;
    for (const row of rows) {
      this.decode(row, meta);
      bytes += rowInput.parse(row).bytes;
    }
    if (rows.length > meta.maxMessages || bytes > meta.maxBytes) throw new Error();
  }

  enqueue(record: RunnerRecord): RunnerMessage {
    try {
      if (this.draining) throw new Error();
      const validated = runnerRecordInput.parse(record);
      return this.db
        .transaction(() => {
          const meta = this.metadata();
          this.validateRows(meta);
          const message = runnerMessageInput.parse({
            ...validated,
            ...this.scope,
            sequence: meta.nextSequence,
          });
          const payload = JSON.stringify(message);
          const bytes = Buffer.byteLength(payload);
          const totals = this.db
            .prepare(
              'SELECT count(*) AS count, coalesce(sum(bytes),0) AS bytes FROM runner_messages',
            )
            .get() as { count: number; bytes: number };
          if (
            bytes > MAX_EVENT_BYTES ||
            totals.count >= meta.maxMessages ||
            totals.bytes + bytes > meta.maxBytes
          )
            throw new Error();
          this.db
            .prepare('INSERT INTO runner_messages VALUES (?, ?, ?)')
            .run(message.sequence, payload, bytes);
          this.db
            .prepare('UPDATE runner_metadata SET payload=? WHERE id=1')
            .run(JSON.stringify({ ...meta, nextSequence: message.sequence + 1 }));
          return message;
        })
        .immediate();
    } catch {
      throw new OutboxUnavailable();
    }
  }

  peek(): RunnerMessage | null {
    try {
      const meta = this.metadata();
      this.validateRows(meta);
      const row = this.db
        .prepare('SELECT sequence, payload, bytes FROM runner_messages ORDER BY sequence LIMIT 1')
        .get();
      return row ? this.decode(row, meta) : null;
    } catch {
      throw new OutboxUnavailable();
    }
  }

  get pendingCount(): number {
    try {
      this.validateRows(this.metadata());
      return (
        this.db.prepare('SELECT count(*) AS count FROM runner_messages').get() as { count: number }
      ).count;
    } catch {
      throw new OutboxUnavailable();
    }
  }

  private acknowledge(acknowledgement: RunnerAck): void {
    const ack = runnerAckInput.parse(acknowledgement);
    const oldest = this.peek();
    if (
      !oldest ||
      ack.runId !== oldest.runId ||
      ack.incarnationId !== oldest.incarnationId ||
      ack.acceptedSequence !== oldest.sequence
    )
      throw new OutboxUnavailable();
    this.db.prepare('DELETE FROM runner_messages WHERE sequence=?').run(oldest.sequence);
  }

  async deliver(
    client: RunnerClient,
    options: { maxMessages?: number; deadlineMs?: number; signal?: AbortSignal } = {},
  ): Promise<DeliveryResult> {
    if (this.draining) throw new OutboxUnavailable('Outbox is already draining');
    const maxMessages = options.maxMessages ?? 256;
    const deadlineMs = options.deadlineMs ?? 30_000;
    if (
      !Number.isSafeInteger(maxMessages) ||
      maxMessages < 1 ||
      !Number.isSafeInteger(deadlineMs) ||
      deadlineMs < 1
    )
      throw new OutboxUnavailable('Invalid delivery bounds');
    if (
      client.scope.runId !== this.scope.runId ||
      client.scope.incarnationId !== this.scope.incarnationId
    )
      throw new OutboxUnavailable('Runner scope mismatch');
    this.draining = true;
    const deadline = performance.now() + deadlineMs;
    let delivered = 0;
    try {
      while (delivered < maxMessages) {
        if (options.signal?.aborted || performance.now() >= deadline)
          throw new RunnerTransportError('Delivery deadline exceeded or cancelled');
        this.db.exec('BEGIN IMMEDIATE');
        try {
          const message = this.peek();
          if (!message) {
            this.db.exec('COMMIT');
            break;
          }
          const ack = await client.send(message, {
            timeoutMs: deadline - performance.now(),
            signal: options.signal,
          });
          if (options.signal?.aborted) throw new RunnerTransportError('Delivery cancelled');
          this.acknowledge(ack);
          this.db.exec('COMMIT');
          delivered++;
        } catch (error) {
          if (this.db.inTransaction) this.db.exec('ROLLBACK');
          throw error;
        }
      }
      return { delivered, remaining: this.pendingCount };
    } catch (error) {
      if (error instanceof RunnerTransportError || error instanceof OutboxUnavailable) throw error;
      throw new OutboxUnavailable();
    } finally {
      this.draining = false;
    }
  }

  close(): void {
    if (this.draining) throw new OutboxUnavailable('Outbox is draining');
    try {
      this.db.close();
    } catch {
      throw new OutboxUnavailable();
    }
  }
}
