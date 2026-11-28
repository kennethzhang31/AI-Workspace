import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PixelField, startPixelField } from './pixel-field';

interface Fakes {
  added: string[];
  removed: string[];
  reads: { content: number };
  observed: unknown[];
}

const saved: Record<string, unknown> = {};
const names = [
  'window',
  'document',
  'MutationObserver',
  'ResizeObserver',
  'getComputedStyle',
  'NodeFilter',
];

/** A stand-in for the browser with just the surface the field touches, and counters for what it reads. */
function installBrowser(): Fakes {
  const fakes: Fakes = { added: [], removed: [], reads: { content: 0 }, observed: [] };
  for (const name of names) saved[name] = (globalThis as Record<string, unknown>)[name];
  const listeners = (log: string[], undo: string[]) => ({
    addEventListener: (type: string) => log.push(type),
    removeEventListener: (type: string) => undo.push(type),
  });
  class FakeObserver {
    observe(target: unknown) {
      fakes.observed.push(target);
    }
    disconnect() {}
  }
  Object.assign(globalThis, {
    window: {
      ...listeners(fakes.added, fakes.removed),
      innerWidth: 1440,
      innerHeight: 900,
      devicePixelRatio: 1,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      matchMedia: () => ({ matches: false, ...listeners(fakes.added, fakes.removed) }),
    },
    document: {
      documentElement: { dataset: { theme: 'zen' } },
      body: {},
      hidden: false,
      fonts: undefined,
      querySelector: () => null,
      createRange: () => ({ selectNodeContents() {}, getClientRects: () => [] }),
      ...listeners(fakes.added, fakes.removed),
    },
    MutationObserver: FakeObserver,
    ResizeObserver: FakeObserver,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    NodeFilter: { SHOW_TEXT: 4 },
  });
  return fakes;
}

function restoreBrowser() {
  for (const name of names) {
    if (saved[name] === undefined) Reflect.deleteProperty(globalThis, name);
    else Object.assign(globalThis, { [name]: saved[name] });
  }
}

/** A layer and canvas stub. Reading the page content (its box) is counted. */
function stubElements(context: object | null, fakes?: Fakes) {
  const sidebar = {
    name: 'sidebar',
    getBoundingClientRect: () => ({ left: 0, right: 248, width: 248 }),
  };
  const content = {
    matches: () => false,
    getBoundingClientRect: () => {
      if (fakes) fakes.reads.content++;
      return { top: 0, bottom: 100, left: 0, right: 100, width: 100, height: 100 };
    },
    getClientRects: () => [],
    childNodes: [],
  };
  const layer = {
    style: {} as Record<string, string>,
    dataset: {} as Record<string, string>,
    clientWidth: 400,
    clientHeight: 300,
    parentElement: {
      ...content,
      querySelector: (selector: string) => (selector.includes('sidebar') ? sidebar : null),
    },
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 400,
      bottom: 300,
      width: 400,
      height: 300,
    }),
  } as unknown as HTMLElement;
  const canvas = { width: 0, height: 0, getContext: () => context } as unknown as HTMLCanvasElement;
  return { layer, canvas, sidebar };
}

const ctx = new Proxy({}, { get: () => () => undefined, set: () => true });

describe('PixelField', () => {
  let fakes: Fakes;
  beforeEach(() => {
    fakes = installBrowser();
  });
  afterEach(restoreBrowser);

  it('renders a hidden, non-interactive layer with a canvas', () => {
    const html = renderToStaticMarkup(<PixelField prominent />);
    expect(html).toContain('class="pixel-field"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('<canvas');
  });

  it('does not throw without a 2D context, and draws nothing', () => {
    const { layer, canvas } = stubElements(null);
    const handle = startPixelField(layer, canvas, true);
    expect(() => handle.setProminent(false)).not.toThrow();
    expect(() => handle.stop()).not.toThrow();
  });

  it('removes every listener and timer it added on stop', () => {
    const { layer, canvas } = stubElements(ctx, fakes);
    const handle = startPixelField(layer, canvas, false);
    handle.setProminent(true);
    handle.stop();
    for (const type of new Set(fakes.added)) {
      expect(fakes.removed.filter((item) => item === type).length).toBeGreaterThanOrEqual(
        fakes.added.filter((item) => item === type).length,
      );
    }
  });

  it('watches the sidebar as well as the layer, so a collapse re-runs the layout', () => {
    const { layer, canvas, sidebar } = stubElements(ctx, fakes);
    const handle = startPixelField(layer, canvas, false);
    expect(fakes.observed).toContain(layer);
    expect(fakes.observed).toContain(sidebar);
    handle.stop();
  });

  it('never reads the page while the field is dimmed, however long the page is', () => {
    const { layer, canvas } = stubElements(ctx, fakes);
    const handle = startPixelField(layer, canvas, false);
    handle.setProminent(false);
    expect(fakes.reads.content).toBe(0);
    handle.stop();
  });

  it('reads the page once it is prominent', () => {
    const { layer, canvas } = stubElements(ctx, fakes);
    const handle = startPixelField(layer, canvas, true);
    expect(fakes.reads.content).toBeGreaterThan(0);
    handle.stop();
  });
});
