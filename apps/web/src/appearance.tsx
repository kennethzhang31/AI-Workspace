import { type Appearance, appearanceInput, DEFAULT_APPEARANCE } from '@ai-workspace/shared';
import { useEffect, useState } from 'react';
import { createApi } from './api';

const api = createApi();
// The engine owns the setting; this copy only avoids a flash of the default theme on load.
const CACHE_KEY = 'ai-workspace.appearance';
const THEMES: { id: Appearance['theme']; label: string }[] = [
  { id: 'zen', label: 'Zen' },
  { id: 'editorial', label: 'Editorial' },
  { id: 'space', label: 'Space (dark)' },
  { id: 'dreamgirl', label: 'Dream girl (dark)' },
];
const MODES: { id: Appearance['mode']; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
];

function prefersLight() {
  return typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: light)').matches
    : false;
}
/** Space and Dream girl are dark only; System follows the OS. */
const DARK_ONLY: readonly Appearance['theme'][] = ['space', 'dreamgirl'];
export function resolveMode(value: Appearance, light = prefersLight()): 'light' | 'dark' {
  if (DARK_ONLY.includes(value.theme)) return 'dark';
  return value.mode === 'system' ? (light ? 'light' : 'dark') : value.mode;
}
export function applyAppearance(value: Appearance) {
  const root = document.documentElement;
  root.dataset.theme = value.theme;
  root.dataset.mode = resolveMode(value);
}
export function cached(): Appearance {
  try {
    // The shared schema reads a cached `warm` as `zen`, so an upgraded browser keeps its mode.
    const parsed = appearanceInput.safeParse(JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null'));
    if (parsed.success) return parsed.data;
  } catch {}
  return DEFAULT_APPEARANCE;
}
function remember(value: Appearance) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(value));
  } catch {}
}
/** Runs before first render so the page never paints in the wrong theme. */
export function applyCachedAppearance() {
  applyAppearance(cached());
}

export function AppearancePicker() {
  const [value, setValue] = useState(cached);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api.appearance(controller.signal).then(
      (saved) => {
        // An engine still on the old schema may answer with `warm`; read it as `zen`.
        const parsed = appearanceInput.safeParse(saved);
        if (!parsed.success) return;
        setValue(parsed.data);
        remember(parsed.data);
      },
      () => {},
    );
    return () => controller.abort();
  }, []);
  useEffect(() => {
    applyAppearance(value);
    if (value.mode !== 'system' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-color-scheme: light)');
    const follow = () => applyAppearance(value);
    query.addEventListener('change', follow);
    return () => query.removeEventListener('change', follow);
  }, [value]);
  const choose = (next: Appearance) => {
    const previous = value;
    setValue(next);
    setError('');
    api.saveAppearance(next).then(remember, () => {
      setValue(previous);
      setError('Could not save appearance. The previous choice is kept.');
    });
  };
  return (
    <details className="appearance-picker">
      <summary>Appearance</summary>
      <label>
        <span>Theme</span>
        <select
          value={value.theme}
          onChange={(event) =>
            choose({ ...value, theme: event.currentTarget.value as Appearance['theme'] })
          }
        >
          {THEMES.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>Mode</span>
        <select
          value={DARK_ONLY.includes(value.theme) ? 'dark' : value.mode}
          disabled={DARK_ONLY.includes(value.theme)}
          onChange={(event) =>
            choose({ ...value, mode: event.currentTarget.value as Appearance['mode'] })
          }
        >
          {MODES.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      {DARK_ONLY.includes(value.theme) && (
        <p className="fine">{value.theme === 'space' ? 'Space' : 'Dream girl'} is dark only</p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </details>
  );
}
