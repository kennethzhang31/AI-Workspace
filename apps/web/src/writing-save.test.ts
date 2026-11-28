import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSaveQueue, type SaveState, saveAsCopy } from './writing-save';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(send: (text: string, base: string) => Promise<{ version: string }>) {
  const states: SaveState[] = [];
  const failures: unknown[] = [];
  const queue = createSaveQueue({
    text: 'a',
    version: 'v0',
    send,
    isConflict: (error) => error === 'conflict',
    onState: (state) => states.push(state),
    onSaved: () => {},
    onFailure: (error) => failures.push(error),
  });
  return { queue, states, failures };
}

describe('save queue', () => {
  it('saves once after the quiet period', async () => {
    const send = vi.fn(async () => ({ version: 'v1' }));
    const { queue, states } = setup(send);
    queue.edit('b');
    queue.edit('bc');
    await vi.advanceTimersByTimeAsync(999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledExactlyOnceWith('bc', 'v0');
    expect(states.at(-1)).toBe('saved');
  });
  it('never overlaps saves; edits during a save go out next with the new version', async () => {
    let release: (value: { version: string }) => void = () => {};
    const send = vi
      .fn<(text: string, base: string) => Promise<{ version: string }>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue({ version: 'v2' });
    const { queue, states } = setup(send);
    queue.edit('b');
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(1);
    queue.edit('bc');
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledTimes(1);
    release({ version: 'v1' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('bc', 'v1');
    expect(states.at(-1)).toBe('saved');
  });
  it('stops after a conflict and reports it', async () => {
    const send = vi.fn().mockRejectedValue('conflict');
    const { queue, states, failures } = setup(send);
    queue.edit('b');
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.at(-1)).toBe('conflict');
    expect(failures).toEqual(['conflict']);
    queue.edit('bc');
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('retries after other errors on the next edit', async () => {
    const send = vi
      .fn<(text: string, base: string) => Promise<{ version: string }>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ version: 'v1' });
    const { queue, states } = setup(send);
    queue.edit('b');
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.at(-1)).toBe('error');
    queue.edit('bc');
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenLastCalledWith('bc', 'v0');
    expect(states.at(-1)).toBe('saved');
  });
  it('saves pending edits when disposed, and stays quiet afterwards', async () => {
    const send = vi.fn(async () => ({ version: 'v1' }));
    const { queue, states } = setup(send);
    queue.edit('b');
    const done = queue.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await done;
    expect(send).toHaveBeenCalledExactlyOnceWith('b', 'v0');
    expect(states).toEqual(['dirty']);
  });
});

describe('typing while saves are in flight', () => {
  it('never sends a stale base version and saves the final text', async () => {
    // A tiny file on "disk": a save succeeds only when it names the current version.
    let disk = { text: 'a', version: 0 };
    const conflicts: unknown[] = [];
    const send = vi.fn(async (text: string, base: string) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (base !== `v${disk.version}`) throw 'conflict';
      disk = { text, version: disk.version + 1 };
      return { version: `v${disk.version}` };
    });
    const queue = createSaveQueue({
      text: 'a',
      version: 'v0',
      delay: 100,
      send,
      isConflict: (error) => error === 'conflict',
      onState: () => {},
      onSaved: () => {},
      onFailure: (error) => conflicts.push(error),
    });
    let typed = '';
    for (let i = 0; i < 40; i++) {
      typed += 'x';
      queue.edit(typed);
      await vi.advanceTimersByTimeAsync(150);
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(conflicts).toEqual([]);
    expect(disk.text).toBe(typed);
    expect(send.mock.calls.length).toBeGreaterThan(2);
    expect(queue.pending()).toBe(false);
  });
});

describe('saveAsCopy', () => {
  it('picks the first free copy name', async () => {
    const taken = new Set(['A/N (copy).md']);
    const write = vi.fn(async (path: string) => {
      if (taken.has(path)) throw 'exists';
    });
    expect(await saveAsCopy(write, (e) => e === 'exists', 'A/N.md', 'x')).toBe('A/N (copy 2).md');
  });
  it('surfaces other errors', async () => {
    await expect(
      saveAsCopy(
        async () => {
          throw new Error('disk');
        },
        () => false,
        'N.md',
        'x',
      ),
    ).rejects.toThrow('disk');
  });
});
