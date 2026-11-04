import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '@ai-workspace/db';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ChatProvider } from '../src/chat.js';
import { createApp } from '../src/index.js';
import { createMailEngine, draftPrompt } from '../src/mail.js';
import type { MailServers, ServerHeader } from '../src/mail-servers.js';

type Copy = ServerHeader & { raw: Buffer };
/** An in-memory IMAP/SMTP account that records what the engine asked of it. */
function fakeServer() {
  const boxes = new Map<string, Copy[]>(
    ['INBOX', 'Sent', 'Drafts', 'Archive', 'Trash'].map((name) => [name, []]),
  );
  let nextUid = 1;
  const sent: { to: string[]; raw: string }[] = [];
  const log: string[] = [];
  const deliver = async (box: string, fields: ConstructorParameters<typeof MailComposer>[0]) => {
    const raw = await new MailComposer(fields).compile().build();
    const text = raw.toString();
    const id = /^Message-ID:\s*(<[^>]+>)/im.exec(text)?.[1] ?? null;
    const header = (name: string) => new RegExp(`^${name}:\\s*(.*)$`, 'im').exec(text)?.[1] ?? '';
    const copy: Copy = {
      uid: nextUid++,
      messageId: id,
      inReplyTo: header('In-Reply-To') || null,
      references: header('References').match(/<[^>]+>/g) ?? [],
      subject: String(fields.subject ?? ''),
      from: { name: '', address: String(fields.from) },
      to: [String(fields.to)].map((address) => ({ name: '', address })),
      cc: [],
      date: (fields.date as Date | undefined)?.toISOString() ?? new Date().toISOString(),
      seen: false,
      flagged: false,
      size: raw.byteLength,
      raw,
    };
    boxes.get(box)?.push(copy);
    return copy;
  };
  const servers: MailServers = {
    async connect(account) {
      if (account.password !== 'app-password') throw new Error('Invalid credentials');
      return {
        folders: async () => ({
          inbox: 'INBOX',
          sent: 'Sent',
          drafts: 'Drafts',
          archive: 'Archive',
          trash: 'Trash',
        }),
        headers: async (path, search, limit) => {
          let list = (boxes.get(path) ?? []).filter(
            (copy) =>
              (!search.since || copy.date >= search.since.toISOString()) &&
              (!search.before || copy.date < search.before.toISOString()) &&
              (!search.text || copy.raw.toString().includes(search.text)),
          );
          if (limit) list = list.slice(-limit);
          return { uidValidity: '1', headers: list.map(({ raw: _, ...header }) => header) };
        },
        sources: async (path, uids) =>
          new Map(
            (boxes.get(path) ?? [])
              .filter((copy) => uids.includes(copy.uid))
              .map((copy) => [copy.uid, copy.raw]),
          ),
        setFlags: async (path, uid, flags) => {
          log.push(`flags ${path} ${uid} ${JSON.stringify(flags)}`);
          const copy = boxes.get(path)?.find((item) => item.uid === uid);
          if (copy) Object.assign(copy, flags);
        },
        move: async (path, uid, to) => {
          log.push(`move ${path} ${uid} ${to}`);
          const box = boxes.get(path) ?? [];
          const copy = box.splice(
            box.findIndex((item) => item.uid === uid),
            1,
          )[0];
          if (copy) boxes.get(to)?.push({ ...copy, uid: nextUid++ });
        },
        append: async (path, raw) => {
          log.push(`append ${path}`);
          const text = raw.toString();
          boxes.get(path)?.push({
            uid: nextUid++,
            messageId: /^Message-ID:\s*(<[^>]+>)/im.exec(text)?.[1] ?? null,
            inReplyTo: null,
            references: [],
            subject: /^Subject:\s*(.*)$/im.exec(text)?.[1] ?? '',
            from: null,
            to: [],
            cc: [],
            date: new Date().toISOString(),
            seen: true,
            flagged: false,
            size: raw.byteLength,
            raw,
          });
        },
        remove: async (path, uid) => {
          log.push(`remove ${path} ${uid}`);
          const box = boxes.get(path) ?? [];
          box.splice(
            box.findIndex((item) => item.uid === uid),
            1,
          );
        },
        close: async () => {},
      };
    },
    watch: () => () => {},
    verifySmtp: async () => {},
    send: async (_account, envelope, raw) => {
      sent.push({ to: envelope.to, raw: raw.toString() });
    },
  };
  return { servers, boxes, deliver, sent, log };
}
const secrets = () => {
  const values = new Map<string, string>();
  return {
    values,
    get: (id: string) => values.get(id) ?? null,
    set: (id: string, value: string) => void values.set(id, value),
    delete: (id: string) => void values.delete(id),
  };
};
const account = {
  name: 'Kenneth',
  email: 'me@example.com',
  username: 'me@example.com',
  password: 'app-password',
  imapHost: 'imap.example.com',
  smtpHost: 'smtp.example.com',
};

