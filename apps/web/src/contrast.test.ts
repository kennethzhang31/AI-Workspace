import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contrast, over, parseColour, type Rgb, readTokens } from './contrast';
import { DIM_ALPHA } from './pixel-field-logic';
import { PORTRAIT_PALETTE } from './portrait-data';

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

/** Each theme's own rule in styles.css, with what it inherits from the rule below it. */
const themes = [
  { name: 'zen light', selector: ':root {\n  color-scheme: light;', inherits: null },
  { name: 'zen dark', selector: ':root[data-mode="dark"] {', inherits: 'zen light' },
  { name: 'editorial light', selector: ':root[data-theme="editorial"] {', inherits: 'zen light' },
  {
    name: 'editorial dark',
    selector: ':root[data-theme="editorial"][data-mode="dark"] {',
    inherits: 'zen dark',
  },
  { name: 'space', selector: ':root[data-theme="space"] {', inherits: 'zen dark' },
  { name: 'dream girl', selector: ':root[data-theme="dreamgirl"] {', inherits: 'zen dark' },
] as const;

function tokensFor(name: string): Record<string, string> {
  const theme = themes.find((item) => item.name === name);
  if (!theme) throw new Error(name);
  const own = readTokens(css, theme.selector);
  return theme.inherits ? { ...tokensFor(theme.inherits), ...own } : own;
}

const rgbOf = (value: string | undefined): Rgb => parseColour(value ?? '#000000').rgb;

/** Every colour a creature can be drawn in for a theme. */
function creatureColours(tokens: Record<string, string>): Rgb[] {
  return Object.entries(tokens)
    .filter(([key]) => /^--pixel-(\d|gas-\d|pad-\d|accent)$/.test(key))
    .map(([, value]) => rgbOf(value));
}

describe('pixel field colours, read from styles.css', () => {
  for (const { name } of themes) {
    const tokens = tokensFor(name);
    const colours = creatureColours(tokens);

    it(`${name}: --subtle text stays at 4.5:1 over any creature colour at the dim level`, () => {
      expect(colours.length).toBeGreaterThanOrEqual(8);
      const page = rgbOf(tokens['--background']);
      const subtle = rgbOf(tokens['--subtle']);
      for (const colour of colours) {
        expect(contrast(subtle, over(colour, page, DIM_ALPHA))).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${name}: composer text is readable on the near-opaque fallback glass over any creature colour`, () => {
      const glass = parseColour(tokens['--composer-glass-fallback'] ?? '');
      expect(glass.alpha).toBeGreaterThanOrEqual(0.9);
      for (const key of ['--composer-soft', '--composer-ink']) {
        const text = rgbOf(tokens[key]);
        for (const colour of colours) {
          expect(contrast(text, over(glass.rgb, colour, glass.alpha))).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it(`${name}: composer text is readable on the glass over the plain page`, () => {
      const glass = parseColour(tokens['--composer-glass'] ?? '');
      const page = rgbOf(tokens['--background']);
      for (const key of ['--composer-soft', '--composer-ink']) {
        expect(
          contrast(rgbOf(tokens[key]), over(glass.rgb, page, glass.alpha)),
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  for (const { name } of themes) {
    it(`${name}: text and accent tokens stay at 4.5:1 on the page and on surfaces`, () => {
      const tokens = tokensFor(name);
      for (const ground of ['--background', '--surface', '--sidebar']) {
        for (const text of ['--foreground', '--muted', '--subtle', '--accent']) {
          expect(contrast(rgbOf(tokens[text]), rgbOf(tokens[ground]))).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(
        contrast(rgbOf(tokens['--accent-ink']), rgbOf(tokens['--accent'])),
      ).toBeGreaterThanOrEqual(4.5);
    });
  }

  for (const name of ['editorial light', 'editorial dark']) {
    it(`${name}: section labels stay readable on their muted ink blocks`, () => {
      const tokens = tokensFor(name);
      const page = rgbOf(tokens['--background']);
      const ink = rgbOf(tokens['--pixel-ink']);
      for (const key of ['--pixel-1', '--pixel-5', '--pixel-6', '--pixel-7']) {
        expect(contrast(ink, over(rgbOf(tokens[key]), page, 0.92))).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  it('dream girl: text stays at 4.5:1 over every portrait colour at the dim level', () => {
    const tokens = tokensFor('dream girl');
    const page = rgbOf(tokens['--background']);
    for (const colour of PORTRAIT_PALETTE) {
      // Portrait cells are drawn with a 0.9 fill, so the dim level is 0.9 of DIM_ALPHA.
      const cell = over(rgbOf(colour), page, DIM_ALPHA * 0.9);
      for (const text of ['--foreground', '--muted', '--subtle']) {
        expect(contrast(rgbOf(tokens[text]), cell)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('the fallback glass is more opaque than the live glass in every theme', () => {
    for (const { name } of themes) {
      const tokens = tokensFor(name);
      expect(parseColour(tokens['--composer-glass-fallback'] ?? '').alpha).toBeGreaterThan(
        parseColour(tokens['--composer-glass'] ?? '').alpha,
      );
    }
  });

  it('reads colours and tokens correctly', () => {
    expect(parseColour('#ff8000')).toEqual({ rgb: [255, 128, 0], alpha: 1 });
    expect(parseColour('rgb(27 26 24 / 0.58)')).toEqual({ rgb: [27, 26, 24], alpha: 0.58 });
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(readTokens('a { --x: #fff; --y: 3px; }\n}', 'a {')).toEqual({
      '--x': '#fff',
      '--y': '3px',
    });
  });
});
