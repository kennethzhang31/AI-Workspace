import { describe, expect, it } from 'vitest';
import {
  buildGhostMask,
  cometHead,
  createScene,
  DIM_ALPHA,
  type FieldPalette,
  type FieldTheme,
  FLOWER_PADS,
  type Focus,
  fixedOrbit,
  frameCells,
  hash,
  koiField,
  LAP_SECONDS,
  nearView,
  orbitFor,
  PADS,
  PITCH,
  padCells,
  padPlacements,
  type Rect,
  STEP_HZ,
  shouldMeasure,
  visibleCentre,
} from './pixel-field-logic';

const palette: FieldPalette = {
  colours: ['#c1', '#c2', '#c3', '#c4', '#c5', '#c6', '#c7', '#c8'],
  gas: ['#g1', '#g2', '#g3', '#g4', '#g5'],
  pads: ['#p1', '#p2', '#p3'],
  ink: '#ink',
  accent: '#lime',
  mono: 'monospace',
};
const size = { cols: 43, rows: 32 };
const LAP = STEP_HZ * LAP_SECONDS;

function scene(theme: FieldTheme, grid = size) {
  return createScene({ ...grid, theme });
}

/** Deterministic rectangles, so the mask tests are repeatable. */
function rectsFor(seed: number, count: number): Rect[] {
  return Array.from({ length: count }, (_, i) => {
    const left = hash(seed, i, 1) * 1200;
    const top = hash(seed, i, 2) * 800;
    return {
      left,
      top,
      right: left + 40 + hash(seed, i, 3) * 300,
      bottom: top + 14 + hash(seed, i, 4) * 60,
    };
  });
}

/** Screen shapes the field must handle: a laptop, a phone and a very wide display. */
const shapes: { name: string; cols: number; rows: number; focus: Focus }[] = [
  { name: 'laptop', cols: 43, rows: 32, focus: { x: 21, y: 15, rx: 14, ry: 9 } },
  { name: 'phone', cols: 13, rows: 29, focus: { x: 6, y: 14, rx: 5, ry: 12 } },
  { name: 'wide', cols: 80, rows: 40, focus: { x: 40, y: 19, rx: 24, ry: 11 } },
];

/** Solid body cells of one koi, as [row, col]. */
function solidCells(cols: number, cells: Map<number, { density: number }>): number[][] {
  const out: number[][] = [];
  for (const [key, cell] of cells) {
    if (cell.density > 0.55) out.push([Math.floor(key / cols), key % cols]);
  }
  return out;
}

/** True if every cell is reachable from the first through its eight neighbours. */
function connected8(cells: number[][]): boolean {
  if (cells.length === 0) return false;
  const key = (r: number, c: number) => `${r},${c}`;
  const set = new Set(cells.map(([r, c]) => key(r ?? 0, c ?? 0)));
  const start = cells[0] ?? [0, 0];
  const seen = new Set([key(start[0] ?? 0, start[1] ?? 0)]);
  const stack = [start];
  while (stack.length) {
    const [r = 0, c = 0] = stack.pop() ?? [];
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const k = key(r + dr, c + dc);
        if ((dr || dc) && set.has(k) && !seen.has(k)) {
          seen.add(k);
          stack.push([r + dr, c + dc]);
        }
      }
    }
  }
  return seen.size === set.size;
}

/** Empty cells inside the body's bounding box that the outside cannot reach through empty cells. */
function holes(cells: number[][]): number {
  const rows = cells.map(([r]) => r ?? 0);
  const cols = cells.map(([, c]) => c ?? 0);
  const [r0, r1] = [Math.min(...rows) - 1, Math.max(...rows) + 1];
  const [c0, c1] = [Math.min(...cols) - 1, Math.max(...cols) + 1];
  const solid = new Set(cells.map(([r, c]) => `${r},${c}`));
  const outside = new Set<string>([`${r0},${c0}`]);
  const stack: [number, number][] = [[r0, c0]];
  while (stack.length) {
    const [r = 0, c = 0] = stack.pop() ?? [];
    for (const [dr, dc] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const rr = r + dr;
      const cc = c + dc;
      const k = `${rr},${cc}`;
      if (rr < r0 || rr > r1 || cc < c0 || cc > c1 || outside.has(k) || solid.has(k)) continue;
      outside.add(k);
      stack.push([rr, cc]);
    }
  }
  let inside = 0;
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (!solid.has(`${r},${c}`) && !outside.has(`${r},${c}`)) inside++;
    }
  }
  return inside;
}

