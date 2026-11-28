import { afterEach, describe, expect, it } from 'vitest';
import { cached } from './appearance';

const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

function stubStoredAppearance(value: string | null) {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => value },
  });
}

afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'localStorage', original);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('cached appearance', () => {
  it('reads a cached legacy warm theme as zen and keeps the mode', () => {
    stubStoredAppearance(JSON.stringify({ theme: 'warm', mode: 'dark' }));
    expect(cached()).toEqual({ theme: 'zen', mode: 'dark' });
  });
  it('keeps a current cached value and falls back to the default when it is unreadable', () => {
    stubStoredAppearance(JSON.stringify({ theme: 'space', mode: 'dark' }));
    expect(cached()).toEqual({ theme: 'space', mode: 'dark' });
    stubStoredAppearance('{not json');
    expect(cached()).toEqual({ theme: 'zen', mode: 'system' });
  });
});
