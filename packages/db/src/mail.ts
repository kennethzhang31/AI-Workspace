import { randomUUID } from 'node:crypto';
import {
  DEFAULT_MAIL_SETTINGS,
  MAIL_LIMITS,
  type MailAccount,
  type MailAccountInput,
  type MailAddress,
  type MailAttachment,
  type MailFolderRole,
  type MailListQuery,
  type MailMessage,
  type MailMessageSummary,
  type MailSettings,
  type MailUpload,
  mailSettingsInput,
  WorkspaceError,
} from '@ai-workspace/shared';
import type Database from 'better-sqlite3';

export type MailFolders = Partial<Record<MailFolderRole, string>>;
/** What sync knows about one server copy before its body is downloaded. */
export interface MailHeader {
  accountId: string;
  folder: MailFolderRole;
  uid: number;
  uidValidity: string;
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
export interface MailBody {
  text: string;
  html: string | null;
  attachments: MailAttachment[];
}

const accountColumns =
  'id, name, email, username, imap_host AS imapHost, imap_port AS imapPort, smtp_host AS smtpHost, smtp_port AS smtpPort, synced_at AS syncedAt, last_error AS lastError, created_at AS createdAt';
const summaryColumns =
  'id, account_id, thread_id, folder, subject, from_json, to_json, cc_json, date, snippet, seen, flagged, attachments, body_text';
type Row = Record<string, unknown>;
const summary = (row: Row): MailMessageSummary => ({
  id: row.id as string,
  accountId: row.account_id as string,
  threadId: row.thread_id as string,
  folder: row.folder as MailFolderRole,
  subject: row.subject as string,
  from: row.from_json ? JSON.parse(row.from_json as string) : null,
  to: JSON.parse(row.to_json as string),
  cc: JSON.parse(row.cc_json as string),
  date: row.date as string,
  snippet: row.snippet as string,
  seen: row.seen === 1,
  flagged: row.flagged === 1,
  hasAttachments: (row.attachments as string) !== '[]',
});
const message = (row: Row): MailMessage => ({
  ...summary(row),
  messageId: (row.message_id as string | null) ?? null,
  inReplyTo: (row.in_reply_to as string | null) ?? null,
  references: JSON.parse(row.refs as string),
  text: (row.body_text as string | null) ?? '',
  html: (row.body_html as string | null) ?? null,
  attachments: JSON.parse(row.attachments as string),
});
export const snippetOf = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 200);

