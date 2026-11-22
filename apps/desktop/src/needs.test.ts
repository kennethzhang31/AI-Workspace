import { describe, expect, it } from 'vitest';
import {
  itemKey,
  itemToNotify,
  type NeedsItem,
  notificationText,
  summarizeNeeds,
} from './needs.js';

const question = (id: string, title = 'Session'): NeedsItem => ({
  kind: 'question',
  sessionId: 's1',
  sessionTitle: title,
  messageId: id,
});
const approval = (id: string): NeedsItem => ({
  kind: 'approval',
  sessionId: 's1',
  sessionTitle: 'Session',
  item: { id },
});

describe('needs aggregation', () => {
  it('counts items across projects and keys them distinctly', () => {
    const summary = summarizeNeeds([[question('a'), approval('x')], [], [question('b')]]);
    expect(summary.count).toBe(3);
    expect(summary.keys.size).toBe(3);
    expect(itemKey(approval('x'))).toBe('approval:s1:x');
  });
  it('does not announce on the first poll', () => {
    expect(itemToNotify(null, summarizeNeeds([[question('a')]]))).toBeNull();
  });
  it('announces the newest unseen item only', () => {
    const before = summarizeNeeds([[question('a')]]);
    expect(itemToNotify(before.keys, before)).toBeNull();
    const after = summarizeNeeds([[question('a'), question('b', 'New'), approval('x')]]);
    expect(itemToNotify(before.keys, after)).toEqual(approval('x'));
  });
  it('stays quiet when items are resolved', () => {
    const before = summarizeNeeds([[question('a'), question('b')]]);
    expect(itemToNotify(before.keys, summarizeNeeds([[question('a')]]))).toBeNull();
  });
  it('strips markup characters from notification text', () => {
    expect(notificationText('<b>Fix & ship</b> (question)')).toBe('bFix  ship/b (question)');
  });
});