describe('pixel field logic', () => {
  it('hash is deterministic and stays in [0, 1)', () => {
    expect(hash(3, 4, 5)).toBe(hash(3, 4, 5));
    for (let i = 0; i < 200; i++) {
      const value = hash(i, i * 7, i * 13);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  it('gives each theme its own subjects', () => {
    const kinds = (theme: FieldTheme) => new Set(scene(theme).specs.map((spec) => spec.kind));
    expect([...kinds('zen')]).toEqual(['koi']);
    expect([...kinds('editorial')]).toEqual(['newspaper', 'note']);
    expect(kinds('space')).toEqual(new Set(['comet', 'station', 'planet', 'galaxy', 'gas']));
  });

  it('runs exactly two koi at every screen size, and a fixed number of everything else', () => {
    for (const shape of shapes) {
      const count = (theme: FieldTheme, kind: string) =>
        createScene({ cols: shape.cols, rows: shape.rows, theme }).specs.filter(
          (spec) => spec.kind === kind,
        ).length;
      expect(count('zen', 'koi')).toBe(2);
      expect(count('editorial', 'newspaper')).toBe(1);
      expect(count('editorial', 'note')).toBe(1);
      expect(count('space', 'comet')).toBe(2);
      expect(count('space', 'galaxy')).toBe(1);
      expect(count('space', 'gas')).toBe(3);
    }
  });

  it('only comets carry the lime accent: Zen and Editorial never show it, Space shows it on a comet head', () => {
    for (const theme of ['zen', 'editorial'] as const) {
      for (let step = 0; step < 600; step += 30) {
        for (const cell of frameCells(scene(theme), palette, step)) {
          expect(cell.fill).not.toBe('#lime');
          expect(cell.color).not.toBe('#lime');
        }
      }
    }
    const field = scene('space');
    const headAtStart = frameCells(field, palette, 0).filter((c) => c.fill === '#lime');
    expect(headAtStart.length).toBeGreaterThan(0);
    const comet = field.specs.find((spec) => spec.kind === 'comet' && spec.lime);
    expect(comet).toBeDefined();
    if (comet?.kind === 'comet') {
      const head = cometHead(comet, field, 0);
      expect(headAtStart.some((c) => c.col === head.x && c.row === head.y)).toBe(true);
    }
  });

  it('keeps every full-strength cell clear of page text, on the static frame and on a moving frame', () => {
    for (const theme of ['zen', 'editorial', 'space'] as const) {
      const field = scene(theme);
      for (const seed of [1, 2, 3]) {
        const rects = rectsFor(seed, 14);
        const ghost = buildGhostMask(rects, field.cols, field.rows);
        for (const step of [0, 137]) {
          for (const cell of frameCells(field, palette, step, { ghost })) {
            const left = cell.col * PITCH;
            const top = cell.row * PITCH;
            const touchesText = rects.some(
              (rect) =>
                left + PITCH > rect.left - PITCH &&
                left < rect.right + PITCH &&
                top + PITCH > rect.top - PITCH &&
                top < rect.bottom + PITCH,
            );
            if (touchesText) expect(cell.alpha).toBeLessThanOrEqual(DIM_ALPHA + 1e-9);
          }
        }
      }
    }
  });

  it('dims everything at the dim level, and hides tier 1 creatures', () => {
    const field = scene('space');
    const dimmed = frameCells(field, palette, 40, { levels: { full: DIM_ALPHA, sparse: 0 } });
    expect(dimmed.length).toBeGreaterThan(0);
    for (const cell of dimmed) expect(cell.alpha).toBeLessThanOrEqual(DIM_ALPHA + 1e-9);
    // On its own, so the cells it adds cannot be hidden by the rest of the busy scene.
    const sparseOnly = { ...field, specs: field.specs.filter((spec) => spec.tier === 1) };
    expect(sparseOnly.specs.length).toBeGreaterThan(0);
    let visibleExtra = false;
    for (let step = 0; step < 500; step += 20) {
      const full = frameCells(sparseOnly, palette, step);
      const sparse = frameCells(sparseOnly, palette, step, {
        levels: { full: DIM_ALPHA, sparse: 0 },
      });
      if (full.length > sparse.length) visibleExtra = true;
    }
    expect(visibleExtra).toBe(true);
  });

  it('is deterministic for a step and keeps every cell inside the grid', () => {
    for (const theme of ['zen', 'space'] as const) {
      const field = scene(theme);
      const first = frameCells(field, palette, 120);
      expect(frameCells(field, palette, 120)).toEqual(first);
      for (const cell of first) {
        expect(cell.col).toBeGreaterThanOrEqual(0);
        expect(cell.col).toBeLessThan(size.cols);
        expect(cell.row).toBeGreaterThanOrEqual(0);
        expect(cell.row).toBeLessThan(size.rows);
      }
    }
  });

  it('moves the creatures between steps', () => {
    for (const theme of ['zen', 'space', 'editorial'] as const) {
      const field = scene(theme);
      const key = (step: number) =>
        frameCells(field, palette, step)
          .map((c) => `${c.col},${c.row}`)
          .join('|');
      expect(key(0)).not.toBe(key(40));
    }
  });

  it('wraps comets only once they are fully off screen, so the wrap never pops', () => {
    const field = scene('space');
    for (const spec of field.specs) {
      if (spec.kind !== 'comet') continue;
      let previous = cometHead(spec, field, 0);
      for (let step = 1; step < 4000; step++) {
        const head = cometHead(spec, field, step);
        const jump = Math.max(Math.abs(head.x - previous.x), Math.abs(head.y - previous.y));
        if (jump > 2) {
          const outside = previous.y <= -spec.len - 2 || previous.y >= field.rows + spec.len + 2;
          expect(outside).toBe(true);
        }
        previous = head;
      }
    }
  });
});

describe('koi orbit', () => {
  const koi = (theme = 'zen' as FieldTheme) =>
    scene(theme).specs.flatMap((spec) => (spec.kind === 'koi' ? [spec] : []));

  it('puts two koi half a lap apart on one shared orbit, at opposite sides of the centre', () => {
    for (const shape of shapes) {
      const field = { ...scene('zen', shape), focus: shape.focus };
      const orbit = orbitFor(field);
      const [a, b] = koi();
      if (!a || !b) throw new Error('missing koi');
      const centroid = (spec: typeof a) => {
        const cells = solidCells(field.cols, koiField(spec, field, 0).cells);
        return [
          cells.reduce((sum, [r = 0]) => sum + r, 0) / cells.length,
          cells.reduce((sum, [, c = 0]) => sum + c, 0) / cells.length,
        ];
      };
      const [ra = 0, ca = 0] = centroid(a);
      const [rb = 0, cb = 0] = centroid(b);
      // Seen from the orbit's centre, the two bodies point in opposite directions.
      const dot = (ca - orbit.x) * (cb - orbit.x) + (ra - orbit.y) * (rb - orbit.y);
      expect(dot).toBeLessThan(0);
    }
  });

  it('shows both koi in full at step 0, so the reduced-motion frame loses nothing', () => {
    for (const shape of shapes) {
      const field = { ...scene('zen', shape), focus: shape.focus };
      const orbit = orbitFor(field);
      for (const spec of koi()) {
        const solidCount = (f: Parameters<typeof koiField>[1]) =>
          solidCells(f.cols, koiField(spec, f, 0).cells).length;
        const inside = solidCount(field);
        // The same orbit on a grid with a big margin: a clipped body would have more cells there.
        const roomy = {
          cols: shape.cols + 80,
          rows: shape.rows + 80,
          focus: { ...orbit, x: orbit.x + 40, y: orbit.y + 40 },
        };
        expect(inside).toBe(solidCount(roomy));
      }
    }
  });

  it('keeps each body one connected mass with no holes, at every heading, across a whole lap', () => {
    for (const shape of shapes) {
      const field = { ...scene('zen', shape), focus: shape.focus };
      for (const spec of koi()) {
        for (let step = 0; step < LAP; step += 11) {
          const solid = solidCells(field.cols, koiField(spec, field, step).cells);
          expect(solid.length).toBeGreaterThan(18);
          expect(connected8(solid)).toBe(true);
          expect(holes(solid)).toBe(0);
        }
      }
    }
  });

  it('is three to four solid cells across at its widest where it runs straight', () => {
    // A very wide, flat orbit: along its top and bottom the body runs level, so a column of solid
    // cells is the body's thickness.
    const flat = {
      ...scene('zen', { cols: 120, rows: 40 }),
      focus: { x: 60, y: 20, rx: 44, ry: 12 },
    };
    const orbit = orbitFor(flat);
    let widest = 0;
    for (const spec of koi()) {
      for (let step = 0; step < LAP; step += 7) {
        const solid = solidCells(flat.cols, koiField(spec, flat, step).cells);
        const columns = new Map<number, number>();
        for (const [row = 0, col = 0] of solid) {
          // Only the level stretches of the orbit, far from its ends.
          if (Math.abs(Math.abs(row - orbit.y) - orbit.ry) <= 1 && Math.abs(col - orbit.x) < 30) {
            columns.set(col, (columns.get(col) ?? 0) + 1);
          }
        }
        for (const count of columns.values()) widest = Math.max(widest, count);
      }
    }
    expect(widest).toBeGreaterThanOrEqual(3);
    expect(widest).toBeLessThanOrEqual(4);
  });

  it('is about a quarter of the orbit long', () => {
    const shape = shapes[0];
    if (!shape) throw new Error('no shape');
    const field = { ...scene('zen', shape), focus: shape.focus };
    const [spec] = koi();
    if (!spec) throw new Error('no koi');
    const { length } = koiField(spec, field, 0);
    const { rx, ry } = orbitFor(field);
    const circumference = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
    expect(length).toBeGreaterThan(circumference / 4 - 1);
    expect(length).toBeLessThan(circumference / 4 + 1);
  });

  it('circles the centre it is given, and follows it when it moves', () => {
    const a = { ...scene('zen'), focus: { x: 14, y: 12, rx: 9, ry: 7 } };
    const b = { ...scene('zen'), focus: { x: 28, y: 20, rx: 9, ry: 7 } };
    const [spec] = koi();
    if (!spec) throw new Error('no koi');
    const keys = (field: typeof a) =>
      [...koiField(spec, field, 0).cells.keys()].sort((x, y) => x - y);
    expect(keys(a)).not.toEqual(keys(b));
  });

  it('draws a rich tonal range: bright solid cells, translucent mid cells, glyph-only cells and specks', () => {
    const field = scene('zen');
    const cells = frameCells(field, palette, 30);
    const solid = cells.filter((c) => c.fill && c.fillAlpha > 0.8);
    const translucent = cells.filter((c) => c.fill && c.fillAlpha < 0.6);
    const glyphOnly = cells.filter((c) => !c.fill && c.glyph && c.alpha > 0.5);
    const specks = cells.filter((c) => !c.fill && c.alpha > 0 && c.alpha < 0.5);
    expect(solid.length).toBeGreaterThan(20);
    expect(translucent.length).toBeGreaterThan(5);
    expect(glyphOnly.length).toBeGreaterThan(3);
    expect(specks.length).toBeGreaterThan(0);
    // Solid cells carry a dark glyph; the fills use several palette colours, not one.
    expect(solid.every((c) => c.color === '#ink')).toBe(true);
    expect(new Set(solid.map((c) => c.fill)).size).toBeGreaterThanOrEqual(4);
  });
});

describe('space and editorial subjects', () => {
  it('draws each gas cloud with an alpha that falls smoothly from centre to edge, with no glyphs', () => {
    const field = scene('space');
    for (const spec of field.specs) {
      if (spec.kind !== 'gas') continue;
      const x = field.cols * spec.fx;
      const y = field.rows * spec.fy;
      const radius = Math.round(
        Math.max(8, Math.min(13, Math.round(field.cols * 0.24))) * (spec.scale ?? 1),
      );
      const tints = new Set(['#g1', '#g2', '#g3', '#g4', '#g5']);
      const cells = frameCells(field, palette, 0).filter(
        (c) => c.glyph === '' && c.fill !== null && tints.has(c.fill),
      );
      const mine = cells.filter((c) => Math.hypot(c.col - x, c.row - y) < radius);
      expect(mine.length).toBeGreaterThan(10);
      const near = mine.filter((c) => Math.hypot(c.col - x, c.row - y) < radius * 0.4);
      const far = mine.filter((c) => Math.hypot(c.col - x, c.row - y) > radius * 0.8);
      const mean = (list: { alpha: number }[]) =>
        list.reduce((sum, c) => sum + c.alpha, 0) / Math.max(1, list.length);
      expect(mean(near)).toBeGreaterThan(mean(far));
      for (const cell of mine) expect(cell.alpha).toBeLessThanOrEqual(0.34 + 1e-9);
    }
  });

  it('shades the gas through violet, magenta, teal, red and orange', () => {
    const fills = new Set(
      frameCells(scene('space'), palette, 0)
        .filter((c) => c.glyph === '' && c.fill)
        .map((c) => c.fill),
    );
    for (const tint of ['#g1', '#g2', '#g3', '#g4', '#g5']) expect(fills.has(tint)).toBe(true);
    // The only other tints are the galaxy core's warm glow and the planets' atmospheres.
    for (const fill of fills)
      expect(['#g1', '#g2', '#g3', '#g4', '#g5', '#c5', '#c6', '#c7']).toContain(fill);
  });

  it('sets the galaxy in gas: thin between the arms, warm at the core, and behind its stars', () => {
    const field = createScene({ cols: 80, rows: 50, theme: 'space' });
    const galaxy = field.specs.find((s) => s.kind === 'galaxy');
    if (galaxy?.kind !== 'galaxy') throw new Error('no galaxy');
    const x = field.cols * galaxy.fx;
    const y = field.rows * galaxy.fy;
    const near = frameCells(field, palette, 0).filter((c) => Math.hypot(c.col - x, c.row - y) < 10);
    const gas = near.filter((c) => c.glyph === '' && c.fill);
    expect(gas.length).toBeGreaterThan(10);
    for (const cell of gas) expect(cell.alpha).toBeLessThanOrEqual(0.34 + 1e-9);
    expect(gas.some((c) => c.fill === '#c5' || c.fill === '#c6')).toBe(true);
    // Thin arm stars keep the gas behind them, fainter than the solid cells of the core.
    const backed = near.filter((c) => c.glyph && c.fill && c.color !== palette.ink);
    expect(backed.length).toBeGreaterThan(0);
    for (const cell of backed) expect(cell.alpha * cell.fillAlpha).toBeLessThanOrEqual(0.34 + 1e-9);
  });

  it('turns the galaxy gas with the arms', () => {
    const field = createScene({ cols: 80, rows: 50, theme: 'space' });
    const gasAt = (step: number) =>
      frameCells(field, palette, step)
        .filter((c) => c.glyph === '' && c.fill)
        .map((c) => `${c.col},${c.row},${c.fill},${c.alpha.toFixed(3)}`)
        .join('|');
    expect(gasAt(0)).not.toEqual(gasAt(400));
  });

  it('gives the galaxy a solid warm core about five to seven cells wide, shading to blue and violet arms', () => {
    const field = scene('space');
    const galaxy = field.specs.find((s) => s.kind === 'galaxy');
    if (galaxy?.kind !== 'galaxy') throw new Error('no galaxy');
    const x = field.cols * galaxy.fx;
    const y = field.rows * galaxy.fy;
    const cells = frameCells(field, palette, 0);
    const core = cells.filter((c) => c.fill === '#c5' && Math.hypot(c.col - x, c.row - y) < 3);
    const cols = new Set(core.map((c) => c.col));
    const width = Math.max(...cols) - Math.min(...cols) + 1;
    expect(width).toBeGreaterThanOrEqual(5);
    expect(width).toBeLessThanOrEqual(7);
    const arms = new Set(
      cells.filter((c) => Math.hypot(c.col - x, c.row - y) > 7 && c.glyph).map((c) => c.color),
    );
    expect(arms.has('#c7') || arms.has('#c8')).toBe(true);
  });

  it('keeps the galaxy and gas on the same fraction of the grid as the screen resizes', () => {
    const small = createScene({ cols: 30, rows: 24, theme: 'space' });
    const big = createScene({ cols: 80, rows: 50, theme: 'space' });
    const fractions = (field: typeof small) =>
      field.specs.flatMap((spec) =>
        spec.kind === 'galaxy' || spec.kind === 'gas' ? [[spec.fx, spec.fy]] : [],
      );
    expect(fractions(small)).toEqual(fractions(big));
  });
});

describe('editorial desk composition', () => {
  it('prints a dominant newspaper and a smaller darker memo with staggered post images', () => {
    const cells = frameCells(scene('editorial'), palette, 0);
    const paper = cells.filter((c) => c.fillAlpha === 0.1);
    const note = cells.filter((c) => c.fillAlpha === 0.18);
    expect(note.length).toBeGreaterThan(0);
    expect(paper.length).toBeGreaterThan(note.length * 2);
    expect(Math.max(...paper.map((c) => c.col))).toBeLessThan(Math.min(...note.map((c) => c.col)));
    const imageRows = new Map<number, number[]>();
    for (const cell of cells.filter((c) => ['·', '▓'].includes(c.glyph))) {
      const row = imageRows.get(cell.row) ?? [];
      row.push(cell.col);
      imageRows.set(cell.row, row);
    }
    expect(cells.some((c) => c.glyph === '●')).toBe(true);
    expect(cells.some((c) => c.glyph === '▒')).toBe(true);
    expect(cells.some((c) => c.glyph === '◇')).toBe(true);
    const groups = [...imageRows.values()];
    expect(Math.min(...(groups[0] ?? []))).toBeLessThan(
      Math.min(...(groups[Math.floor(groups.length / 2)] ?? [])),
    );
  });
  it('leaves blank newsprint open and prints the masthead and labels as solid blocks', () => {
    const cells = frameCells(scene('editorial'), palette, 0);
    expect(cells.filter((c) => !c.glyph && c.fillAlpha === 0.1)).toEqual([]);
    const solid = cells.filter((c) => c.fillAlpha === 0.92);
    expect(solid.every((c) => c.alpha === 1 && (c.glyph === '' || c.color === '#ink'))).toBe(true);
    expect(new Set(solid.map((c) => c.fill))).toEqual(new Set(['#c1', '#c5', '#c6', '#c7']));
  });
  it('leaves the newspaper unframed, with no rule or footer closing its bottom edge', () => {
    const cells = frameCells(scene('editorial'), palette, 0);
    const type = cells.filter((c) => c.fillAlpha === 0.1 && /^[a-z]$/.test(c.glyph));
    const right = Math.max(...type.map((c) => c.col));
    const paper = cells.filter((c) => c.col <= right);
    expect(paper.some((c) => c.glyph === '│')).toBe(false);
    const lastType = Math.max(...type.map((c) => c.row));
    expect(Math.max(...paper.filter((c) => c.glyph === '─').map((c) => c.row))).toBeLessThan(
      lastType,
    );
    // Below the last line of type there are only crumbs: no rule, footer line or date.
    const below = paper.filter((c) => c.row > lastType).map((c) => c.glyph);
    expect(below.every((glyph) => ['.', ',', ':', "'"].includes(glyph))).toBe(true);
  });
  it('frays the paper into crumbs outside its edges and sets body copy in letters', () => {
    const cells = frameCells(scene('editorial'), palette, 0);
    expect(cells.filter((c) => ['.', ',', ':', "'"].includes(c.glyph)).length).toBeGreaterThan(8);
    expect(cells.filter((c) => /^[a-z]$/.test(c.glyph)).length).toBeGreaterThan(40);
    expect(cells.some((c) => c.glyph === '┄' || c.glyph === '━')).toBe(false);
  });
  it('sets a still mug under moving steam in the open corner, except on stacked or very short layouts', () => {
    const steam = (cells: ReturnType<typeof frameCells>) =>
      cells.filter((c) => ['(', ')'].includes(c.glyph));
    const mug = (cells: ReturnType<typeof frameCells>) =>
      cells.filter((c) => c.fill === '#c6' && c.fillAlpha === 0.75);
    const field = scene('editorial', { cols: 43, rows: 33 });
    const first = frameCells(field, palette, 0);
    const later = frameCells(field, palette, STEP_HZ * 2);
    expect(mug(first).length).toBeGreaterThan(15);
    expect(mug(later)).toEqual(mug(first));
    expect(steam(later)).not.toEqual(steam(first));
    expect(Math.max(...steam(first).map((c) => c.row))).toBeLessThan(
      Math.min(...mug(first).map((c) => c.row)),
    );
    expect(mug(frameCells(scene('editorial', { cols: 14, rows: 29 }), palette, 0))).toEqual([]);
  });
  it('flies one paper plane up the right side, in view on the first frame, on wide layouts', () => {
    const plane = (field: ReturnType<typeof scene>, step: number) =>
      frameCells(field, palette, step).filter((c) => c.glyph === '/' || c.glyph === '\\');
    const field = scene('editorial', { cols: 43, rows: 33 });
    expect(plane(field, 0).length).toBeGreaterThan(5);
    const seen = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => plane(field, n * STEP_HZ * 6).length);
    expect(seen.some((count) => count === 0)).toBe(true);
    const low = Math.max(...plane(field, STEP_HZ * 30).map((c) => c.row));
    const high = Math.max(...plane(field, 0).map((c) => c.row));
    expect(low).toBeGreaterThan(high);
    expect(plane(scene('editorial', { cols: 14, rows: 29 }), 0)).toEqual([]);
  });
  it('never lines crumbs up into a border along any row or column', () => {
    for (const [cols, rows] of [
      [43, 29],
      [43, 33],
      [60, 26],
      [60, 39],
      [30, 24],
    ] as const) {
      const cells = frameCells(scene('editorial', { cols, rows }), palette, 0);
      const crumbs = cells.filter((c) => ['.', ',', ':', "'"].includes(c.glyph));
      const tally = (axis: 'row' | 'col', span: number) => {
        const counts = new Map<number, number>();
        for (const c of crumbs) counts.set(c[axis], (counts.get(c[axis]) ?? 0) + 1);
        return Math.max(...counts.values()) / span;
      };
      expect(tally('row', cols)).toBeLessThan(0.34);
      expect(tally('col', rows)).toBeLessThan(0.34);
    }
  });
  it('rests the plane whole on the first frame in real windows', () => {
    for (const [width, height] of [
      [1920, 1080],
      [1440, 900],
      [1280, 800],
      [1180, 800],
    ] as const) {
      const area = visibleCentre({ width, height }, 248, 48);
      const cols = Math.ceil((width - 248) / PITCH);
      const rows = Math.ceil(height / PITCH);
      const field = createScene({ cols, rows, theme: 'editorial' });
      field.focus = fixedOrbit(area, cols, rows);
      const plane = frameCells(field, palette, 0).filter(
        (c) => c.glyph === '/' || c.glyph === '\\',
      );
      expect(plane).toHaveLength(12);
    }
  });
  it('flies the plane over the memo and the paper with no cell hidden', () => {
    const field = scene('editorial', { cols: 43, rows: 33 });
    const plane = (step: number) =>
      frameCells(field, palette, step).filter((c) => c.glyph === '/' || c.glyph === '\\');
    // Step 493 is halfway up the flight, where the plane sits on the memo.
    const midway = plane(493);
    expect(midway).toHaveLength(12);
    const memo = frameCells(field, palette, 0).filter((c) => c.fillAlpha === 0.18);
    const over = (c: { col: number; row: number }) =>
      memo.some((m) => m.col === c.col && m.row === c.row);
    expect(midway.filter(over).length).toBeGreaterThan(0);
  });
  it('keeps the mug on laptop-height windows', () => {
    const area = visibleCentre({ width: 1180, height: 700 }, 248, 48);
    const field = createScene({ cols: 34, rows: 25, theme: 'editorial' });
    field.focus = fixedOrbit(area, 34, 25);
    const mug = frameCells(field, palette, 0).filter(
      (c) => c.fill === '#c6' && c.fillAlpha === 0.75,
    );
    expect(mug.length).toBeGreaterThan(15);
  });
  it('prints only whole words on the masthead, labels and memo at every width', () => {
    const allowed = new Set([
      'THE DAILY POST',
      'DAILY POST',
      'DAILY',
      'FIELD NOTES',
      'NOTES',
      'NOTE',
      'PEOPLE',
      'BIOS',
      'NEW IDEAS',
      'IDEAS',
      'IDEA',
      'memo',
    ]);
    for (const cols of [13, 14, 20, 25, 28, 34, 43, 60]) {
      for (const rows of [24, 32, 45]) {
        const solid = frameCells(createScene({ cols, rows, theme: 'editorial' }), palette, 0)
          .filter((c) => c.fillAlpha === 0.92)
          .sort((a, b) => a.row - b.row || a.col - b.col);
        // Runs of letters in a row, split on blank cells, then rejoined into known phrases.
        const byRow = new Map<number, typeof solid>();
        for (const cell of solid) byRow.set(cell.row, [...(byRow.get(cell.row) ?? []), cell]);
        for (const row of byRow.values()) {
          const chunks: string[] = [];
          let last = -2;
          for (const cell of row) {
            if (cell.col !== last + 1) chunks.push('');
            chunks[chunks.length - 1] += cell.glyph || ' ';
            last = cell.col;
          }
          for (const chunk of chunks) {
            const phrase = chunk.trim();
            if (phrase) expect(allowed).toContain(phrase);
          }
        }
      }
    }
  });
  it('draws a blue human portrait with paired eyes, hair, and wider jacket shoulders', () => {
    const field = scene('editorial');
    const portrait = frameCells(field, palette, 0).filter((c) => c.fill === '#c7');
    const eyes = portrait.filter((c) => c.glyph === '•');
    const hair = portrait.filter((c) => c.glyph === '▓');
    const jacket = portrait.filter((c) => c.glyph === '▒');
    expect(eyes).toHaveLength(2);
    expect(eyes[0]?.row).toBe(eyes[1]?.row);
    expect(Math.min(...hair.map((c) => c.row))).toBeLessThan(eyes[0]?.row ?? 0);
    expect(Math.max(...jacket.map((c) => c.row))).toBeGreaterThan(eyes[0]?.row ?? 0);
    expect(Math.min(...jacket.map((c) => c.col))).toBeLessThan(Math.min(...hair.map((c) => c.col)));
    expect(Math.max(...jacket.map((c) => c.col))).toBeGreaterThan(
      Math.max(...hair.map((c) => c.col)),
    );
    const blink = frameCells(field, palette, Math.round(STEP_HZ * 14.6));
    expect(blink.filter((c) => c.fill === '#c7' && c.glyph === '−')).toHaveLength(2);
  });
  it('keeps printed rules still while one image changes at a time', () => {
    const field = scene('editorial');
    const start = frameCells(field, palette, 0);
    const later = frameCells(field, palette, STEP_HZ * 9);
    // The plane may cross a rule in either frame, so only cells it leaves alone are compared.
    const isPlane = (c: (typeof start)[number]) => c.glyph === '/' || c.glyph === '\\';
    const covered = new Set(
      [...start, ...later].filter(isPlane).map((c) => c.row * field.cols + c.col),
    );
    const paperEdge = (cells: typeof start) =>
      cells.filter(
        (c) =>
          c.fillAlpha < 0.2 &&
          ['─', '│', '═'].includes(c.glyph) &&
          !covered.has(c.row * field.cols + c.col),
      );
    expect(paperEdge(later)).toEqual(paperEdge(start));
    expect(later.filter((c) => c.glyph === '▓')).not.toEqual(start.filter((c) => c.glyph === '▓'));
    for (const tint of ['#c6', '#c7']) {
      const still = (cells: typeof start) =>
        cells.filter((c) => c.fill === tint && !covered.has(c.row * field.cols + c.col));
      expect(still(later)).toEqual(still(start));
    }
  });
  it('writes lasting scribbles and moves a recognizable six-cell pen', () => {
    const field = scene('editorial');
    const early = frameCells(field, palette, 0);
    const later = frameCells(field, palette, 8);
    const writing = (cells: typeof early) =>
      cells.filter((c) => ['~', '∿', '⌁', '—'].includes(c.glyph));
    expect(writing(later).length).toBeGreaterThan(writing(early).length);
    for (const cell of writing(early)) {
      const current = later.find((c) => c.col === cell.col && c.row === cell.row);
      if (current && ['◆', '╱', '╮'].includes(current.glyph)) continue;
      expect(current).toEqual(cell);
    }
    expect(early.filter((c) => ['◆', '╱', '╮'].includes(c.glyph))).toHaveLength(6);
    expect(later.find((c) => c.glyph === '◆')).not.toEqual(early.find((c) => c.glyph === '◆'));
  });
  it('returns every image to its resting pose before the next story animates', () => {
    const field = scene('editorial');
    const images = (step: number) =>
      frameCells(field, palette, step).filter((c) => ['#c5', '#c6', '#c7'].includes(c.fill ?? ''));
    for (const seconds of [10, 20, 30]) {
      expect(images(seconds * STEP_HZ - 1)).toEqual(images(seconds * STEP_HZ));
    }
  });
  it('pauses at line endings, leaves a blank ruled row, and rests beside the finished memo', () => {
    const field = scene('editorial');
    const pen = (step: number) => frameCells(field, palette, step).find((c) => c.glyph === '◆');
    // This memo has five characters per line: write for 20 ticks, then pause for eight.
    expect(pen(8)).toEqual(pen(12));
    expect(pen(16)?.row).toBe((pen(12)?.row ?? 0) + 2);
    const finished = frameCells(field, palette, 130);
    const later = frameCells(field, palette, 160);
    const writing = (cells: typeof finished) =>
      cells.filter((c) => ['~', '∿', '⌁', '—'].includes(c.glyph));
    expect(writing(later)).toEqual(writing(finished));
    expect(pen(130)).toEqual(pen(160));
    expect(pen(130)?.col).toBeGreaterThan(Math.max(...writing(finished).map((c) => c.col)));
    const rows = [...new Set(writing(finished).map((c) => c.row))].sort((a, b) => a - b);
    for (let i = 1; i < rows.length; i++) expect((rows[i] ?? 0) - (rows[i - 1] ?? 0)).toBe(2);
  });
  it('clears the real connection bar when viewport height ends in a fractional grid row', () => {
    const viewport = { width: 360, height: 600 };
    const barHeight = 96;
    const area = visibleCentre(viewport, 0, barHeight);
    const field = scene('editorial', area);
    field.focus = fixedOrbit(area, area.cols, area.rows);
    for (const step of [0, 80, 200, 330, 500]) {
      const cells = frameCells(field, palette, step);
      expect(Math.min(...cells.map((c) => c.row)) * PITCH).toBeGreaterThanOrEqual(barHeight);
      expect(cells.filter((c) => ['◆', '╱', '╮'].includes(c.glyph))).toHaveLength(6);
    }
  });
  it('keeps the mobile masthead below the top bar and all cells inside every viewport', () => {
    for (const shape of shapes) {
      const field = scene('editorial', shape);
      field.focus = { ...shape.focus, y: (shape.rows + 4) / 2 - 0.5 };
      for (const step of [0, 80, 200, 330, 500]) {
        const cells = frameCells(field, palette, step);
        // The plane flies over the pen when their paths cross.
        if (!cells.some((c) => c.glyph === '/' || c.glyph === '\\')) {
          expect(cells.filter((c) => ['◆', '╱', '╮'].includes(c.glyph))).toHaveLength(6);
        }
        expect(Math.min(...cells.map((c) => c.row))).toBeGreaterThanOrEqual(4);
        for (const cell of cells) {
          expect(cell.col).toBeGreaterThanOrEqual(0);
          expect(cell.col).toBeLessThan(shape.cols);
          expect(cell.row).toBeLessThan(shape.rows);
        }
      }
    }
  });
});

describe('koi shape and timing', () => {
  const laptop = shapes[0];
  if (!laptop) throw new Error('no shape');
  const field = { ...scene('zen', laptop), focus: laptop.focus };
  const [first, second] = field.specs.flatMap((spec) => (spec.kind === 'koi' ? [spec] : []));
  if (!first || !second) throw new Error('missing koi');

  it('places the second koi exactly half a lap behind the first', () => {
    expect(second.phase - first.phase).toBe(0.5);
    // Half a lap on, the first koi's body is where the second one is now.
    const body = (spec: typeof first, step: number) =>
      [...koiField(spec, field, step).cells.entries()]
        .filter(([, cell]) => cell.density > 0.55 && cell.u <= 0.5)
        .map(([key]) => key)
        .sort((a, b) => a - b);
    for (const step of [0, 137, 500]) {
      expect(body(first, step + LAP / 2)).toEqual(body(second, step));
    }
  });

  it('bends along the orbit: a rigid straight fish at an angle would fail this', () => {
    // The body's centre line, by position along the fish. A straight fish has its middle on the
    // line between its head and tail; a bent one sits well off it.
    const sag = (step: number) => {
      const bins = new Map<number, number[][]>();
      for (const [key, cell] of koiField(first, field, step).cells) {
        if (cell.density <= 0.55 || cell.u > 0.75) continue;
        const bin = Math.round(cell.u * 8);
        bins.set(bin, [...(bins.get(bin) ?? []), [Math.floor(key / field.cols), key % field.cols]]);
      }
      const centre = [...bins.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, cells]) => [
          cells.reduce((sum, [r = 0]) => sum + r, 0) / cells.length,
          cells.reduce((sum, [, c = 0]) => sum + c, 0) / cells.length,
        ]);
      const [r0 = 0, c0 = 0] = centre[0] ?? [];
      const [r1 = 0, c1 = 0] = centre[centre.length - 1] ?? [];
      const chord = Math.hypot(r1 - r0, c1 - c0) || 1;
      return Math.max(
        ...centre.map(
          ([r = 0, c = 0]) => Math.abs((r1 - r0) * (c0 - c) - (c1 - c0) * (r0 - r)) / chord,
        ),
      );
    };
    const sags: number[] = [];
    for (let step = 0; step < LAP; step += 25) sags.push(sag(step));
    sags.sort((a, b) => a - b);
    // Even the straightest moment is curved, and the typical moment is clearly a crescent.
    expect(sags[0]).toBeGreaterThan(0.6);
    expect(sags[Math.floor(sags.length / 2)]).toBeGreaterThan(1.3);
  });

  it('puts lime only on the lime comet head, never along its tail or on another comet', () => {
    const space = scene('space');
    const comets = space.specs.flatMap((spec) => (spec.kind === 'comet' ? [spec] : []));
    const lime = comets.find((comet) => comet.lime);
    if (!lime) throw new Error('no lime comet');
    for (let step = 0; step < 900; step += 17) {
      const head = cometHead(lime, space, step);
      const cells = frameCells(space, palette, step).filter((c) => c.fill === '#lime');
      // A handful of cells at the head, not the whole comet.
      expect(cells.length).toBeLessThanOrEqual(8);
      for (const cell of cells) {
        expect(Math.hypot(cell.col - head.x, cell.row - head.y)).toBeLessThanOrEqual(3);
      }
    }
  });
});