let directory: string, store: Store;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mail-'));
  store = new Store(join(directory, 'db.sqlite'));
});
afterEach(async () => {
  store.close();
  await rm(directory, { recursive: true, force: true });
});
async function linked(chatProvider?: ChatProvider) {
  const server = fakeServer(),
    keychain = secrets();
  const mail = createMailEngine({
    store,
    servers: server.servers,
    secrets: keychain,
    chatProvider,
  });
  const added = await mail.addAccount(account);
  if (!added) throw new Error('account missing');
  await mail.sync();
  return { mail, server, keychain, id: added.id };
}

it('links an account with its password only in the keychain', async () => {
  const { keychain, id, mail } = await linked();
  expect(keychain.values.get(id)).toBe('app-password');
  const row = store.sqlite.prepare('SELECT * FROM mail_accounts').get();
  expect(JSON.stringify(row)).not.toContain('app-password');
  expect(mail.config().accounts).toMatchObject([{ email: 'me@example.com', lastError: null }]);
  mail.removeAccount(id);
  expect(keychain.values.has(id)).toBe(false);
  await expect(
    createMailEngine({ store, servers: fakeServer().servers, secrets: secrets() }).addAccount({
      ...account,
      password: 'wrong',
    }),
  ).rejects.toThrow('Could not sign in: Invalid credentials');
});

it('mirrors the recent window, threads replies and searches locally', async () => {
  const { mail, server, id } = await linked();
  const first = await server.deliver('INBOX', {
    from: 'ana@example.com',
    to: 'me@example.com',
    subject: 'Lunch?',
    text: 'Are you free on Tuesday?',
  });
  await server.deliver('INBOX', {
    from: 'ana@example.com',
    to: 'me@example.com',
    subject: 'Re: Lunch?',
    text: 'Or Wednesday works.',
    inReplyTo: first.messageId ?? undefined,
    references: [first.messageId ?? ''],
  });
  await server.deliver('INBOX', {
    from: 'old@example.com',
    to: 'me@example.com',
    subject: 'Ancient',
    text: 'From long ago',
    date: new Date(Date.now() - 200 * 86_400_000),
  });
  await mail.sync(id);
  const { messages } = mail.list({ folder: 'inbox' });
  expect(messages.map((m) => m.subject)).toEqual(['Re: Lunch?', 'Lunch?']);
  expect(messages[0]?.threadId).toBe(messages[1]?.threadId);
  expect(messages[1]?.snippet).toBe('Are you free on Tuesday?');
  expect((await mail.thread(messages[0]?.threadId ?? '')).messages).toHaveLength(2);
  expect(mail.list({ folder: 'inbox', q: 'wednesday' }).messages).toHaveLength(1);

  await mail.loadOlder(id, 'inbox');
  expect(mail.list({ folder: 'inbox' }).messages.map((m) => m.subject)).toContain('Ancient');
  // Mail loaded on demand is outside the window and survives the next sync.
  await mail.sync(id);
  expect(mail.list({ folder: 'inbox', q: 'Ancient' }).messages).toHaveLength(1);
});

it('sets flags and moves mail on the server, never deleting it', async () => {
  const { mail, server, id } = await linked();
  await server.deliver('INBOX', { from: 'a@example.com', to: 'me@example.com', subject: 'Hi' });
  await mail.sync(id);
  const message = mail.list({ folder: 'inbox' }).messages[0];
  if (!message) throw new Error('missing');
  expect(await mail.flags(message.id, { seen: true, flagged: true })).toMatchObject({
    seen: true,
    flagged: true,
  });
  expect(mail.list({ folder: 'inbox', starred: '1' }).messages).toHaveLength(1);
  await mail.move(message.id, { to: 'trash' });
  await mail.sync(id);
  const trashed = mail.list({ folder: 'trash' }).messages[0];
  expect(trashed?.subject).toBe('Hi');
  await expect(mail.move(trashed?.id ?? '', { to: 'trash' })).rejects.toThrow('Already in trash');
  expect(server.log.some((line) => line.startsWith('remove'))).toBe(false);
});

it('sends replies with threading headers, files them in Sent and replaces drafts', async () => {
  const { mail, server, id } = await linked();
  await server.deliver('INBOX', {
    from: 'ana@example.com',
    to: 'me@example.com',
    subject: 'Lunch?',
    text: 'Tuesday?',
  });
  await mail.sync(id);
  const original = mail.list({ folder: 'inbox' }).messages[0];
  const upload = mail.upload('notes.txt', 'text/plain', Buffer.from('hello'));
  const compose = {
    accountId: id,
    to: ['ana@example.com'],
    bcc: ['hidden@example.com'],
    subject: 'Re: Lunch?',
    text: 'Tuesday works.',
    replyTo: original?.id,
  };
  const { draftId } = await mail.saveDraft(compose);
  expect(draftId).toBeTruthy();
  const second = await mail.saveDraft({ ...compose, draftId });
  expect(mail.list({ folder: 'drafts' }).messages.map((m) => m.id)).toEqual([second.draftId]);

  await mail.send({ ...compose, uploads: [upload.id], draftId: second.draftId });
  const [delivery] = server.sent;
  expect(delivery?.to).toEqual(['ana@example.com', 'hidden@example.com']);
  expect(delivery?.raw).toMatch(/^In-Reply-To: <.+>/im);
  expect(delivery?.raw).not.toMatch(/^Bcc:/im);
  expect(delivery?.raw).toContain('notes.txt');
  expect(server.log).toContain('append Sent');
  expect(server.boxes.get('Drafts')).toHaveLength(0);
  await expect(mail.send({ accountId: id, to: [] })).rejects.toThrow('Add at least one recipient');
});