export class MailStore {
  constructor(
    private readonly sql: Database.Database,
    private readonly now: () => Date,
  ) {}
  private timestamp() {
    return this.now().toISOString();
  }
  accounts(): MailAccount[] {
    return this.sql
      .prepare(`SELECT ${accountColumns} FROM mail_accounts ORDER BY created_at`)
      .all() as MailAccount[];
  }
  account(id: string): MailAccount & { folders: MailFolders } {
    const row = this.sql
      .prepare(`SELECT ${accountColumns}, folders FROM mail_accounts WHERE id=?`)
      .get(id) as (MailAccount & { folders: string }) | undefined;
    if (!row) throw new WorkspaceError(404, 'Mail account not found');
    return { ...row, folders: JSON.parse(row.folders) };
  }
  createAccount(id: string, input: Omit<MailAccountInput, 'password'>, folders: MailFolders) {
    this.sql
      .prepare(
        'INSERT INTO mail_accounts (id,name,email,username,imap_host,imap_port,smtp_host,smtp_port,folders,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        id,
        input.name,
        input.email,
        input.username,
        input.imapHost,
        input.imapPort,
        input.smtpHost,
        input.smtpPort,
        JSON.stringify(folders),
        this.timestamp(),
      );
    return this.account(id);
  }
  deleteAccount(id: string) {
    this.account(id);
    this.sql.prepare('DELETE FROM mail_accounts WHERE id=?').run(id);
  }
  syncFinished(id: string, error: string | null) {
    this.sql
      .prepare('UPDATE mail_accounts SET last_error=?, synced_at=COALESCE(?, synced_at) WHERE id=?')
      .run(error, error ? null : this.timestamp(), id);
  }
  /** Server copies already mirrored for a folder, by uid. */
  known(accountId: string, folder: MailFolderRole) {
    const rows = this.sql
      .prepare(
        'SELECT id, uid, uid_validity AS uidValidity, seen, flagged, body_text IS NOT NULL AS hasBody FROM mail_messages WHERE account_id=? AND folder=?',
      )
      .all(accountId, folder) as {
      id: string;
      uid: number;
      uidValidity: string;
      seen: number;
      flagged: number;
      hasBody: number;
    }[];
    return new Map(rows.map((row) => [row.uid, row]));
  }
  /**
   * Drops copies the server no longer has among those dated since the sync window opened
   * (older ones were loaded on demand and are not relisted), or every copy when UIDVALIDITY changed.
   */
  prune(
    accountId: string,
    folder: MailFolderRole,
    uidValidity: string,
    present: Set<number>,
    since: string,
  ) {
    const rows = this.sql
      .prepare(
        'SELECT id, uid, uid_validity AS v, date FROM mail_messages WHERE account_id=? AND folder=?',
      )
      .all(accountId, folder) as { id: string; uid: number; v: string; date: string }[];
    const remove = this.sql.prepare('DELETE FROM mail_messages WHERE id=?');
    this.sql.transaction(() => {
      for (const row of rows)
        if (row.v !== uidValidity || (row.date >= since && !present.has(row.uid)))
          remove.run(row.id);
    })();
  }
  oldest(accountId: string, folder: MailFolderRole): string | null {
    const row = this.sql
      .prepare('SELECT MIN(date) AS date FROM mail_messages WHERE account_id=? AND folder=?')
      .get(accountId, folder) as { date: string | null };
    return row.date;
  }
  private threadOf(header: MailHeader) {
    // Join the parent's thread when we have it; otherwise the root of References names it.
    for (const parent of [header.inReplyTo, ...header.references.slice().reverse()]) {
      if (!parent) continue;
      const row = this.sql
        .prepare('SELECT thread_id FROM mail_messages WHERE account_id=? AND message_id=? LIMIT 1')
        .get(header.accountId, parent) as { thread_id: string } | undefined;
      if (row) return row.thread_id;
    }
    return header.references[0] ?? header.inReplyTo ?? header.messageId ?? randomUUID();
  }
  insert(header: MailHeader, body: MailBody | null): string {
    const id = randomUUID();
    this.sql
      .prepare(
        `INSERT INTO mail_messages (id,account_id,folder,uid,uid_validity,thread_id,message_id,in_reply_to,refs,subject,from_json,to_json,cc_json,date,snippet,seen,flagged,size,body_text,body_html,attachments)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        header.accountId,
        header.folder,
        header.uid,
        header.uidValidity,
        this.threadOf(header),
        header.messageId,
        header.inReplyTo,
        JSON.stringify(header.references),
        header.subject,
        header.from ? JSON.stringify(header.from) : null,
        JSON.stringify(header.to),
        JSON.stringify(header.cc),
        header.date,
        body ? snippetOf(body.text) : '',
        header.seen ? 1 : 0,
        header.flagged ? 1 : 0,
        header.size,
        body?.text ?? null,
        body?.html ?? null,
        JSON.stringify(body?.attachments ?? []),
      );
    return id;
  }
  setBody(id: string, body: MailBody) {
    this.sql
      .prepare(
        'UPDATE mail_messages SET body_text=?, body_html=?, attachments=?, snippet=? WHERE id=?',
      )
      .run(body.text, body.html, JSON.stringify(body.attachments), snippetOf(body.text), id);
  }
  setFlags(id: string, flags: { seen?: boolean; flagged?: boolean }) {
    if (flags.seen !== undefined)
      this.sql.prepare('UPDATE mail_messages SET seen=? WHERE id=?').run(flags.seen ? 1 : 0, id);
    if (flags.flagged !== undefined)
      this.sql
        .prepare('UPDATE mail_messages SET flagged=? WHERE id=?')
        .run(flags.flagged ? 1 : 0, id);
  }
  remove(id: string) {
    this.sql.prepare('DELETE FROM mail_messages WHERE id=?').run(id);
  }
  /** Server identity of one mirrored copy. */
  location(id: string) {
    const row = this.sql
      .prepare(
        'SELECT account_id AS accountId, folder, uid, size, body_text IS NOT NULL AS hasBody FROM mail_messages WHERE id=?',
      )
      .get(id) as
      | { accountId: string; folder: MailFolderRole; uid: number; size: number; hasBody: number }
      | undefined;
    if (!row) throw new WorkspaceError(404, 'Message not found');
    return row;
  }
  find(accountId: string, folder: MailFolderRole, messageId: string): string | null {
    const row = this.sql
      .prepare('SELECT id FROM mail_messages WHERE account_id=? AND folder=? AND message_id=?')
      .get(accountId, folder, messageId) as { id: string } | undefined;
    return row?.id ?? null;
  }
  list(query: MailListQuery) {
    const where = ['1=1'],
      params: unknown[] = [];
    // Starred spans every folder but Trash, like a saved search.
    if (query.starred) where.push("flagged=1 AND folder<>'trash'");
    else where.push('folder=?') && params.push(query.folder);
    if (query.accountId) where.push('account_id=?') && params.push(query.accountId);
    if (query.before) where.push('date<?') && params.push(query.before);
    if (query.q) {
      const like = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(
        "(subject LIKE ? ESCAPE '\\' OR from_json LIKE ? ESCAPE '\\' OR to_json LIKE ? ESCAPE '\\' OR body_text LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like, like);
    }
    const rows = this.sql
      .prepare(
        `SELECT ${summaryColumns} FROM mail_messages WHERE ${where.join(' AND ')} ORDER BY date DESC LIMIT ?`,
      )
      .all(...params, MAIL_LIMITS.pageSize + 1) as Row[];
    const messages = rows.slice(0, MAIL_LIMITS.pageSize).map(summary);
    return {
      messages,
      nextCursor: rows.length > MAIL_LIMITS.pageSize ? (messages.at(-1)?.date ?? null) : null,
    };
  }
  message(id: string): MailMessage {
    const row = this.sql.prepare('SELECT * FROM mail_messages WHERE id=?').get(id) as
      | Row
      | undefined;
    if (!row) throw new WorkspaceError(404, 'Message not found');
    return message(row);
  }
  /** One conversation, oldest first, with one entry per Message-ID across folders. */
  thread(threadId: string): MailMessage[] {
    const rows = this.sql
      .prepare(
        "SELECT * FROM mail_messages WHERE thread_id=? ORDER BY date, CASE folder WHEN 'inbox' THEN 0 WHEN 'sent' THEN 1 ELSE 2 END",
      )
      .all(threadId) as Row[];
    const seen = new Set<string>();
    return rows.map(message).filter((item) => {
      if (!item.messageId) return true;
      if (seen.has(item.messageId)) return false;
      seen.add(item.messageId);
      return true;
    });
  }
  /** Your recent sent mail with bodies, preferring messages to this recipient. */
  styleExamples(
    accountId: string,
    recipient: string | null,
    limit: number = MAIL_LIMITS.styleExamples,
  ) {
    const rows = this.sql
      .prepare(
        `SELECT * FROM mail_messages WHERE account_id=? AND folder='sent' AND body_text IS NOT NULL AND body_text<>''
         ORDER BY (to_json LIKE ?) DESC, date DESC LIMIT ?`,
      )
      .all(accountId, recipient ? `%"${recipient}"%` : '', limit) as Row[];
    return rows.map(message);
  }
  settings(): MailSettings {
    const row = this.sql.prepare("SELECT value FROM app_settings WHERE key='mail'").get() as
      | { value: string }
      | undefined;
    const parsed = row ? mailSettingsInput.safeParse(JSON.parse(row.value)) : null;
    return parsed?.success ? parsed.data : DEFAULT_MAIL_SETTINGS;
  }
  setSettings(input: unknown): MailSettings {
    const value = mailSettingsInput.parse(input);
    this.sql
      .prepare(
        "INSERT INTO app_settings (key, value, updated_at) VALUES ('mail', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
      )
      .run(JSON.stringify(value), this.timestamp());
    return value;
  }
  addUpload(filename: string, contentType: string, content: Buffer): MailUpload {
    const id = randomUUID();
    this.sql
      .prepare('INSERT INTO mail_uploads VALUES (?,?,?,?,?)')
      .run(id, filename, contentType, content, this.timestamp());
    return { id, filename, contentType, size: content.byteLength };
  }
  uploads(ids: string[]) {
    return ids.map((id) => {
      const row = this.sql
        .prepare(
          'SELECT filename, content_type AS contentType, content FROM mail_uploads WHERE id=?',
        )
        .get(id) as { filename: string; contentType: string; content: Buffer } | undefined;
      if (!row) throw new WorkspaceError(404, 'Attachment upload not found');
      return row;
    });
  }
  removeUploads(ids: string[]) {
    const remove = this.sql.prepare('DELETE FROM mail_uploads WHERE id=?');
    for (const id of ids) remove.run(id);
  }
}
