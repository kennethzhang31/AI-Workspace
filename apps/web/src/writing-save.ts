export type SaveState = 'saved' | 'dirty' | 'saving' | 'conflict' | 'error';

export type SaveQueueOptions = {
  text: string;
  version: string;
  /** Quiet time after the last edit before a save starts. */
  delay?: number;
  send: (text: string, baseVersion: string) => Promise<{ version: string }>;
  /** True when the failure means the file is no longer what the editor loaded. */
  isConflict: (error: unknown) => boolean;
  onState: (state: SaveState) => void;
  onSaved: (text: string, version: string) => void;
  onFailure: (error: unknown, text: string, conflict: boolean) => void;
};

/**
 * One note's autosave: one save in flight at a time, edits made meanwhile are saved afterwards
 * with the version the previous save returned, and a conflict stops further saves.
 */
export function createSaveQueue(options: SaveQueueOptions) {
  const delay = options.delay ?? 1000;
  let text = options.text;
  let version = options.version;
  let dirty = false;
  let halted = false;
  let disposed = false;
  let inflight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const emit = (state: SaveState) => {
    if (!disposed) options.onState(state);
  };
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const schedule = () => {
    clear();
    if (!halted) timer = setTimeout(() => void flush(), delay);
  };
  function flush(): Promise<void> {
    clear();
    if (inflight) return inflight;
    if (!dirty || halted) return Promise.resolve();
    const sent = text;
    emit('saving');
    inflight = (async () => {
      await Promise.resolve();
      try {
        const result = await options.send(sent, version);
        version = result.version;
        dirty = text !== sent;
        options.onSaved(sent, result.version);
      } catch (error) {
        halted = options.isConflict(error);
        inflight = null;
        emit(halted ? 'conflict' : 'error');
        options.onFailure(error, text, halted);
        return;
      }
      inflight = null;
      if (!dirty) return emit('saved');
      emit('dirty');
      if (disposed) await flush();
      else schedule();
    })();
    return inflight;
  }
  return {
    edit(next: string) {
      text = next;
      dirty = true;
      if (halted) return;
      if (!inflight) emit('dirty');
      if (!inflight) schedule();
    },
    flush,
    /** Stops reporting state and saves whatever is pending; resolves when nothing is in flight. */
    dispose(): Promise<void> | null {
      disposed = true;
      clear();
      if (dirty && !halted && !inflight) void flush();
      return inflight;
    },
    pending: () => dirty && !halted,
    text: () => text,
    version: () => version,
  };
}

/** Saves `text` as a new note next to `path`, trying `(copy)`, `(copy 2)` and so on. */
export async function saveAsCopy(
  write: (path: string, content: string) => Promise<unknown>,
  isTaken: (error: unknown) => boolean,
  path: string,
  text: string,
): Promise<string> {
  const stem = path.replace(/\.md$/, '');
  for (let n = 1; n < 20; n++) {
    const copy = `${stem} (copy${n > 1 ? ` ${n}` : ''}).md`;
    try {
      await write(copy, text);
      return copy;
    } catch (error) {
      if (!isTaken(error)) throw error;
    }
  }
  throw new Error('Too many copies of this note already exist');
}
