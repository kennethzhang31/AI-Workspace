import { randomUUID } from 'node:crypto';
import type { MailBody, Store } from '@ai-workspace/db';
import {
  MAIL_LIMITS,
  type MailAccount,
  type MailFolderRole,
  type MailMessage,
  mailAccountInput,
  mailComposeInput,
  mailDraftReplyInput,
  mailFlagsInput,
  mailFolderRole,
  mailListQuery,
  mailMoveInput,
  WorkspaceError,
} from '@ai-workspace/shared';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { type ChatProvider, providerReply } from './chat.js';
import {
  type Credentials,
  imapServers,
  keyringSecrets,
  type MailConnection,
  type MailSecrets,
  type MailServers,
  parseSource,
  type ServerHeader,
} from './mail-servers.js';

export interface MailOptions {
  store: Store;
  servers?: MailServers;
  secrets?: MailSecrets;
  /** Drafts reuse the Chat provider; the model is chosen in mail settings. */
  chatProvider?: ChatProvider;
}
const day = 86_400_000;
const syncedRoles = mailFolderRole.options;
function describe(error: unknown) {
  const value = error as { responseText?: string; message?: string };
  return String(value?.responseText || value?.message || error).slice(0, 300);
}
const body = (parsed: Awaited<ReturnType<typeof parseSource>>): MailBody => ({
  text: parsed.text.slice(0, MAIL_LIMITS.bodyChars),
  html: parsed.html,
  attachments: parsed.attachments.map(({ content: _, ...item }) => item),
});

