import { useEffect, useMemo, useRef, useState } from 'react';
import { live, useLocked, useSnapshot } from './writing-live';
import { changeBetween, moveScene, sceneIndexAt, splitScenes } from './writing-outline';
import { analyse } from './writing-wordcount';

/** The chapter's scenes: click to jump, drag (or Alt+Up/Down) to reorder as one undo step. */
export function SceneOutline({ path }: { path: string }) {
  const snap = useSnapshot(path);
  const counts = useMemo(() => (snap ? analyse(snap.text) : null), [snap]);
  const scenes = counts?.scenes ?? [];
  const words = counts?.words ?? [];
  const locked = useLocked();
  const current = snap ? sceneIndexAt(scenes, snap.head) : null;
  const [over, setOver] = useState<number | null>(null);
  const drag = useRef<number | null>(null);
  const focusAfter = useRef<number | null>(null);
  const list = useRef<HTMLOListElement>(null);
  // After a move the list re-renders from the edited text; keep focus on the moved scene.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per new snapshot
  useEffect(() => {
    if (focusAfter.current === null) return;
    list.current?.querySelectorAll<HTMLButtonElement>('button')[focusAfter.current]?.focus();
    focusAfter.current = null;
  }, [snap]);
  const move = (from: number, to: number) => {
    const editor = live.editor(path);
    if (!editor || live.isLocked() || from === to) return;
    // The text as it is now, not the snapshot the list was drawn from.
    const before = editor.text();
    const count = splitScenes(before).scenes.length;
    if (to < 0 || to >= count || from >= count) return;
    const change = changeBetween(before, moveScene(before, from, to));
    if (change.from === change.to && !change.insert) return;
    editor.replace(change.from, change.to, change.insert);
    focusAfter.current = to;
  };
  if (!snap) return <p className="fine">Open the chapter to see its scenes.</p>;
  if (scenes.length === 0)
    return <p className="fine">No scenes yet. Add a “## ” heading (Ctrl+Shift+Enter).</p>;
  return (
    <ol className="writing-scenes" ref={list}>
      {scenes.map((scene, i) => (
        <li
          key={scene.start}
          className={`${i === current ? 'is-current ' : ''}${over === i ? 'is-over' : ''}`}
          onDragOver={(event) => {
            if (drag.current === null) return;
            event.preventDefault();
            setOver(i);
          }}
          onDragLeave={() => setOver((value) => (value === i ? null : value))}
          onDrop={(event) => {
            event.preventDefault();
            const from = drag.current;
            drag.current = null;
            setOver(null);
            if (from !== null) move(from, i);
          }}
          onDragEnd={() => {
            drag.current = null;
            setOver(null);
          }}
        >
          <span
            className="writing-scene-grip"
            aria-hidden="true"
            title={locked ? 'Reordering is off while a draft is pending' : 'Drag to reorder'}
            draggable={!locked}
            onDragStart={(event) => {
              drag.current = i;
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', String(i));
            }}
          >
            ⋮⋮
          </span>
          <button
            type="button"
            aria-current={i === current ? 'true' : undefined}
            title={
              locked
                ? 'Click to jump here'
                : 'Click to jump here. Alt+Up or Alt+Down moves the scene.'
            }
            onClick={() => live.editor(path)?.select(scene.start, scene.start)}
            onKeyDown={(event) => {
              if (locked || !event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown'))
                return;
              event.preventDefault();
              move(i, i + (event.key === 'ArrowUp' ? -1 : 1));
            }}
          >
            <span className="writing-scene-title">{scene.title || 'Untitled scene'}</span>
            <span className="fine">{(words[i] ?? 0).toLocaleString()} words</span>
            {scene.gist && <span className="writing-scene-gist">{scene.gist}</span>}
          </button>
        </li>
      ))}
    </ol>
  );
}