describe('the koi orbit', () => {
  it('keeps the orbit centred on the visible area in every viewport', () => {
    const cases = [
      { width: 1440, height: 900, side: 260, top: 49 },
      { width: 1920, height: 1080, side: 260, top: 49 },
      { width: 375, height: 812, side: 0, top: 98 },
      { width: 1440, height: 900, side: 60, top: 49 },
    ];
    for (const { width, height, side, top } of cases) {
      const area = visibleCentre({ width, height }, side, top);
      const wanted = { x: side + (width - side) / 2, y: top + (height - top) / 2 };
      // The layer starts at the viewport top, so its centre row is measured from y = 0.
      expect(area.layerLeft + (area.x + 0.5) * PITCH).toBeCloseTo(wanted.x, 6);
      expect((area.y + 0.5) * PITCH).toBeCloseTo(wanted.y, 6);
      const c = { x: area.x, y: area.y };
      const all = [
        fixedOrbit(c, area.cols, area.rows),
        orbitFor({ cols: area.cols, rows: area.rows, focus: fixedOrbit(c, area.cols, area.rows) }),
        orbitFor({ cols: area.cols, rows: area.rows, focus: { ...c, rx: 99, ry: 99 } }),
      ];
      for (const o of all) expect([o.x, o.y]).toEqual([c.x, c.y]);
    }
  });

  it('sizes the orbit from the visible area alone', () => {
    const centre = { x: 21, y: 16 };
    expect(fixedOrbit(centre, 43, 32)).toEqual(fixedOrbit(centre, 43, 32));
    expect(fixedOrbit(centre, 43, 32).rx).not.toBe(fixedOrbit(centre, 69, 32).rx);
    expect(fixedOrbit(centre, 43, 32).ry).not.toBe(fixedOrbit(centre, 43, 39).ry);
  });

  it('only reads the page while the field is, or is becoming, prominent', () => {
    expect(shouldMeasure(0, 0)).toBe(false);
    expect(shouldMeasure(1, 0)).toBe(true);
    expect(shouldMeasure(0, 0.4)).toBe(true);
    expect(shouldMeasure(1, 1)).toBe(true);
  });

  it('skips boxes that are well off screen', () => {
    expect(nearView(100, 160, 900)).toBe(true);
    expect(nearView(-40, 20, 900)).toBe(true);
    expect(nearView(-900, -400, 900)).toBe(false);
    expect(nearView(5000, 5200, 900)).toBe(false);
  });
});

