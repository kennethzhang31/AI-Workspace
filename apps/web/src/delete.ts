import { ApiError } from './api';

/** The engine's code for a session delete that would discard uncommitted worktree changes. */
export const WORKTREE_DIRTY = 'worktree_dirty';

export interface DeleteApi {
  deleteSession(id: string, force?: boolean): Promise<{ deleted: true; sessionIds: string[] }>;
  deleteChat(id: string): Promise<unknown>;
}
type Confirm = (message: string) => boolean;
/** `sessionIds` are the sessions the engine removed: the session and any workers under it. */
export type SessionDeletion =
  | { outcome: 'deleted'; sessionIds: string[] }
  | { outcome: 'cancelled' };
export type ChatDeletion = { outcome: 'deleted' } | { outcome: 'cancelled' };

export function sessionDeleteMessage(target: {
  title: string;
  workers: number;
  worktree: boolean;
}): string {
  const lines = [
    `Delete "${target.title}"? This permanently deletes the session and its messages. It cannot be undone.`,
  ];
  if (target.workers)
    lines.push(
      target.workers === 1
        ? 'Its worker is deleted too.'
        : `Its ${target.workers} workers are deleted too.`,
    );
  if (target.worktree) lines.push('Its worktree directory is removed. The branch is kept.');
  return lines.join(' ');
}

export function chatDeleteMessage(title: string): string {
  return `Delete "${title}"? This permanently deletes the chat and its messages. It cannot be undone.`;
}

/**
 * Confirms, then deletes. Uncommitted worktree changes get a second confirm, and only that
 * confirm retries the delete with force.
 */
export async function deleteSessionWithConfirm(
  api: DeleteApi,
  target: { id: string; title: string; workers: number; worktree: boolean },
  confirm: Confirm,
): Promise<SessionDeletion> {
  if (!confirm(sessionDeleteMessage(target))) return { outcome: 'cancelled' };
  let deleted: { sessionIds: string[] };
  try {
    deleted = await api.deleteSession(target.id);
  } catch (error) {
    if (!(error instanceof ApiError && error.code === WORKTREE_DIRTY)) throw error;
    if (
      !confirm(
        `"${target.title}" has uncommitted changes in its worktree. They will be lost. Delete it anyway?`,
      )
    )
      return { outcome: 'cancelled' };
    deleted = await api.deleteSession(target.id, true);
  }
  return { outcome: 'deleted', sessionIds: deleted.sessionIds };
}

export async function deleteChatWithConfirm(
  api: DeleteApi,
  chat: { id: string; title: string },
  confirm: Confirm,
): Promise<ChatDeletion> {
  if (!confirm(chatDeleteMessage(chat.title))) return { outcome: 'cancelled' };
  await api.deleteChat(chat.id);
  return { outcome: 'deleted' };
}
