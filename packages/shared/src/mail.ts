import { z } from 'zod';

export const MAIL_LIMITS = {
  /** Days of mail mirrored on first sync and kept fresh by the sync loop. */
  windowDays: 90,
  /** Larger messages are mirrored as headers only; the body downloads when opened. */
  eagerSourceBytes: 2 * 1024 * 1024,
  /** Largest message source the engine will download at all. */
  sourceBytes: 50 * 1024 * 1024,
  uploadBytes: 25 * 1024 * 1024,
  attachmentsBytes: 25 * 1024 * 1024,
  bodyChars: 200_000,
  pageSize: 50,
  /** Older mail fetched per "load older" request. */
  olderBatch: 100,
  pollMs: 5 * 60_000,
  styleExamples: 5,
  threadCharsForDraft: 24_000,
} as const;

export const mailFolderRole = z.enum(['inbox', 'sent', 'drafts', 'archive', 'trash']);
export type MailFolderRole = z.infer<typeof mailFolderRole>;

const host = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^[a-zA-Z0-9.-]+$/);
const port = z.number().int().min(1).max(65535);
const email = z.string().trim().email().max(320);
export const mailAccountInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    email,
    username: z.string().trim().min(1).max(320),
    /** An app password; stored in the OS keychain, never in the database. */
    password: z.string().min(1).max(1024),
    imapHost: host,
    imapPort: port.default(993),
    smtpHost: host,
    smtpPort: port.default(465),
  })
  .strict();
export type MailAccountInput = z.output<typeof mailAccountInput>;

export interface MailAccount {
  id: string;
  name: string;
  email: string;
  username: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  syncedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface MailAddress {
  name: string;
  address: string;
}
export interface MailAttachment {
  /** Position among the parsed message's attachments. */
  index: number;
  filename: string;
  contentType: string;
  size: number;
}
export interface MailMessageSummary {
  id: string;
  accountId: string;
  threadId: string;
  folder: MailFolderRole;
  subject: string;
  from: MailAddress | null;
  to: MailAddress[];
  cc: MailAddress[];
  date: string;
  snippet: string;
  seen: boolean;
  flagged: boolean;
  hasAttachments: boolean;
}
export interface MailMessage extends MailMessageSummary {
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  text: string;
  /** Unsanitized; the browser sanitizes before rendering. */
  html: string | null;
  attachments: MailAttachment[];
}

export const mailListQuery = z
  .object({
    folder: mailFolderRole.default('inbox'),
    accountId: z.string().uuid().optional(),
    q: z.string().trim().max(200).optional(),
    starred: z.enum(['1']).optional(),
    before: z.string().datetime().optional(),
  })
  .strict();
export type MailListQuery = z.output<typeof mailListQuery>;

export const mailFlagsInput = z
  .object({ seen: z.boolean().optional(), flagged: z.boolean().optional() })
  .strict()
  .refine((value) => value.seen !== undefined || value.flagged !== undefined);
export const mailMoveInput = z.object({ to: z.enum(['archive', 'trash', 'inbox']) }).strict();

const recipients = z.array(email).max(100);
export const mailComposeInput = z
  .object({
    accountId: z.string().uuid(),
    to: recipients,
    cc: recipients.default([]),
    bcc: recipients.default([]),
    subject: z.string().max(998).default(''),
    text: z.string().max(MAIL_LIMITS.bodyChars).default(''),
    /** The message this replies to or forwards; sets threading headers and quoting. */
    replyTo: z.string().uuid().optional(),
    forward: z.string().uuid().optional(),
    /** Ids returned by the upload endpoint. */
    uploads: z.array(z.string().uuid()).max(20).default([]),
    /** The server draft this message replaces, removed once sent. */
    draftId: z.string().uuid().optional(),
  })
  .strict();
export type MailComposeInput = z.output<typeof mailComposeInput>;

export const mailSettingsInput = z
  .object({
    /** One of the Chat provider's models; drafting is disabled until one is chosen. */
    draftModelId: z.string().trim().min(1).max(200).nullable(),
    style: z.string().max(4000),
  })
  .strict();
export type MailSettings = z.output<typeof mailSettingsInput>;
export const DEFAULT_MAIL_SETTINGS: MailSettings = { draftModelId: null, style: '' };

export const mailDraftReplyInput = z
  .object({ instruction: z.string().trim().max(2000).default('') })
  .strict();

export const mailOlderInput = z.object({ folder: mailFolderRole }).strict();
export const mailSearchInput = z.object({ q: z.string().trim().min(1).max(200) }).strict();

export interface MailUpload {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}