describe('lily pads', () => {
  const noKoi = (theme: FieldTheme, grid = size) => ({ ...scene(theme, grid), specs: [] });
  const key = (cell: { col: number; row: number }) => `${cell.col},${cell.row}`;
  const padColours = new Set(palette.pads);
  const allowed = new Set([...palette.pads, ...palette.colours, palette.ink]);

  /** Body marks (not specks), 4-connected, with empties reachable from outside. */
  function analyse(sprite: readonly string[]) {
    const h = sprite.length;
    const w = sprite[0]?.length ?? 0;
    const body = (r: number, c: number) => {
      const mark = sprite[r]?.[c] ?? ' ';
      return mark !== ' ' && mark !== ',';
    };
    const seen = new Set<string>();
    const start = sprite
      .flatMap((line, r) => [...line].map((_, c) => [r, c] as const))
      .find(([r, c]) => body(r, c));
    const stack = start ? [start] : [];
    while (stack.length) {
      const [r, c] = stack.pop() ?? [0, 0];
      if (seen.has(`${r},${c}`) || !body(r, c)) continue;
      seen.add(`${r},${c}`);
      stack.push([r + 1, c], [r - 1, c], [r, c + 1], [r, c - 1]);
    }
    const total = sprite.flatMap((line, r) => [...line].filter((_, c) => body(r, c))).length;
    // Flood the empty space from outside a one-cell margin.
    const outside = new Set<string>();
    const queue: (readonly [number, number])[] = [[-1, -1]];
    while (queue.length) {
      const [r, c] = queue.pop() ?? [0, 0];
      if (r < -1 || c < -1 || r > h || c > w || outside.has(`${r},${c}`) || body(r, c)) continue;
      outside.add(`${r},${c}`);
      queue.push([r + 1, c], [r - 1, c], [r, c + 1], [r, c - 1]);
    }
    let enclosed = 0;
    for (let r = 0; r < h; r++)
      for (let c = 0; c < w; c++) if (!body(r, c) && !outside.has(`${r},${c}`)) enclosed++;
    return {
      w,
      h,
      connected: seen.size === total,
      enclosed,
      centreOpen:
        !body(Math.floor(h / 2), Math.floor(w / 2)) &&
        outside.has(`${Math.floor(h / 2)},${Math.floor(w / 2)}`),
    };
  }

  it('every pad is one connected piece, 5 to 7 cells across, with its V notch open from the centre', () => {
    for (const [name, sprite] of Object.entries(PADS)) {
      const info = analyse(sprite);
      expect(info.w % 2, name).toBe(1);
      expect(info.h % 2, name).toBe(1);
      expect(info.w, name).toBeGreaterThanOrEqual(5);
      expect(info.w, name).toBeLessThanOrEqual(7);
      expect(
        sprite.every((line) => line.length === info.w),
        name,
      ).toBe(true);
      expect(info.connected, name).toBe(true);
      expect(info.centreOpen, name).toBe(true);
      // The notch is the only empty space inside: no holes.
      expect(info.enclosed, name).toBe(0);
    }
  });

  it('flower pads are connected with no holes and carry coral and cream cells', () => {
    for (const [name, sprite] of Object.entries(FLOWER_PADS)) {
      const info = analyse(sprite);
      expect(info.connected, name).toBe(true);
      expect(info.enclosed, name).toBe(0);
      const marks = sprite.join('');
      expect(marks.includes('F') && marks.includes('f'), name).toBe(true);
    }
  });

  it('pads appear in Zen only', () => {
    const count = (theme: FieldTheme) =>
      frameCells(noKoi(theme), palette, 0).filter(
        (c) => padColours.has(c.color) || (c.fill && padColours.has(c.fill)),
      ).length;
    expect(count('zen')).toBeGreaterThan(60);
    expect(count('editorial')).toBe(0);
    expect(count('space')).toBe(0);
  });

  it('pads are completely still: the same cells on every step', () => {
    const base = JSON.stringify(frameCells(noKoi('zen'), palette, 0));
    for (const step of [1, 13, 211, LAP / 2, LAP * 3 + 5]) {
      expect(JSON.stringify(frameCells(noKoi('zen'), palette, step))).toBe(base);
    }
  });

  it('pad positions do not depend on the page: a ghost mask only dims them', () => {
    const plain = frameCells(noKoi('zen'), palette, 0);
    const full = new Uint8Array(size.cols * size.rows).fill(1);
    const random = new Uint8Array(size.cols * size.rows).map((_, i) => (hash(i, 3) < 0.4 ? 1 : 0));
    for (const ghost of [full, random]) {
      const masked = frameCells(noKoi('zen'), palette, 0, { ghost });
      expect(masked.map(key).sort()).toEqual(plain.map(key).sort());
      for (const cell of masked) {
        const own = plain.find((c) => key(c) === key(cell));
        expect(cell.alpha).toBeLessThanOrEqual((own?.alpha ?? 1) + 1e-9);
        if (ghost[cell.row * size.cols + cell.col] === 1)
          expect(cell.alpha).toBeLessThanOrEqual(DIM_ALPHA + 1e-9);
      }
    }
    expect(padCells(size.cols, size.rows)).toEqual(padCells(size.cols, size.rows));
  });

  it('pads cover koi wherever their cells overlap', () => {
    const pads = frameCells(noKoi('zen'), palette, 0);
    const padMap = new Map(pads.map((cell) => [key(cell), cell]));
    let overlaps = 0;
    for (let step = 0; step < LAP; step += 53) {
      const both = new Map(
        frameCells(scene('zen'), palette, step).map((cell) => [key(cell), cell]),
      );
      const fish = frameCells({ ...scene('zen'), theme: 'editorial' }, palette, step);
      for (const cell of fish) {
        const pad = padMap.get(key(cell));
        if (!pad) continue;
        overlaps++;
        expect(both.get(key(cell))).toEqual(pad);
      }
    }
    expect(overlaps).toBeGreaterThan(0);
  });

  it('uses the requested corner counts and sizes', () => {
    const placements = padPlacements(68, 38).filter((p) => !p.overflow);
    expect(placements.filter((p) => p.fx < 0.5 && p.fy < 0.5).map((p) => p.sprite)).toEqual([
      'FLOWER9',
      'PAD5_R',
      'PAD5_D',
    ]);
    expect(placements.filter((p) => p.fx > 0.5 && p.fy < 0.5).map((p) => p.sprite)).toEqual([
      'FLOWER5',
      'PAD7_U',
    ]);
    expect(placements.filter((p) => p.fx < 0.5 && p.fy > 0.5).map((p) => p.sprite)).toEqual([
      'PAD7_DIAG',
    ]);
    expect(placements.filter((p) => p.fx > 0.5 && p.fy > 0.5).map((p) => p.sprite)).toEqual([
      'FLOWER9',
    ]);
  });

  it('clips the centre top and bottom pads at the pond boundary', () => {
    const edges = padPlacements(68, 38).filter((p) => p.overflow);
    expect(edges.map((p) => [p.sprite, p.fx, p.fy])).toEqual([
      ['PAD5_R', 0.44, 0.03],
      ['PAD5_D', 0.57, 0.1],
      ['FLOWER9', 0.44, 1],
      ['PAD5_U', 0.57, 1],
    ]);
    const cells = padCells(68, 38);
    for (const edge of edges) {
      const sprite = PADS[edge.sprite] ?? FLOWER_PADS[edge.sprite] ?? [];
      const x = Math.round(edge.fx * 68 - (sprite[0]?.length ?? 0) / 2);
      const edgeCells = cells.filter(
        (c) =>
          c.col >= x &&
          c.col < x + (sprite[0]?.length ?? 0) &&
          (edge.fy < 0.5 ? c.row < 7 : c.row > 33),
      );
      const boundaryRow = edge.fy === 0.1 ? 1 : edge.fy < 0.5 ? 0 : 37;
      expect(edgeCells.some((c) => c.row === boundaryRow)).toBe(true);
      const fullCount = sprite.join('').replaceAll(' ', '').length;
      if (edge.fy === 0.1) expect(edgeCells.length).toBe(fullCount);
      else expect(edgeCells.length).toBeLessThan(fullCount);
    }
  });

  it('mutes flower petals while keeping green pad cores opaque', () => {
    const cells = frameCells(noKoi('zen'), palette, 0);
    for (const [fill, alpha] of [
      [palette.colours[0], 0.65],
      [palette.colours[1], 0.7],
      [palette.pads[0], 1],
    ] as const) {
      const matching = cells.filter((cell) => cell.fill === fill);
      expect(matching.length).toBeGreaterThan(0);
      for (const cell of matching) expect(cell.alpha).toBe(alpha);
    }
    const placements = padPlacements(68, 38);
    expect(placements).toContainEqual({ sprite: 'PAD5_R', fx: 0.24, fy: 0.12 });
    expect(placements).toContainEqual({ sprite: 'PAD5_D', fx: 0.08, fy: 0.34 });
  });

  it('pad cells use only the pad tokens and the existing koi tokens', () => {
    for (const cell of frameCells(noKoi('zen'), palette, 0)) {
      expect(allowed.has(cell.color), cell.color).toBe(true);
      if (cell.fill) expect(allowed.has(cell.fill), cell.fill).toBe(true);
    }
  });

  it('keeps the middle open, stays inside the grid and thins out on phones', () => {
    for (const grid of [
      { cols: 51, rows: 32 },
      { cols: 68, rows: 38 },
      { cols: 14, rows: 29 },
      { cols: 45, rows: 21 },
    ]) {
      const cells = padCells(grid.cols, grid.rows);
      for (const cell of cells) {
        expect(cell.col).toBeGreaterThanOrEqual(0);
        expect(cell.col).toBeLessThan(grid.cols);
        expect(cell.row).toBeLessThan(grid.rows);
        expect(cell.row).toBeGreaterThanOrEqual(0);
      }
      if (grid.cols >= 24 && grid.rows >= 24) {
        const middle = cells.filter(
          (c) =>
            c.col > grid.cols * 0.3 &&
            c.col < grid.cols * 0.7 &&
            c.row > grid.rows * 0.3 &&
            c.row < grid.rows * 0.7,
        );
        expect(middle).toEqual([]);
      }
    }
    expect(padPlacements(51, 32).length).toBeGreaterThanOrEqual(5);
    expect(padPlacements(14, 29).length).toBe(2);
    expect(padCells(14, 29).length).toBeLessThan(padCells(51, 32).length / 3);
  });
});

