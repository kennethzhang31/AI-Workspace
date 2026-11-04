-- Linked IMAP/SMTP accounts. Passwords live in the OS keychain, keyed by account id.
CREATE TABLE mail_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  username TEXT NOT NULL,
  imap_host TEXT NOT NULL,
  imap_port INTEGER NOT NULL,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL,
  -- Server mailbox path per folder role, discovered from special-use flags.
  folders TEXT NOT NULL DEFAULT '{}',
  synced_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
-- The local mirror. One row per server copy: (account, folder, uid) is the server identity.
CREATE TABLE mail_messages (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
  folder TEXT NOT NULL CHECK(folder IN ('inbox','sent','drafts','archive','trash')),
  uid INTEGER NOT NULL,
  uid_validity TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  message_id TEXT,
  in_reply_to TEXT,
  refs TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL,
  from_json TEXT,
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  date TEXT NOT NULL,
  snippet TEXT NOT NULL DEFAULT '',
  seen INTEGER NOT NULL DEFAULT 0,
  flagged INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  -- NULL until the body is downloaded.
  body_text TEXT,
  body_html TEXT,
  attachments TEXT NOT NULL DEFAULT '[]',
  UNIQUE(account_id, folder, uid)
);
--> statement-breakpoint
CREATE INDEX mail_messages_list ON mail_messages(folder, date DESC);
--> statement-breakpoint
CREATE INDEX mail_messages_thread ON mail_messages(thread_id);
--> statement-breakpoint
-- Attachments staged for a message being composed; removed once sent.
CREATE TABLE mail_uploads (
  id TEXT PRIMARY KEY NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  content BLOB NOT NULL,
  created_at TEXT NOT NULL
);