export function createMailEngine(options: MailOptions) {
  const { store } = options;
  const servers = options.servers ?? imapServers;
  const secrets = options.secrets ?? keyringSecrets;
  // Work on one account runs one operation at a time, so syncs never race inserts.
  const queues = new Map<string, Promise<unknown>>();
  const serial = <T>(accountId: string, fn: () => Promise<T>): Promise<T> => {
    const next = (queues.get(accountId) ?? Promise.resolve()).then(fn, fn);
    queues.set(
      accountId,
      next.catch(() => {}),
    );
    return next;
  };
  const credentials = (account: MailAccount): Credentials => {
    const password = secrets.get(account.id);
    if (!password) throw new WorkspaceError(409, 'Mail password missing from the keychain');
    return { ...account, password };
  };
  async function connected<T>(accountId: string, fn: (connection: MailConnection) => Promise<T>) {
    const connection = await servers.connect(credentials(store.mail.account(accountId)));
    try {
      return await fn(connection);
    } finally {
      await connection.close();
    }
  }
  const path = (accountId: string, role: MailFolderRole) => {
    const folder = store.mail.account(accountId).folders[role];
    if (!folder) throw new WorkspaceError(409, `This account has no ${role} folder`);
    return folder;
  };

  async function importHeaders(
    connection: MailConnection,
    accountId: string,
    role: MailFolderRole,
    uidValidity: string,
    headers: ServerHeader[],
  ) {
    const known = store.mail.known(accountId, role);
    const fresh = headers.filter((header) => !known.has(header.uid));
    const eager = fresh
      .filter((header) => header.size <= MAIL_LIMITS.eagerSourceBytes)
      .map((h) => h.uid);
    const sources = await connection.sources(path(accountId, role), eager);
    for (const header of fresh) {
      const source = sources.get(header.uid);
      store.mail.insert(
        { ...header, accountId, folder: role, uidValidity },
        source ? body(await parseSource(source)) : null,
      );
    }
    for (const header of headers) {
      const row = known.get(header.uid);
      if (row && (Boolean(row.seen) !== header.seen || Boolean(row.flagged) !== header.flagged))
        store.mail.setFlags(row.id, { seen: header.seen, flagged: header.flagged });
    }
  }
  async function syncFolder(connection: MailConnection, accountId: string, role: MailFolderRole) {
    const folder = store.mail.account(accountId).folders[role];
    if (!folder) return;
    const since = new Date(Date.now() - MAIL_LIMITS.windowDays * day);
    const { uidValidity, headers } = await connection.headers(folder, { since });
    // IMAP SINCE has day granularity; keep a day's margin before pruning.
    store.mail.prune(
      accountId,
      role,
      uidValidity,
      new Set(headers.map((h) => h.uid)),
      new Date(since.getTime() + day).toISOString(),
    );
    await importHeaders(connection, accountId, role, uidValidity, headers);
  }
  function sync(accountId: string, roles: readonly MailFolderRole[] = syncedRoles) {
    return serial(accountId, async () => {
      try {
        await connected(accountId, async (connection) => {
          for (const role of roles) await syncFolder(connection, accountId, role);
        });
        store.mail.syncFinished(accountId, null);
      } catch (error) {
        store.mail.syncFinished(accountId, describe(error));
        throw error;
      }
    });
  }
  const background = (work: Promise<unknown>) => void work.catch(() => {});

  /** Downloads and stores the body of a header-only copy. */
  async function ensureBody(id: string) {
    const location = store.mail.location(id);
    if (location.hasBody) return;
    if (location.size > MAIL_LIMITS.sourceBytes)
      return store.mail.setBody(id, {
        text: '(This message is too large to download here.)',
        html: null,
        attachments: [],
      });
    const source = await serial(location.accountId, () =>
      connected(location.accountId, (connection) =>
        connection.sources(path(location.accountId, location.folder), [location.uid]),
      ),
    );
    const raw = source.get(location.uid);
    if (!raw) throw new WorkspaceError(404, 'Message is no longer on the server');
    store.mail.setBody(id, body(await parseSource(raw)));
  }
  async function attachments(id: string) {
    const location = store.mail.location(id);
    const source = await serial(location.accountId, () =>
      connected(location.accountId, (connection) =>
        connection.sources(path(location.accountId, location.folder), [location.uid]),
      ),
    );
    const raw = source.get(location.uid);
    if (!raw) throw new WorkspaceError(404, 'Message is no longer on the server');
    return (await parseSource(raw)).attachments;
  }

  async function compose(input: unknown, keepBcc = false) {
    const message = mailComposeInput.parse(input);
    const account = store.mail.account(message.accountId);
    const original = message.replyTo
      ? store.mail.message(message.replyTo)
      : message.forward
        ? store.mail.message(message.forward)
        : null;
    if (original && original.accountId !== account.id)
      throw new WorkspaceError(400, 'Reply from the account that received the message');
    const uploads = store.mail.uploads(message.uploads);
    const forwarded = message.forward ? await attachments(message.forward) : [];
    const files = [
      ...uploads.map((item) => ({
        filename: item.filename,
        contentType: item.contentType,
        content: item.content,
      })),
      ...forwarded.map((item) => ({
        filename: item.filename,
        contentType: item.contentType,
        content: item.content,
      })),
    ];
    if (
      files.reduce((total, item) => total + item.content.byteLength, 0) >
      MAIL_LIMITS.attachmentsBytes
    )
      throw new WorkspaceError(413, 'Attachments are larger than 25 MB');
    const replying = message.replyTo && original?.messageId ? original : null;
    const composer = new MailComposer({
      from: { name: account.name, address: account.email },
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      subject: message.subject,
      text: message.text,
      inReplyTo: replying?.messageId ?? undefined,
      references: replying ? [...replying.references, replying.messageId ?? ''] : undefined,
      attachments: files,
    });
    const mail = composer.compile();
    // A raw message for SMTP drops Bcc; the saved draft keeps it.
    mail.keepBcc = keepBcc;
    const raw = await mail.build();
    return { message, account, raw, recipients: [...message.to, ...message.cc, ...message.bcc] };
  }

  const watchers = new Map<string, { stop: () => void; poll: NodeJS.Timeout }>();
  function watch(accountId: string) {
    if (watchers.has(accountId)) return;
    let stop = () => {};
    try {
      stop = servers.watch(
        credentials(store.mail.account(accountId)),
        () => background(sync(accountId, ['inbox'])),
        (error) => store.mail.syncFinished(accountId, describe(error)),
      );
    } catch (error) {
      store.mail.syncFinished(accountId, describe(error));
    }
    const poll = setInterval(() => background(sync(accountId)), MAIL_LIMITS.pollMs);
    poll.unref();
    watchers.set(accountId, { stop, poll });
  }
  function unwatch(accountId: string) {
    const watcher = watchers.get(accountId);
    if (!watcher) return;
    watcher.stop();
    clearInterval(watcher.poll);
    watchers.delete(accountId);
  }

  return {
    config() {
      const settings = store.mail.settings();
      const models = options.chatProvider?.models ?? [];
      return {
        accounts: store.mail.accounts(),
        settings,
        models,
        drafting: Boolean(settings.draftModelId && models.includes(settings.draftModelId)),
      };
    },
    setSettings: (input: unknown) => store.mail.setSettings(input),
    async addAccount(input: unknown) {
      const { password, ...fields } = mailAccountInput.parse(input);
      const login = { ...fields, password };
      let folders: Awaited<ReturnType<MailConnection['folders']>>;
      try {
        const connection = await servers.connect(login);
        try {
          folders = await connection.folders();
        } finally {
          await connection.close();
        }
        await servers.verifySmtp(login);
      } catch (error) {
        throw new WorkspaceError(400, `Could not sign in: ${describe(error)}`);
      }
      const id = randomUUID();
      secrets.set(id, password);
      const account = store.mail.createAccount(id, fields, folders);
      background(sync(id));
      watch(id);
      return store.mail.accounts().find((item) => item.id === account.id);
    },
    removeAccount(id: string) {
      unwatch(id);
      store.mail.deleteAccount(id);
      try {
        secrets.delete(id);
      } catch {}
    },
    sync: async (accountId?: string) => {
      const ids = accountId ? [accountId] : store.mail.accounts().map((a) => a.id);
      await Promise.allSettled(ids.map((id) => sync(id)));
      return { accounts: store.mail.accounts() };
    },
    list: (query: Record<string, string>) => store.mail.list(mailListQuery.parse(query)),
    async thread(threadId: string) {
      const messages = store.mail.thread(threadId);
      if (!messages.length) throw new WorkspaceError(404, 'Conversation not found');
      for (const item of messages) if (!item.text && !item.html) await ensureBody(item.id);
      return { messages: store.mail.thread(threadId) };
    },
    async flags(id: string, input: unknown) {
      const flags = mailFlagsInput.parse(input);
      const location = store.mail.location(id);
      await serial(location.accountId, () =>
        connected(location.accountId, (connection) =>
          connection.setFlags(path(location.accountId, location.folder), location.uid, flags),
        ),
      );
      store.mail.setFlags(id, flags);
      return store.mail.message(id);
    },
    async move(id: string, input: unknown) {
      const { to } = mailMoveInput.parse(input);
      const location = store.mail.location(id);
      if (location.folder === to) throw new WorkspaceError(409, `Already in ${to}`);
      const target = path(location.accountId, to);
      await serial(location.accountId, () =>
        connected(location.accountId, (connection) =>
          connection.move(path(location.accountId, location.folder), location.uid, target),
        ),
      );
      store.mail.remove(id);
      background(sync(location.accountId, [to]));
      return { moved: id };
    },
    async attachment(id: string, index: number) {
      const item = (await attachments(id))[index];
      if (!item) throw new WorkspaceError(404, 'Attachment not found');
      return item;
    },
    upload(filename: string, contentType: string, content: Buffer) {
      if (content.byteLength > MAIL_LIMITS.uploadBytes)
        throw new WorkspaceError(413, 'Attachment is larger than 25 MB');
      return store.mail.addUpload(filename, contentType, content);
    },
    async send(input: unknown) {
      const { message, account, raw, recipients } = await compose(input);
      if (!recipients.length) throw new WorkspaceError(400, 'Add at least one recipient');
      const login = credentials(account);
      try {
        await servers.send(login, { from: account.email, to: recipients }, raw);
      } catch (error) {
        throw new WorkspaceError(503, `Could not send: ${describe(error)}`);
      }
      await serial(account.id, () =>
        connected(account.id, async (connection) => {
          // Gmail files mail sent over SMTP itself; other providers need a copy appended.
          const sent = account.folders.sent;
          if (sent && !/(^|\.)gmail\.com$/i.test(account.smtpHost))
            await connection.append(sent, raw, ['\\Seen']);
          if (message.draftId) {
            const draft = store.mail.location(message.draftId);
            await connection.remove(path(account.id, 'drafts'), draft.uid);
            store.mail.remove(message.draftId);
          }
        }),
      ).catch(() => {});
      store.mail.removeUploads(message.uploads);
      background(sync(account.id, ['sent', 'drafts']));
      return { sent: true };
    },
    /** Saves the composer to the server's Drafts folder, replacing the previous copy. */
    async saveDraft(input: unknown) {
      const { message, account, raw } = await compose(
        { ...(input as object), uploads: [], forward: undefined },
        true,
      );
      const drafts = path(account.id, 'drafts');
      await serial(account.id, () =>
        connected(account.id, async (connection) => {
          await connection.append(drafts, raw, ['\\Draft', '\\Seen']);
          if (message.draftId) {
            const previous = store.mail.location(message.draftId);
            await connection.remove(drafts, previous.uid);
            store.mail.remove(message.draftId);
          }
          await syncFolder(connection, account.id, 'drafts');
        }),
      );
      const messageId = /^Message-ID:\s*(<[^>]+>)/im.exec(raw.toString('utf8'))?.[1];
      return {
        draftId: messageId ? store.mail.find(account.id, 'drafts', messageId) : null,
      };
    },
    async loadOlder(accountId: string, role: MailFolderRole) {
      const oldest = store.mail.oldest(accountId, role);
      const before = oldest ? new Date(oldest) : new Date();
      await serial(accountId, () =>
        connected(accountId, async (connection) => {
          const { uidValidity, headers } = await connection.headers(
            path(accountId, role),
            { before },
            MAIL_LIMITS.olderBatch,
          );
          await importHeaders(connection, accountId, role, uidValidity, headers);
        }),
      );
      return { loaded: true };
    },
    /** Imports server-side matches older than the mirror, so local search then finds them. */
    async searchServer(q: string) {
      const text = q.trim().slice(0, 200);
      if (!text) throw new WorkspaceError(400, 'Search for something');
      const before = new Date(Date.now() - MAIL_LIMITS.windowDays * day);
      for (const account of store.mail.accounts())
        await serial(account.id, () =>
          connected(account.id, async (connection) => {
            for (const role of ['inbox', 'archive', 'sent'] as const) {
              const folder = store.mail.account(account.id).folders[role];
              if (!folder) continue;
              const { uidValidity, headers } = await connection.headers(
                folder,
                { text, before },
                50,
              );
              await importHeaders(connection, account.id, role, uidValidity, headers);
            }
          }),
        ).catch(() => {});
      return { searched: true };
    },
    async draftReply(id: string, input: unknown) {
      const { instruction } = mailDraftReplyInput.parse(input);
      const settings = store.mail.settings();
      const provider = options.chatProvider;
      if (!provider || !settings.draftModelId || !provider.models.includes(settings.draftModelId))
        throw new WorkspaceError(503, 'Configure an AI endpoint in Mail settings');
      const target = store.mail.message(id);
      const { messages } = await this.thread(target.threadId);
      const account = store.mail.account(target.accountId);
      const examples = store.mail.styleExamples(account.id, target.from?.address ?? null);
      const history = draftPrompt(account, settings.style, examples, messages, instruction);
      let text = '';
      for await (const part of providerReply(
        provider,
        settings.draftModelId,
        history,
        new AbortController(),
      ))
        if (part.kind === 'text') text += part.text;
      return { text: text.trim() };
    },
    /** Starts syncing and watching every linked account. */
    start() {
      for (const account of store.mail.accounts()) {
        background(sync(account.id));
        watch(account.id);
      }
    },
    stop() {
      for (const id of [...watchers.keys()]) unwatch(id);
    },
  };
}
export type MailEngine = ReturnType<typeof createMailEngine>;