describe('Space additions', () => {
  it('moves both comets diagonally with their tails aligned to travel', () => {
    for (const grid of [
      { cols: 43, rows: 32 },
      { cols: 14, rows: 29 },
    ]) {
      const field = scene('space', grid);
      for (const spec of field.specs) {
        if (spec.kind !== 'comet') continue;
        const a = cometHead(spec, field, 0);
        const b = cometHead(spec, field, 40);
        expect(Math.abs(b.x - a.x)).toBeGreaterThan(0);
        expect(Math.abs(b.y - a.y)).toBeGreaterThan(0);
        expect(Math.hypot(a.ux, a.uy)).toBeCloseTo(1);
        expect(b.y).toBeGreaterThan(a.y);
        expect(Math.abs(a.ux)).toBeGreaterThan(a.uy);
        expect(Math.abs(b.x - a.x)).toBeGreaterThanOrEqual(b.y - a.y);
        expect(spec.len).toBeLessThanOrEqual(9);
        expect(spec.width).toBeLessThanOrEqual(1.6);
        expect(Math.sign(b.y - a.y)).toBe(Math.sign(a.uy));
      }
    }
  });
  it('frames the scene with larger planets clipped by opposite corners', () => {
    for (const grid of [
      { cols: 43, rows: 32 },
      { cols: 14, rows: 29 },
    ]) {
      const field = scene('space', grid);
      const planets = field.specs.filter((s) => s.kind === 'planet');
      expect(planets.map((p) => [p.fx, p.fy, p.radius])).toEqual([
        [0.08, 0.08, 9],
        [0.92, 0.92, 7],
      ]);
      for (const planet of planets) {
        const cells = frameCells({ ...field, specs: [planet] }, palette, 0).filter((c) => c.fill);
        expect(cells.some((c) => c.col === (planet.fx < 0.5 ? 0 : grid.cols - 1))).toBe(true);
        expect(cells.some((c) => c.row === (planet.fy < 0.5 ? 0 : grid.rows - 1))).toBe(true);
        for (const cell of cells) {
          expect(cell.col).toBeGreaterThanOrEqual(0);
          expect(cell.col).toBeLessThan(grid.cols);
          expect(cell.row).toBeGreaterThanOrEqual(0);
          expect(cell.row).toBeLessThan(grid.rows);
        }
      }
    }
  });
  it('adds two rotating shaded planets only to Space', () => {
    for (const theme of ['zen', 'space', 'editorial'] as const) {
      const field = scene(theme);
      const planets = field.specs.filter((s) => s.kind === 'planet');
      expect(planets.length).toBe(theme === 'space' ? 2 : 0);
      for (const planet of planets) {
        const isolated = { ...field, specs: [planet] };
        const cells = frameCells(isolated, palette, 0).filter((c) => c.fill);
        expect(cells.length).toBeGreaterThan(4);
        expect(
          cells.every(
            (c) => c.fill === palette.colours[planet.hue] || c.fill === palette.colours[5],
          ),
        ).toBe(true);
        expect(new Set(cells.map((c) => c.fillAlpha)).size).toBeGreaterThan(1);
        expect(cells.some((c) => c.fill === palette.accent)).toBe(false);
        const body = cells.filter((c) => c.glyph && c.glyph !== '+');
        expect(body.every((c) => c.alpha === 0.75)).toBe(true);
        // Its atmosphere is a soft tint of the planet's own colour.
        const glow = cells.filter((c) => !c.glyph);
        expect(glow.length).toBeGreaterThan(0);
        for (const cell of glow) expect(cell.alpha).toBeLessThanOrEqual(0.3);
        expect(cells.some((c) => c.fill === palette.colours[3])).toBe(false);
        const later = frameCells(isolated, palette, STEP_HZ * 2);
        const initial = frameCells(isolated, palette, 0);
        expect(later.map((c) => [c.col, c.row])).toEqual(initial.map((c) => [c.col, c.row]));
        expect(later.filter((c) => c.fill).map((c) => c.glyph)).not.toEqual(
          initial.filter((c) => c.fill).map((c) => c.glyph),
        );
        expect(later.filter((c) => c.fill).map((c) => c.fillAlpha)).not.toEqual(
          initial.filter((c) => c.fill).map((c) => c.fillAlpha),
        );
        expect(frameCells(isolated, palette, STEP_HZ * 24)).toEqual(initial);
      }
    }
  });
});

