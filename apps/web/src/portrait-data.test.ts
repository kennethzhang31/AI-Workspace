import { statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PORTRAIT_HAIR, PORTRAIT_PALETTE, PORTRAIT_TIERS } from './portrait-data';

describe('portrait data (from apps/web/scripts/portrait.py)', () => {
  it('has a small hex palette and hair indices inside it', () => {
    expect(PORTRAIT_PALETTE.length).toBeGreaterThanOrEqual(8);
    expect(PORTRAIT_PALETTE.length).toBeLessThanOrEqual(16);
    for (const colour of PORTRAIT_PALETTE) expect(colour).toMatch(/^#[0-9a-f]{6}$/);
    expect(PORTRAIT_HAIR.length).toBeGreaterThan(0);
    for (const index of PORTRAIT_HAIR) {
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(PORTRAIT_PALETTE.length);
    }
  });

  it('stores the same portrait at growing sizes, every row the width of its tier', () => {
    expect(PORTRAIT_TIERS.length).toBeGreaterThanOrEqual(4);
    const aspects: number[] = [];
    PORTRAIT_TIERS.forEach((tier, i) => {
      if (i > 0) expect(tier.rows).toBeGreaterThan(PORTRAIT_TIERS[i - 1]?.rows ?? 0);
      expect(tier.glyphs).toHaveLength(tier.rows);
      expect(tier.tones).toHaveLength(tier.rows);
      for (const row of [...tier.glyphs, ...tier.tones]) expect(row).toHaveLength(tier.cols);
      aspects.push(tier.cols / tier.rows);
    });
    expect(Math.max(...aspects) - Math.min(...aspects)).toBeLessThan(0.05);
  });

  it('keeps tone codes inside the palette and glyphs printable', () => {
    for (const tier of PORTRAIT_TIERS) {
      tier.tones.forEach((row, r) => {
        for (let c = 0; c < row.length; c++) {
          const tone = row[c] as string;
          const glyph = tier.glyphs[r]?.[c] as string;
          expect(glyph).toMatch(/^[ -~]$/);
          if (tone === '.') {
            expect(glyph).toBe(' ');
            continue;
          }
          const index = '0123456789abcdefghijklmnopqrstuv'.indexOf(tone);
          expect(index).toBeGreaterThanOrEqual(0);
          expect(index % 16).toBeLessThan(PORTRAIT_PALETTE.length);
        }
      });
    }
  });

  it('stores a winking eye patch for every size, inside the tier', () => {
    for (const tier of PORTRAIT_TIERS) {
      const { wink } = tier;
      expect(wink.col).toBeGreaterThanOrEqual(0);
      expect(wink.row).toBeGreaterThanOrEqual(0);
      expect(wink.col + wink.cols).toBeLessThanOrEqual(tier.cols);
      expect(wink.row + wink.rows).toBeLessThanOrEqual(tier.rows);
      for (const state of [wink.half, wink.closed]) {
        expect(state.glyphs).toHaveLength(wink.rows);
        expect(state.tones).toHaveLength(wink.rows);
        for (const row of [...state.glyphs, ...state.tones]) expect(row).toHaveLength(wink.cols);
        for (const row of state.tones) {
          for (const tone of row) {
            const index = '0123456789abcdef'.indexOf(tone);
            expect(index).toBeGreaterThanOrEqual(0);
            expect(PORTRAIT_HAIR).not.toContain(index);
          }
        }
      }
    }
  });

  it('keeps the closed lash line within the open eye, per size', () => {
    const lum = (hex: string) => {
      const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
      return 0.299 * r + 0.587 * g + 0.114 * b;
    };
    const dark = (tone: string) => {
      const index = '0123456789abcdef'.indexOf(tone);
      return (
        index >= 0 && !PORTRAIT_HAIR.includes(index) && lum(PORTRAIT_PALETTE[index] ?? '#fff') < 140
      );
    };
    for (const tier of PORTRAIT_TIERS) {
      const { wink } = tier;
      const open: number[] = [];
      for (let r = 0; r < wink.rows; r++) {
        const line = tier.tones[wink.row + r] ?? '';
        for (let c = 0; c < wink.cols; c++) if (dark(line[wink.col + c] ?? '.')) open.push(c);
      }
      const lash: number[] = [];
      wink.closed.tones.forEach((line) => {
        for (let c = 0; c < wink.cols; c++) if (dark(line[c] ?? '.')) lash.push(c);
      });
      expect(lash.length).toBeGreaterThan(0);
      expect(Math.min(...lash)).toBeGreaterThanOrEqual(Math.min(...open));
      expect(Math.max(...lash)).toBeLessThanOrEqual(Math.max(...open));
      // Narrower than the box: cells outside the eye are plain lid.
      expect(Math.max(...lash) - Math.min(...lash) + 1).toBeLessThan(wink.cols);
    }
  });

  it('has no faint cell with lit cells on all four sides, which would read as a hole', () => {
    for (const tier of PORTRAIT_TIERS) {
      const tone = (r: number, c: number) => tier.tones[r]?.[c] ?? '.';
      for (let r = 1; r < tier.rows - 1; r++) {
        for (let c = 1; c < tier.cols - 1; c++) {
          if ('ghijklmnopqrstuv'.includes(tone(r, c)) === false) continue;
          const sides = [tone(r, c - 1), tone(r, c + 1), tone(r - 1, c), tone(r + 1, c)];
          expect(sides.every((side) => side !== '.')).toBe(false);
        }
      }
    }
  });

  it('has a subject, and leaves the corners (the removed backdrop) empty', () => {
    for (const tier of PORTRAIT_TIERS) {
      const lit = tier.tones.join('').replaceAll('.', '').length;
      expect(lit / (tier.rows * tier.cols)).toBeGreaterThan(0.4);
      expect(tier.tones[0]?.[0]).toBe('.');
      expect(tier.tones[0]?.at(-1)).toBe('.');
    }
  });

  it('stays small enough to ship in the bundle', () => {
    expect(statSync(new URL('./portrait-data.ts', import.meta.url)).size).toBeLessThan(60_000);
  });
});