const render = (message: MailMessage) =>
  [
    `From: ${message.from ? `${message.from.name} <${message.from.address}>` : 'unknown'}`,
    `Date: ${message.date}`,
    `Subject: ${message.subject}`,
    '',
    message.text.trim(),
  ].join('\n');
export function draftPrompt(
  account: Pick<MailAccount, 'name' | 'email'>,
  style: string,
  examples: MailMessage[],
  thread: MailMessage[],
  instruction: string,
) {
  // Newest messages matter most; trim the oldest when the thread is long.
  let conversation = thread.map(render).join('\n\n---\n\n');
  if (conversation.length > MAIL_LIMITS.threadCharsForDraft)
    conversation = conversation.slice(-MAIL_LIMITS.threadCharsForDraft);
  const system = [
    `You draft email replies for ${account.name} <${account.email}>.`,
    'Write only the body of the reply: no subject line, no quoted thread, no commentary.',
    'Match the voice, length, greeting and sign-off of the writing examples.',
    "Never invent facts, commitments or dates the person hasn't given; leave a [placeholder] instead.",
    style.trim() && `The person describes their style like this:\n${style.trim()}`,
    examples.length &&
      `Examples of their sent mail:\n\n${examples.map((item) => item.text.trim().slice(0, 2000)).join('\n\n---\n\n')}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  const user = [
    `The conversation, oldest first:\n\n${conversation}`,
    instruction
      ? `Write the reply. Instructions: ${instruction}`
      : 'Write the reply to the latest message.',
  ].join('\n\n');
  return [
    { role: 'system' as const, content: system },
    { role: 'user' as const, content: user },
  ];
}