it('keeps the initial lime comet visible on an ultrawide grid', () => {
  const field = createScene({ cols: 120, rows: 24, theme: 'space' });
  const cells = frameCells(field, palette, 0);
  expect(cells.some((c) => c.fill === palette.accent)).toBe(true);
});

it('wraps diagonal comets beyond phone edges', () => {
  const field = createScene({ cols: 14, rows: 29, theme: 'space' });
  for (const spec of field.specs) {
    if (spec.kind !== 'comet') continue;
    let previous = cometHead(spec, field, 0);
    let wraps = 0;
    for (let step = 1; step < 4000; step++) {
      const head = cometHead(spec, field, step);
      if (Math.abs(head.y - previous.y) > 2) {
        wraps++;
        expect(previous.y <= -spec.len - 2 || previous.y >= field.rows + spec.len + 2).toBe(true);
        expect(head.y <= -spec.len - 2 || head.y >= field.rows + spec.len + 2).toBe(true);
      }
      previous = head;
    }
    expect(wraps).toBeGreaterThan(0);
  }
});

it('lights each corner planet on the side facing the middle of the screen', () => {
  const field = scene('space', { cols: 60, rows: 40 });
  for (const planet of field.specs.filter((s) => s.kind === 'planet')) {
    if (planet.kind !== 'planet') continue;
    const x = Math.round(field.cols * planet.fx);
    const y = Math.round(field.rows * planet.fy);
    const inward = planet.fx < 0.5 ? 1 : -1;
    const body = frameCells({ ...field, specs: [planet] }, palette, 0).filter(
      (c) => c.glyph && c.fill && Math.hypot(c.col - x, c.row - y) < planet.radius,
    );
    const mean = (cells: typeof body) =>
      cells.reduce((sum, c) => sum + c.fillAlpha, 0) / Math.max(1, cells.length);
    const toward = body.filter((c) => (c.col - x) * inward > 0);
    const away = body.filter((c) => (c.col - x) * inward < 0);
    expect(toward.length).toBeGreaterThan(0);
    if (away.length) expect(mean(toward)).toBeGreaterThan(mean(away));
  }
});

