/** The part of an engine "needs you" item the desktop shell reads. */
export interface NeedsItem {
  kind: string;
  sessionId: string;
  sessionTitle: string;
  [field: string]: unknown;
}

const nested = (item: NeedsItem, field: string): string => {
  const value = item[field];
  const id = value && typeof value === 'object' ? (value as { id?: unknown }).id : undefined;
  return typeof id === 'string' ? id : '';
};

/** A stable identity for one waiting item, so the same item is not announced twice. */
export function itemKey(item: NeedsItem): string {
  const detail =
    item.kind === 'approval'
      ? nested(item, 'item')
      : item.kind === 'memory'
        ? nested(item, 'memory')
        : item.kind === 'review'
          ? nested(item, 'pass')
          : item.kind === 'question'
            ? String(item.messageId ?? '')
            : String(item.wakes ?? '');
  return `${item.kind}:${item.sessionId}:${detail}`;
}

export interface NeedsSummary {
  count: number;
  keys: Set<string>;
  items: NeedsItem[];
}

export function summarizeNeeds(perProject: NeedsItem[][]): NeedsSummary {
  const items = perProject.flat();
  return { count: items.length, keys: new Set(items.map(itemKey)), items };
}

/**
 * The item to announce: the last one not seen in the previous poll.
 * The first poll (previous is null) announces nothing, so a restart does not replay old items.
 */
export function itemToNotify(
  previous: Set<string> | null,
  current: NeedsSummary,
): NeedsItem | null {
  if (previous === null) return null;
  const fresh = current.items.filter((item) => !previous.has(itemKey(item)));
  return fresh.at(-1) ?? null;
}

/** Notification text is shown as markup by some desktops, so drop angle brackets and ampersands. */
export const notificationText = (text: string): string => text.replace(/[<>&]/g, '');