it('drafts replies through the Chat provider only once a model is chosen', async () => {
  let request: { model: string; messages: { content: string }[] } | undefined;
  const provider: ChatProvider = {
    baseUrl: 'https://llm.invalid/v1',
    apiKey: 'key',
    models: ['local-model'],
    fetch: async (_url, init) => {
      request = JSON.parse(String(init?.body));
      const chunk = (delta: object, finish: string | null = null) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      return new Response(
        `${chunk({ content: 'Tuesday is great, see you then.' })}${chunk({}, 'stop')}data: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    },
  };
  const { mail, server, id } = await linked(provider);
  await server.deliver('Sent', {
    from: 'me@example.com',
    to: 'ana@example.com',
    subject: 'Earlier',
    text: 'Cheers, K',
  });
  await server.deliver('INBOX', {
    from: 'ana@example.com',
    to: 'me@example.com',
    subject: 'Lunch?',
    text: 'Tuesday?',
  });
  await mail.sync(id);
  const message = mail.list({ folder: 'inbox' }).messages[0];
  await expect(mail.draftReply(message?.id ?? '', {})).rejects.toThrow('Configure an AI endpoint');
  expect(mail.config().drafting).toBe(false);
  mail.setSettings({ draftModelId: 'local-model', style: 'Short and warm.' });
  expect(mail.config().drafting).toBe(true);
  const draft = await mail.draftReply(message?.id ?? '', { instruction: 'say yes' });
  expect(draft.text).toBe('Tuesday is great, see you then.');
  expect(request?.model).toBe('local-model');
  expect(request?.messages[0]?.content).toContain('Cheers, K');
  expect(request?.messages[0]?.content).toContain('Short and warm.');
  expect(request?.messages[1]?.content).toContain('Instructions: say yes');
});

it('drafts only the answer text, never model thinking', async () => {
  const provider: ChatProvider = {
    baseUrl: 'https://llm.invalid/v1',
    apiKey: 'key',
    models: ['local-model'],
    fetch: async () => {
      const chunk = (delta: object, finish: string | null = null) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      return new Response(
        `${chunk({ reasoning_content: 'PRIVATE-PLAN' })}${chunk({ content: 'Tuesday works.' })}${chunk({}, 'stop')}data: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    },
  };
  const { mail, server, id } = await linked(provider);
  await server.deliver('INBOX', {
    from: 'ana@example.com',
    to: 'me@example.com',
    subject: 'Lunch?',
    text: 'Tuesday?',
  });
  await mail.sync(id);
  const message = mail.list({ folder: 'inbox' }).messages[0];
  mail.setSettings({ draftModelId: 'local-model', style: 'Short.' });
  const draft = await mail.draftReply(message?.id ?? '', {});
  expect(draft.text).toBe('Tuesday works.');
});
it('keeps the newest part of a long thread in the prompt', () => {
  const message = (text: string) =>
    ({ from: null, date: '', subject: '', text }) as unknown as Parameters<
      typeof draftPrompt
    >[3][0];
  const [, user] = draftPrompt(
    { name: 'K', email: 'k@x.com' },
    '',
    [],
    [message('a'.repeat(30_000)), message('latest question')],
    '',
  );
  expect(user?.content).toContain('latest question');
  expect(user?.content.length).toBeLessThan(25_000);
});

it('accepts binary uploads past the JSON body limit and serves attachments as downloads', async () => {
  const server = fakeServer();
  const mail = createMailEngine({ store, servers: server.servers, secrets: secrets() });
  const app = createApp({ store, mail });
  const request = (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { Host: 'localhost', ...init.headers } });
  const upload = await request('/api/v1/mail/uploads?filename=big.bin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(200 * 1024),
  });
  expect(upload.status).toBe(201);
  expect(await upload.json()).toMatchObject({ filename: 'big.bin', size: 200 * 1024 });
  const bad = await request('/api/v1/mail/uploads?filename=..%2Fx', {
    method: 'POST',
    body: 'x',
  });
  expect(bad.status).toBe(400);

  const added = await mail.addAccount(account);
  await server.deliver('INBOX', {
    from: 'a@example.com',
    to: 'me@example.com',
    subject: 'File',
    attachments: [{ filename: 'page.html', content: '<script>alert(1)</script>' }],
  });
  await mail.sync(added?.id);
  const message = mail.list({ folder: 'inbox' }).messages[0];
  expect(message?.hasAttachments).toBe(true);
  const download = await request(`/api/v1/mail/messages/${message?.id}/attachments/0`);
  expect(download.headers.get('content-type')).toBe('application/octet-stream');
  expect(download.headers.get('content-disposition')).toContain('page.html');
  expect(await download.text()).toContain('<script>');
});
