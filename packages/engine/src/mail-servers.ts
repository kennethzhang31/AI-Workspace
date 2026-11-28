import type { MailFolders } from '@ai-workspace/db';
import type { MailAccount, MailAddress, MailAttachment } from '@ai-workspace/shared';
import { Entry } from '@napi-rs/keyring';
import { ImapFlow, type SearchObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';

/** One server copy as listed by IMAP, before its body is downloaded. */
export interface ServerHeader {
  uid: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  subject: string;
  from: MailAddress | null;
  to: MailAddress[];
  cc: MailAddress[];
  date: string;
  seen: boolean;
  flagged: boolean;
  size: number;
}
export interface ServerSearch {
  since?: Date;
  before?: Date;
  text?: string;
}
/** The IMAP operations mail needs; the seam tests replace. */
export interface MailConnection {
  folders(): Promise<MailFolders>;
  headers(
    path: string,
    search: ServerSearch,
    limit?: number,
  ): Promise<{ uidValidity: string; headers: ServerHeader[] }>;
  sources(path: string, uids: number[]): Promise<Map<number, Buffer>>;
  setFlags(path: string, uid: number, flags: { seen?: boolean; flagged?: boolean }): Promise<void>;
  move(path: string, uid: number, to: string): Promise<void>;
  append(path: string, raw: Buffer, flags: string[]): Promise<void>;
  /** Only for superseded drafts; mail is never deleted, only moved to Trash. */
  remove(path: string, uid: number): Promise<void>;
  close(): Promise<void>;
}
export type Credentials = Pick<
  MailAccount,
  'username' | 'imapHost' | 'imapPort' | 'smtpHost' | 'smtpPort'
> & { password: string };
export interface MailServers {
  connect(account: Credentials): Promise<MailConnection>;
  /** Calls onNew whenever INBOX grows; returns a stop function. */
  watch(account: Credentials, onNew: () => void, onError: (error: unknown) => void): () => void;
  verifySmtp(account: Credentials): Promise<void>;
  send(account: Credentials, envelope: { from: string; to: string[] }, raw: Buffer): Promise<void>;
}
export interface MailSecrets {
  get(accountId: string): string | null;
  set(accountId: string, password: string): void;
  delete(accountId: string): void;
}

export interface ParsedMail {
  text: string;
  html: string | null;
  attachments: (MailAttachment & { content: Buffer })[];
}
export async function parseSource(source: Buffer): Promise<ParsedMail> {
  const parsed = await simpleParser(source, { skipImageLinks: true });
  return {
    text: parsed.text ?? '',
    html: typeof parsed.html === 'string' ? parsed.html : null,
    attachments: parsed.attachments.map((item, index) => ({
      index,
      filename: item.filename ?? `attachment-${index + 1}`,
      contentType: item.contentType,
      size: item.size,
      content: item.content,
    })),
  };
}

const service = 'ai-workspace-mail';
export const keyringSecrets: MailSecrets = {
  get: (id) => new Entry(service, id).getPassword() ?? null,
  set: (id, password) => new Entry(service, id).setPassword(password),
  delete: (id) => {
    new Entry(service, id).deletePassword();
  },
};

const addresses = (list?: { name?: string; address?: string }[]): MailAddress[] =>
  (list ?? [])
    .filter((item) => item.address)
    .map((item) => ({ name: item.name ?? '', address: item.address ?? '' }));
const messageIds = (value: string) => value.match(/<[^<>\s]+>/g) ?? [];
function headerLine(headers: Buffer | undefined, name: string) {
  const unfolded = (headers?.toString('utf8') ?? '').replace(/\r?\n[ \t]+/g, ' ');
  return new RegExp(`^${name}:(.*)$`, 'im').exec(unfolded)?.[1]?.trim() ?? '';
}
function imap(account: Credentials) {
  return new ImapFlow({
    host: account.imapHost,
    port: account.imapPort,
    secure: account.imapPort === 993,
    auth: { user: account.username, pass: account.password },
    logger: false,
  });
}
function smtp(account: Credentials) {
  return nodemailer.createTransport({
    host: account.smtpHost,
    port: account.smtpPort,
    secure: account.smtpPort === 465,
    auth: { user: account.username, pass: account.password },
  });
}

export const imapServers: MailServers = {
  async connect(account) {
    const client = imap(account);
    await client.connect();
    const locked = async <T>(path: string, fn: () => Promise<T>) => {
      const lock = await client.getMailboxLock(path);
      try {
        return await fn();
      } finally {
        lock.release();
      }
    };
    return {
      async folders() {
        const folders: MailFolders = { inbox: 'INBOX' };
        const list = await client.list();
        const use = (flag: string) => list.find((item) => item.specialUse === flag)?.path;
        folders.sent = use('\\Sent');
        folders.drafts = use('\\Drafts');
        folders.trash = use('\\Trash');
        // Gmail has no Archive folder; archiving there means leaving only All Mail.
        folders.archive = use('\\Archive') ?? use('\\All');
        return folders;
      },
      headers: (path, search, limit) =>
        locked(path, async () => {
          const mailbox = client.mailbox;
          const uidValidity = String(mailbox ? mailbox.uidValidity : '');
          const criteria: SearchObject = {};
          if (search.since) criteria.since = search.since;
          if (search.before) criteria.before = search.before;
          if (search.text) criteria.text = search.text;
          if (!Object.keys(criteria).length) criteria.all = true;
          let uids = ((await client.search(criteria, { uid: true })) || []).sort((a, b) => a - b);
          if (limit) uids = uids.slice(-limit);
          const headers: ServerHeader[] = [];
          if (!uids.length) return { uidValidity, headers };
          for await (const item of client.fetch(
            uids,
            { uid: true, envelope: true, flags: true, size: true, headers: ['references'] },
            { uid: true },
          )) {
            const envelope = item.envelope;
            headers.push({
              uid: item.uid,
              messageId: envelope?.messageId ?? null,
              inReplyTo: envelope?.inReplyTo ?? null,
              references: messageIds(headerLine(item.headers, 'references')),
              subject: envelope?.subject ?? '',
              from: addresses(envelope?.from)[0] ?? null,
              to: addresses(envelope?.to),
              cc: addresses(envelope?.cc),
              date: (envelope?.date ?? new Date(0)).toISOString(),
              seen: item.flags?.has('\\Seen') ?? false,
              flagged: item.flags?.has('\\Flagged') ?? false,
              size: item.size ?? 0,
            });
          }
          return { uidValidity, headers };
        }),
      sources: (path, uids) =>
        locked(path, async () => {
          const sources = new Map<number, Buffer>();
          if (!uids.length) return sources;
          for await (const item of client.fetch(uids, { uid: true, source: true }, { uid: true }))
            if (item.source) sources.set(item.uid, item.source);
          return sources;
        }),
      setFlags: (path, uid, flags) =>
        locked(path, async () => {
          for (const [flag, on] of [
            ['\\Seen', flags.seen],
            ['\\Flagged', flags.flagged],
          ] as const) {
            if (on === undefined) continue;
            if (on) await client.messageFlagsAdd(String(uid), [flag], { uid: true });
            else await client.messageFlagsRemove(String(uid), [flag], { uid: true });
          }
        }),
      move: (path, uid, to) =>
        locked(path, async () => {
          await client.messageMove(String(uid), to, { uid: true });
        }),
      async append(path, raw, flags) {
        await client.append(path, raw, flags);
      },
      remove: (path, uid) =>
        locked(path, async () => {
          await client.messageDelete(String(uid), { uid: true });
        }),
      async close() {
        await client.logout().catch(() => client.close());
      },
    };
  },
  watch(account, onNew, onError) {
    let stopped = false,
      client: ImapFlow | null = null,
      retry: NodeJS.Timeout | undefined;
    const start = async () => {
      if (stopped) return;
      client = imap(account);
      // ImapFlow IDLEs on the open mailbox and reports growth as `exists`.
      client.on('exists', () => onNew());
      client.on('close', () => {
        if (!stopped) retry = setTimeout(() => void start(), 60_000);
      });
      client.on('error', onError);
      try {
        await client.connect();
        await client.mailboxOpen('INBOX');
      } catch (error) {
        onError(error);
        client.close();
      }
    };
    void start();
    return () => {
      stopped = true;
      clearTimeout(retry);
      client?.close();
    };
  },
  async verifySmtp(account) {
    await smtp(account).verify();
  },
  async send(account, envelope, raw) {
    await smtp(account).sendMail({ envelope, raw });
  },
};