it('draws comets in front of planets, with the tail as glyphs on the surface', () => {
  const field = scene('space', { cols: 60, rows: 40 });
  const comet = field.specs.find((s) => s.kind === 'comet' && s.lime);
  const planet = field.specs.find((s) => s.kind === 'planet');
  if (comet?.kind !== 'comet' || planet?.kind !== 'planet') throw Error('missing spec');
  const step = 0;
  const head = cometHead(comet, field, step);
  const at = (cells: ReturnType<typeof frameCells>, col: number, row: number) =>
    cells.find((c) => c.col === col && c.row === row);
  // The planet sits on the comet's head, and the comet is listed both before and after it.
  const moved = { ...planet, fx: head.x / field.cols, fy: head.y / field.rows };
  for (const specs of [
    [comet, moved],
    [moved, comet],
  ]) {
    const cells = frameCells({ ...field, specs }, palette, step);
    expect(at(cells, head.x, head.y)?.fill).toBe(palette.accent);
    // Tail cells inside the disc show comet glyphs over the planet's colour.
    const bare = frameCells({ ...field, specs: [comet] }, palette, step);
    const tail = bare.filter(
      (c) =>
        !c.fill &&
        c.glyph !== '+' &&
        Math.hypot(c.col - head.x, c.row - head.y) < planet.radius - 1,
    );
    expect(tail.length).toBeGreaterThan(0);
    for (const cell of tail) {
      const drawn = at(cells, cell.col, cell.row);
      expect(drawn?.glyph).toBe(cell.glyph);
      expect(drawn?.color).toBe(cell.color);
      expect(drawn?.fill).toBe(palette.colours[planet.hue]);
    }
  }
});

it('draws the galaxy and its gas in front of the gas clouds', () => {
  const field = scene('space', { cols: 60, rows: 40 });
  const galaxy = field.specs.find((s) => s.kind === 'galaxy');
  const cloud = field.specs.find((s) => s.kind === 'gas');
  if (galaxy?.kind !== 'galaxy' || cloud?.kind !== 'gas') throw Error('missing spec');
  const onGalaxy = { ...cloud, fx: galaxy.fx, fy: galaxy.fy };
  const alone = frameCells({ ...field, specs: [galaxy] }, palette, 0).filter(
    (c) => c.glyph !== '+',
  );
  expect(alone.length).toBeGreaterThan(0);
  for (const specs of [
    [galaxy, onGalaxy],
    [onGalaxy, galaxy],
  ]) {
    const cells = frameCells({ ...field, specs }, palette, 0);
    for (const cell of alone) {
      expect(cells.find((c) => c.col === cell.col && c.row === cell.row)).toEqual(cell);
    }
  }
});

it('lets background stars shine through gas, but not through solid objects', () => {
  const field = scene('space', { cols: 80, rows: 50 });
  const stars = frameCells({ ...field, specs: [] }, palette, 0);
  const planets = field.specs.filter((s) => s.kind === 'planet');
  const all = frameCells(field, palette, 0);
  const survivors = all.filter((c) => c.glyph === '+');
  const withoutGas = frameCells(
    { ...field, specs: field.specs.filter((s) => s.kind !== 'gas') },
    palette,
    0,
  ).filter((c) => c.glyph === '+');
  expect(stars.length).toBeGreaterThan(0);
  // A star in the open or over gas keeps its place, and its glyph sits on the gas tint.
  expect(survivors.length).toBeGreaterThanOrEqual(withoutGas.length);
  const onGas = survivors.filter((c) => c.fill);
  expect(onGas.length).toBeGreaterThan(0);
  for (const cell of onGas) expect(cell.alpha * cell.fillAlpha).toBeLessThanOrEqual(0.34 + 1e-9);
  // A planet's solid body still hides the stars behind it.
  for (const planet of planets) {
    if (planet.kind !== 'planet') continue;
    const x = Math.round(field.cols * planet.fx);
    const y = Math.round(field.rows * planet.fy);
    for (const cell of survivors) {
      expect(Math.hypot(cell.col - x, cell.row - y)).toBeGreaterThan(planet.radius - 1);
    }
  }
});

it('keeps the ring quieter than the planet it circles', () => {
  const field = scene('space', { cols: 60, rows: 40 });
  const giant = field.specs.filter((s) => s.kind === 'planet')[1];
  if (!giant) throw Error('no ringed planet');
  const cells = frameCells({ ...field, specs: [giant] }, palette, 0);
  const ring = cells.filter((c) => c.fill === palette.colours[5]);
  expect(ring.length).toBeGreaterThan(0);
  for (const cell of ring) expect(cell.fillAlpha).toBeLessThanOrEqual(0.6);
});

it('tapers the nebula from a large left end to a small one near the planet', () => {
  const clouds = scene('space')
    .specs.flatMap((s) => (s.kind === 'gas' ? [s] : []))
    .sort((a, b) => a.fx - b.fx);
  expect(clouds.map((c) => c.scale ?? 1)).toEqual([1.3, 1, 0.7]);
  expect(new Set(clouds.map((c) => c.fy)).size).toBe(3);
});

