import type { MailMessage } from '@ai-workspace/shared';
import { describe, expect, it } from 'vitest';
import { replyDraft } from './mail';

const message: MailMessage = {
  id: '00000000-0000-4000-8000-000000000001',
  accountId: '00000000-0000-4000-8000-000000000002',
  threadId: '<root@example.com>',
  folder: 'inbox',
  subject: 'Lunch?',
  from: { name: 'Ana', address: 'ana@example.com' },
  to: [
    { name: '', address: 'me@example.com' },
    { name: '', address: 'bo@example.com' },
  ],
  cc: [{ name: '', address: 'cy@example.com' }],
  date: '2026-10-28T10:00:00.000Z',
  snippet: '',
  seen: true,
  flagged: false,
  hasAttachments: false,
  messageId: '<root@example.com>',
  inReplyTo: null,
  references: [],
  text: 'Tuesday?\nOr Wednesday.',
  html: null,
  attachments: [],
};

describe('replyDraft', () => {
  it('replies to the sender and quotes the message', () => {
    const draft = replyDraft(message, 'reply', 'me@example.com');
    expect(draft).toMatchObject({ to: ['ana@example.com'], cc: [], subject: 'Re: Lunch?' });
    expect(draft.replyTo).toBe(message.id);
    expect(draft.text).toContain('> Tuesday?\n> Or Wednesday.');
  });
  it('replies to everyone except you', () => {
    const draft = replyDraft(message, 'replyAll', 'ME@example.com');
    expect(draft.to).toEqual(['ana@example.com']);
    expect(draft.cc).toEqual(['bo@example.com', 'cy@example.com']);
  });
  it('replies to your own sent message by writing to its recipients', () => {
    const sent = { ...message, from: { name: 'Me', address: 'me@example.com' } };
    expect(replyDraft(sent, 'reply', 'me@example.com').to).toEqual(['bo@example.com']);
  });
  it('forwards without recipients and keeps the original attached', () => {
    const draft = replyDraft({ ...message, subject: 'Fwd: Lunch?' }, 'forward', 'me@example.com');
    expect(draft).toMatchObject({ to: [], subject: 'Fwd: Lunch?', forward: message.id });
    expect(draft.text).toContain('Forwarded message');
  });
});
