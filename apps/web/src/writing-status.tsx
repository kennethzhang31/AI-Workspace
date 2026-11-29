import { useEffect, useMemo, useRef, useState } from 'react';
import { useSnapshot } from './writing-live';
import { sceneIndexAt } from './writing-outline';
import {
  analyse,
  type Day,
  dayKey,
  parseDay,
  recordChapter,
  selectionWords,
  wordsToday,
} from './writing-wordcount';

const GOAL_KEY = 'writing.goal';
const DAY_KEY = 'writing.day';

/** Local storage, or null when the browser refuses it. */
function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
const read = (key: string) => {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    storage()?.setItem(key, value);
  } catch {}
};

/** Word counts for the selection, the scene and the chapter, plus today's goal. */
export function StatusLine({
  path,
  preview,
  onPreview,
  typography,
}: {
  path: string;
  preview: boolean;
  onPreview: (on: boolean) => void;
  typography: 'smart' | 'straight';
}) {
  const snap = useSnapshot(path);
  const counts = useMemo(() => (snap ? analyse(snap.text) : null), [snap]);
  const here = useMemo(() => {
    if (!snap || !counts) return null;
    const index = sceneIndexAt(counts.scenes, snap.head);
    return index === null ? counts.intro : (counts.words[index] ?? 0);
  }, [snap, counts]);
  const selected = useMemo(
    () => (snap && snap.from < snap.to ? selectionWords(snap.text, snap.from, snap.to) : 0),
    [snap],
  );
  const canStore = useMemo(() => {
    try {
      return storage() !== null;
    } catch {
      return false;
    }
  }, []);
  const [goal, setGoal] = useState(() => Number(read(GOAL_KEY)) || 0);
  const [editing, setEditing] = useState(false);
  const day = useRef<Day>(parseDay(read(DAY_KEY), dayKey(new Date())));
  const [added, setAdded] = useState(() => wordsToday(day.current));
  const total = counts?.total;
  useEffect(() => {
    if (total === undefined) return;
    const today = dayKey(new Date());
    // The stored day is the truth: another tab may have added to it since this one last wrote.
    const stored = read(DAY_KEY);
    const base =
      stored === null ? parseDay(JSON.stringify(day.current), today) : parseDay(stored, today);
    const next = recordChapter(base, path, total);
    day.current = next;
    if (next !== base || stored === null) write(DAY_KEY, JSON.stringify(next));
    setAdded(wordsToday(next));
  }, [path, total]);
  const save = (value: string) => {
    const n = Math.max(0, Math.floor(Number(value)) || 0);
    setGoal(n);
    write(GOAL_KEY, String(n));
    setEditing(false);
  };
  const fmt = (n: number) => n.toLocaleString();
  return (
    <footer className="writing-status">
      <span aria-live="off">
        {selected > 0 && <strong>{fmt(selected)} selected · </strong>}
        {here !== null && <>Scene {fmt(here)} · </>}
        Chapter {counts ? fmt(counts.total) : 0} words
      </span>
      {canStore &&
        (editing ? (
          <form
            className="writing-goal"
            onSubmit={(event) => {
              event.preventDefault();
              save(new FormData(event.currentTarget).get('goal')?.toString() ?? '');
            }}
          >
            <label>
              Daily goal (0 = off){' '}
              <input
                name="goal"
                type="number"
                min={0}
                step={50}
                defaultValue={goal}
                // biome-ignore lint/a11y/noAutofocus: the field opens because it was asked for
                autoFocus
                onKeyDown={(event) => event.key === 'Escape' && setEditing(false)}
              />
            </label>
            <button type="submit">Set</button>
          </form>
        ) : (
          <button type="button" className="writing-goal-button" onClick={() => setEditing(true)}>
            {goal > 0 ? (
              <>
                {fmt(added)} / {fmt(goal)} today
                <progress
                  value={Math.min(added, goal)}
                  max={goal}
                  aria-label="Progress toward today's word goal"
                />
              </>
            ) : (
              'Set a daily goal'
            )}
          </button>
        ))}
      <span className="writing-status-spacer" />
      <label className="writing-status-toggle" title="Hide Markdown marks away from the cursor">
        <input
          type="checkbox"
          checked={preview}
          onChange={(event) => onPreview(event.target.checked)}
        />
        Live preview
      </label>
      <span className="fine" title="Set typography: straight in the fic's Fic.md to turn this off">
        {typography === 'smart' ? 'Smart quotes' : 'Straight quotes'}
      </span>
    </footer>
  );
}