it('dims a margin around text by default, and only the touched cells with no margin', () => {
  const rect = { left: 56, top: 56, right: 84, bottom: 84 };
  const count = (mask: Uint8Array) => mask.reduce((sum, cell) => sum + cell, 0);
  // The rect touches cols and rows 2 to 3.
  expect(count(buildGhostMask([{ ...rect, margin: 0 }], 10, 10))).toBe(4);
  expect(count(buildGhostMask([rect], 10, 10))).toBe(16);
});

it('rings only the smaller planet, passing in front of its disc and behind it', () => {
  const field = scene('space', { cols: 60, rows: 40 });
  const [rocky, giant] = field.specs.filter((s) => s.kind === 'planet');
  if (!rocky || !giant || giant.kind !== 'planet') throw Error('no planets');
  const ringCells = (spec: typeof rocky) =>
    frameCells({ ...field, specs: [spec] }, palette, 0).filter(
      (c) => c.fill === palette.colours[5],
    );
  expect(ringCells(rocky)).toHaveLength(0);
  const ring = ringCells(giant);
  const x = Math.round(field.cols * giant.fx);
  const y = Math.round(field.rows * giant.fy);
  expect(ring.some((c) => Math.hypot(c.col - x, c.row - y) > giant.radius)).toBe(true);
  expect(ring.some((c) => Math.hypot(c.col - x, c.row - y) <= giant.radius)).toBe(true);
  // A solid band several cells deep, not a single line of dashes.
  const perColumn = new Map<number, number>();
  for (const cell of ring) perColumn.set(cell.col, (perColumn.get(cell.col) ?? 0) + 1);
  expect(Math.max(...perColumn.values())).toBeGreaterThanOrEqual(3);
  expect(ring.every((c) => c.glyph !== '─')).toBe(true);
});

it('keeps planet rotation visible on compact corner crops', () => {
  const field = createScene({ cols: 14, rows: 29, theme: 'space' });
  for (const planet of field.specs.filter((s) => s.kind === 'planet')) {
    const isolated = { ...field, specs: [planet] };
    const a = frameCells(isolated, palette, 0).filter((c) => c.fill);
    const b = frameCells(isolated, palette, STEP_HZ * 2).filter((c) => c.fill);
    expect(b.map((c) => [c.col, c.row])).toEqual(a.map((c) => [c.col, c.row]));
    expect(b.map((c) => c.fillAlpha)).not.toEqual(a.map((c) => c.fillAlpha));
    expect(
      [...a, ...b].every(
        (c) => c.fill === palette.colours[planet.hue] || c.fill === palette.colours[5],
      ),
    ).toBe(true);
    expect(b.map((c) => c.glyph)).not.toEqual(a.map((c) => c.glyph));
  }
});

it('draws one Space station with separated solar wings and a central module', () => {
  for (const theme of ['zen', 'space', 'editorial'] as const) {
    for (const grid of [
      { cols: 43, rows: 32 },
      { cols: 14, rows: 29 },
    ]) {
      const field = scene(theme, grid);
      const stations = field.specs.filter((s) => s.kind === 'station');
      expect(stations.length).toBe(theme === 'space' ? 1 : 0);
      for (const station of stations) {
        const isolated = { ...field, specs: [station] };
        const cells = frameCells(isolated, palette, 0).filter((c) => c.fill);
        // The centre is held far enough from the edge for the whole station to fit.
        const halfWidth = grid.cols < 24 ? 3 : 5;
        const x = Math.max(Math.round(grid.cols * station.fx), halfWidth + 1);
        expect(
          cells.filter((c) => c.fill === palette.colours[6] && c.col < x).length,
        ).toBeGreaterThan(0);
        expect(
          cells.filter((c) => c.fill === palette.colours[6] && c.col > x).length,
        ).toBeGreaterThan(0);
        expect(cells.some((c) => c.col === x && c.fill === palette.colours[1])).toBe(true);
        expect(
          Math.max(...cells.map((c) => c.col)) - Math.min(...cells.map((c) => c.col)),
        ).toBeLessThanOrEqual(grid.cols < 24 ? 6 : 10);
        expect(
          cells.every((c) => c.col >= 0 && c.col < grid.cols && c.row >= 0 && c.row < grid.rows),
        ).toBe(true);
        expect(cells.some((c) => c.fill === palette.accent)).toBe(false);
      }
    }
  }
});

it('gives the station lit windows, slatted panels, thin struts and a flashing beacon', () => {
  const field = scene('space', { cols: 43, rows: 32 });
  const station = field.specs.find((s) => s.kind === 'station');
  if (!station) throw Error('no station');
  const isolated = { ...field, specs: [station] };
  const frame = (step: number) => frameCells(isolated, palette, step);
  const initial = frame(0);
  expect(initial.filter((c) => c.glyph === 'o' && c.fill === palette.colours[4])).toHaveLength(2);
  expect(initial.filter((c) => c.fill === palette.colours[6]).every((c) => c.glyph === '=')).toBe(
    true,
  );
  expect(initial.filter((c) => c.glyph === '│' || c.glyph === '─').map((c) => c.fill)).toEqual([
    null,
    null,
    null,
  ]);
  const beacon = (step: number) => frame(step).find((c) => c.glyph === '*')?.fillAlpha;
  expect(beacon(0)).toBeGreaterThan(beacon(STEP_HZ * 2) ?? 1);
});

it('moves the station through six cells with independent axis timing and panel pulses', () => {
  for (const grid of [
    { cols: 43, rows: 32 },
    { cols: 14, rows: 29 },
    { cols: 14, rows: 8 },
  ]) {
    const field = scene('space', grid);
    const station = field.specs.find((s) => s.kind === 'station');
    if (!station) throw Error('no station');
    const isolated = { ...field, specs: [station] };
    const frame = (step: number) => frameCells(isolated, palette, step).filter((c) => c.fill);
    const initial = frame(0);
    const minCol = (cells: typeof initial) => Math.min(...cells.map((c) => c.col));
    const minRow = (cells: typeof initial) => Math.min(...cells.map((c) => c.row));
    const shape = (cells: typeof initial) =>
      // Sorted, because a cell landing on a background star keeps that star's place in the frame.
      cells
        .map((c) => `${c.col - minCol(cells)},${c.row - minRow(cells)},${c.fill}`)
        .sort();
    const down = frame(STEP_HZ * 0.75),
      up = frame(STEP_HZ * 2.25);
    expect(minCol(down)).toBe(minCol(initial));
    expect(minCol(up)).toBe(minCol(initial));
    expect(frame(STEP_HZ * 12).map((c) => [c.col, c.row])).toEqual(
      initial.map((c) => [c.col, c.row]),
    );
    const cycle = Array.from({ length: STEP_HZ * 12 }, (_, step) => frame(step));
    const rows = new Set(cycle.map(minRow));
    expect([...rows].sort((a, b) => a - b)).toEqual([minRow(initial) - 1, minRow(initial)]);
    const columns = new Set(cycle.map(minCol));
    for (const cells of cycle) {
      expect(shape(cells)).toEqual(shape(initial));
      expect(
        cells.every((c) => c.col >= 0 && c.col < grid.cols && c.row >= 0 && c.row < grid.rows),
      ).toBe(true);
    }
    expect([...columns].sort((a, b) => a - b)).toEqual([
      minCol(initial) - 1,
      minCol(initial),
      minCol(initial) + 1,
    ]);
    expect(new Set(cycle.map((c) => `${minCol(c)},${minRow(c)}`)).size).toBe(6);
    let xOnly = false,
      yOnly = false;
    for (let step = 0; step < STEP_HZ * 8; step++) {
      expect(minCol(frame(step + STEP_HZ * 4))).toBe(minCol(frame(step)));
      expect(minRow(frame(step + STEP_HZ * 3))).toBe(minRow(frame(step)));
      const a = frame(step),
        b = frame(step + 1);
      if (minCol(a) !== minCol(b) && minRow(a) === minRow(b)) xOnly = true;
      if (minRow(a) !== minRow(b) && minCol(a) === minCol(b)) yOnly = true;
    }
    expect(xOnly && yOnly).toBe(true);
    const panels = (cells: typeof initial) => cells.filter((c) => c.fill === palette.colours[6]);
    expect(panels(up).map((c) => c.fillAlpha)).not.toEqual(panels(initial).map((c) => c.fillAlpha));
    expect(
      [...panels(initial), ...panels(up)].every((c) => c.fillAlpha >= 0.45 && c.fillAlpha <= 0.75),
    ).toBe(true);
    for (const cells of [up, down]) {
      expect(shape(cells)).toEqual(shape(initial));
      expect(
        cells.every((c) => c.col >= 0 && c.col < grid.cols && c.row >= 0 && c.row < grid.rows),
      ).toBe(true);
    }
    expect(down.map((c) => c.glyph)).not.toEqual(initial.map((c) => c.glyph));
    expect(new Set(initial.map((c) => c.glyph)).size).toBeGreaterThan(2);
    expect(frame(STEP_HZ * 0.75)).toEqual(down);
  }
});
