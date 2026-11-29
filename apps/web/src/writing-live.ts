import { type RefObject, useSyncExternalStore } from 'react';
import type { WritingEditorHandle } from './writing-editor';

/** What the open chapter looks like right now, shared by the status line and the scene outline. */
export type Snapshot = { path: string; text: string; from: number; to: number; head: number };

let snapshot: Snapshot | null = null;
let locked = false;
let editor: { path: string; ref: RefObject<WritingEditorHandle | null> } | null = null;
const listeners = new Set<() => void>();
const emit = () => {
  for (const listener of listeners) listener();
};

export const live = {
  set(next: Snapshot) {
    snapshot = next;
    emit();
  },
  /** True while the text must not be rearranged: an AI run, or a draft waiting for a decision. */
  setLocked(next: boolean) {
    if (locked === next) return;
    locked = next;
    emit();
  },
  isLocked: () => locked,
  attach(path: string, ref: RefObject<WritingEditorHandle | null>) {
    editor = { path, ref };
  },
  detach(path: string) {
    if (editor?.path === path) editor = null;
    if (snapshot?.path === path) snapshot = null;
    emit();
  },
  editor: (path: string) => (editor?.path === path ? editor.ref.current : null),
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
  get: () => snapshot,
};

/** The latest snapshot of the open chapter (null until it has loaded). */
export const useSnapshot = (path: string): Snapshot | null => {
  const value = useSyncExternalStore(live.subscribe, live.get, () => null);
  return value?.path === path ? value : null;
};

/** Whether the open chapter is locked against rearranging. */
export const useLocked = () => useSyncExternalStore(live.subscribe, live.isLocked, () => false);
