/**
 * Pure model for the pixel creature field. A scene is a set of creature specs on the 28px grid.
 * `frameCells` says which cells are lit at a step, with glyph, fill and alpha. The canvas component
 * paints the result and measures the page text; this file has no DOM dependency.
 *
 * Zen has two koi circling on one shared elliptical orbit, bent along the path. Editorial
 * has an unframed newspaper with changing posts, a note being written, a steaming mug and a paper
 * plane. Space has comets (one with a lime head), a tilted spiral galaxy in its own gas, soft coloured gas
 * clouds and stars.
 */

/** Grid pitch in CSS px. The page grid in styles.css (.pixel-field) uses the same number. */
export const PITCH = 28;
/** Space between a filled cell and its neighbours, in CSS px. */
export const CELL_GAP = 3;
/** Simulation steps per second. Motion is cell-snapped, so more steps add nothing visible. */
export const STEP_HZ = 14;
/**
 * Alpha for the dimmed field, and for any creature cell under page text. 0.1 is the highest value
 * at which --subtle text keeps 4.5:1 over a fully covered cell in every theme.
 */
export const DIM_ALPHA = 0.1;
/** How long the field takes to fade between the prominent and dimmed states. */
export const RAMP_MS = 300;
/** One lap of the koi orbit, in seconds. */
export const LAP_SECONDS = 75;

export type FieldTheme = 'zen' | 'editorial' | 'space';

export interface FieldPalette {
  /**
   * Eight colours from the --pixel-1..8 tokens. Zen: coral, cream, gold, ochre, vermilion, salmon,
   * slate, violet. Editorial: four inks, then rosewood, wheat, slate, deep ink. Space: four
   * greys, then amber, rose, blue, violet.
   */
  colours: string[];
  /** Gas tints, from --pixel-gas-1..5 (space only): violet, magenta, teal, red, orange. */
  gas: [string, string, string, string, string];
  /** Glyph colour drawn on a solid cell, from --pixel-ink. */
  ink: string;
  /**
   * Lily pad greens from --pixel-pad-1..3 (Zen only): sage, moss, and the lighter vein and rim.
   * Empty on the other themes, which draw no pads.
   */
  pads: [string, string, string];
  /** Lime accent, used on one comet head only, from --pixel-accent. */
  accent: string;
  /** Monospace stack for glyphs, from --mono. */
  mono: string;
}

export interface FieldCell {
  col: number;
  row: number;
  /** Empty for a tint-only cell. */
  glyph: string;
  color: string;
  /** Solid cell colour behind the glyph (or the tint), or null. */
  fill: string | null;
  /** Share of `alpha` applied to the fill, so a cell can be translucent under a crisp glyph. */
  fillAlpha: number;
  /** Final alpha, after the dim level and any text ghosting. */
  alpha: number;
}

/** A rectangle in layer px (origin at the field's top left). */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Margin of dimmed cells around the rect, in px. Text gets one pitch unless it says otherwise. */
  margin?: number;
}

/** The ellipse the koi circle, in cell units: its centre and radii. */
export interface Focus {
  x: number;
  y: number;
  rx: number;
  ry: number;
}

/**
 * Alpha multipliers for the two creature tiers. Tier 0 is the always-visible set; tier 1 is the
 * extra set shown only on prominent views. `full` is the tier 0 level, `sparse` the tier 1 level.
 */
export interface Levels {
  full: number;
  sparse: number;
}

interface KoiSpec {
  kind: 'koi';
  tier: 0 | 1;
  seed: number;
  /** 0 is the coral koi, 1 the gold one. */
  hue: 0 | 1;
  /** Where on the orbit the body's middle sits at step 0, as a fraction of a lap. */
  phase: number;
}

export interface CometSpec {
  kind: 'comet';
  tier: 0 | 1;
  seed: number;
  len: number;
  width: number;
  /** Where the comet starts along its travel, as a fraction of the path. */
  phase: number;
  speed: number;
  dir: 1 | -1;
  /** The one comet head that carries the lime accent. */
  lime: boolean;
}

interface StationSpec {
  kind: 'station';
  tier: 0 | 1;
  seed: number;
  fx: number;
  fy: number;
}

interface PlanetSpec {
  kind: 'planet';
  tier: 0 | 1;
  seed: number;
  fx: number;
  fy: number;
  radius: number;
  hue: number;
  /** A banded gas giant with a ring, instead of a patchy rocky surface. */
  ringed?: boolean;
}

interface GalaxySpec {
  kind: 'galaxy';
  tier: 0 | 1;
  seed: number;
  /** Position as a fraction of the grid, so it follows resizes. */
  fx: number;
  fy: number;
  rotation: number;
}

interface GasSpec {
  kind: 'gas';
  tier: 0 | 1;
  seed: number;
  fx: number;
  fy: number;
  /** Indexes into the gas tints: the cloud shades from the first toward the second. */
  hues: [number, number];
  /** Size relative to a standard cloud. */
  scale?: number;
}

interface EditorialSpec {
  kind: 'newspaper' | 'note';
  tier: 0 | 1;
  seed: number;
}

export type Spec =
  | KoiSpec
  | CometSpec
  | StationSpec
  | PlanetSpec
  | GalaxySpec
  | GasSpec
  | EditorialSpec;

export interface Scene {
  theme: FieldTheme;
  cols: number;
  rows: number;
  /** The koi orbit. When null, the orbit is centred on the grid. */
  focus: Focus | null;
  specs: Spec[];
}

interface Emitter {
  seed: number;
  tier: 0 | 1;
  x: number;
  y: number;
  rx: number;
  ry: number;
  density: (dx: number, dy: number) => number;
  /** Palette index for a cell, for colour patches; otherwise the cell hash picks. */
  colourAt?: (dx: number, dy: number) => number;
  /** Builds the whole cell, for subjects with their own tonal rules (koi). */
  appearance?: (
    dx: number,
    dy: number,
    density: number,
    col: number,
    row: number,
  ) => { cell: FieldCell; cellAlpha: number } | null;
  /** Tint-only cells (gas) instead of glyphs. */
  tint?: boolean;
  /** Peak alpha of a tint cell at full strength. */
  tintMax?: number;
  /** Feathered edge: no cells outside the density, and dithering inside it. */
  dither?: boolean;
  /** Head cells take the lime accent. */
  lime?: boolean;
  /** Drawn in front of everything else, keeping any fill behind its unfilled cells. */
  foreground?: boolean;
  colours: readonly string[];
  pick: readonly number[];
}

const DENSE = ['#', '%', '@', '8', 'X', 'S'];
const MID = ['S', 'o', 't', 'X', '8', 'x'];
const SPARSE = ['o', ':', ';', ',', '.', 't'];
const SPECK = ['.', ',', "'"];
const STAR = '+';
/** Share of grid cells that hold a background star. */
const STAR_SHARE = 0.02;

/** Deterministic hash in [0, 1). The same cell always gets the same pick, so nothing flickers. */
export function hash(a: number, b: number, c = 0): number {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function mod(value: number, span: number): number {
  return ((value % span) + span) % span;
}

function wrapAngle(angle: number): number {
  return ((((angle + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;
}

/** Builds the creature set once per theme. Positions are functions of the step and the grid size. */
export function createScene({
  cols,
  rows,
  theme,
}: {
  cols: number;
  rows: number;
  theme: FieldTheme;
}): Scene {
  const specs: Spec[] = [];
  if (theme === 'zen') {
    // Exactly two koi at every size, half a lap apart, on one shared orbit.
    specs.push({ kind: 'koi', tier: 0, seed: 1, hue: 0, phase: 0 });
    specs.push({ kind: 'koi', tier: 0, seed: 2, hue: 1, phase: 0.5 });
  } else if (theme === 'space') {
    // Two comets cross the open sky on diagonal paths.
    for (let i = 0; i < 2; i++) {
      const seed = i + 1;
      specs.push({
        kind: 'comet',
        tier: i === 0 ? 0 : 1,
        seed,
        len: 7 + i * 2,
        width: i === 0 ? 1.6 : 1.3,
        // The lime comet starts on screen, so the first frame and the static frame show it.
        phase: i === 0 ? 0.35 : 0.8,
        speed: 0.08 + hash(seed, 2) * 0.05,
        dir: i % 2 === 0 ? 1 : -1,
        lime: i === 0,
      });
    }
    specs.push({ kind: 'station', tier: 0, seed: 72, fx: 0.16, fy: 0.78 });
    specs.push({ kind: 'planet', tier: 0, seed: 70, fx: 0.08, fy: 0.08, radius: 9, hue: 6 });
    specs.push({
      kind: 'planet',
      tier: 0,
      seed: 71,
      fx: 0.92,
      fy: 0.92,
      radius: 7,
      hue: 4,
      ringed: true,
    });
    specs.push({ kind: 'galaxy', tier: 0, seed: 40, fx: 0.8, fy: 0.2, rotation: 0.5 });
    // Overlapping clouds that taper from a large left end toward the ringed planet, as one nebula.
    specs.push({ kind: 'gas', tier: 0, seed: 60, fx: 0.16, fy: 0.76, hues: [0, 1], scale: 1.3 });
    specs.push({ kind: 'gas', tier: 0, seed: 61, fx: 0.56, fy: 0.93, hues: [0, 2], scale: 0.7 });
    specs.push({ kind: 'gas', tier: 0, seed: 62, fx: 0.38, fy: 0.88, hues: [3, 4] });
  } else {
    specs.push({ kind: 'newspaper', tier: 0, seed: 80 });
    specs.push({ kind: 'note', tier: 0, seed: 81 });
  }
  return { theme, cols, rows, focus: null, specs };
}

// ---------------------------------------------------------------------------------------------
// The koi orbit
// ---------------------------------------------------------------------------------------------

/**
 * The orbit ellipse for a scene. Its centre is never moved: only the radii are limited, so the
 * ellipse stays inside the grid with room for the fish's width on every side.
 */
export function orbitFor(scene: Pick<Scene, 'cols' | 'rows' | 'focus'>): Focus {
  const { cols, rows } = scene;
  const base = scene.focus ?? {
    x: (cols - 1) / 2,
    y: (rows - 1) / 2,
    rx: cols * 0.32,
    ry: rows * 0.32,
  };
  // The fish needs room either side of its centre line; a phone has little to spare.
  const side = Math.min(3, cols * 0.15);
  const rx = clamp(base.rx, 3, Math.max(3, Math.min(base.x, cols - 1 - base.x) - side));
  const ry = clamp(base.ry, 3, Math.max(3, Math.min(base.y, rows - 1 - base.y) - 3));
  return { x: base.x, y: base.y, rx, ry };
}

/**
 * Where the koi orbit is centred: the exact centre of the visible content area, the region right of
 * the sidebar and below the top bar. The pixel field's layer starts at the sidebar's right edge and
 * at the top of the viewport, so the centre is given in that layer's cells. It depends only on the
 * viewport and those two insets, never on what the page contains or how far it is scrolled.
 */
export function visibleCentre(
  viewport: { width: number; height: number },
  sidebarRight: number,
  topInset: number,
) {
  const layerWidth = viewport.width - sidebarRight;
  return {
    layerLeft: sidebarRight,
    cols: Math.ceil(layerWidth / PITCH),
    rows: Math.ceil(viewport.height / PITCH),
    x: layerWidth / 2 / PITCH - 0.5,
    y: (topInset + viewport.height) / 2 / PITCH - 0.5,
  };
}

interface OrbitTable {
  rx: number;
  ry: number;
  total: number;
  /** Cumulative arc length at each of N+1 equally spaced angles. */
  length: Float64Array;
}

const ORBIT_SAMPLES = 360;
let cachedOrbit: OrbitTable | null = null;

function orbitTable(rx: number, ry: number): OrbitTable {
  if (cachedOrbit && cachedOrbit.rx === rx && cachedOrbit.ry === ry) return cachedOrbit;
  const length = new Float64Array(ORBIT_SAMPLES + 1);
  let previousX = rx;
  let previousY = 0;
  for (let i = 1; i <= ORBIT_SAMPLES; i++) {
    const theta = (2 * Math.PI * i) / ORBIT_SAMPLES;
    const x = rx * Math.cos(theta);
    const y = ry * Math.sin(theta);
    length[i] = (length[i - 1] ?? 0) + Math.hypot(x - previousX, y - previousY);
    previousX = x;
    previousY = y;
  }
  cachedOrbit = { rx, ry, total: length[ORBIT_SAMPLES] ?? 1, length };
  return cachedOrbit;
}

/** A point on the orbit at a fraction of a lap, with its unit tangent (clockwise on screen). */
function orbitAt(table: OrbitTable, focus: Focus, fraction: number) {
  const target = mod(fraction, 1) * table.total;
  let lo = 0;
  let hi = ORBIT_SAMPLES;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if ((table.length[mid] ?? 0) <= target) lo = mid;
    else hi = mid;
  }
  const a = table.length[lo] ?? 0;
  const b = table.length[hi] ?? a + 1;
  const theta = (2 * Math.PI * (lo + (target - a) / Math.max(1e-9, b - a))) / ORBIT_SAMPLES;
  const tx = -table.rx * Math.sin(theta);
  const ty = table.ry * Math.cos(theta);
  const length = Math.hypot(tx, ty) || 1;
  // Radius of curvature of the ellipse here: the inside of a bend cannot be wider than this.
  const sin = Math.sin(theta);
  const cos = Math.cos(theta);
  const bend =
    (table.rx * table.rx * sin * sin + table.ry * table.ry * cos * cos) ** 1.5 /
    Math.max(1e-6, table.rx * table.ry);
  return {
    x: focus.x + table.rx * cos,
    y: focus.y + table.ry * sin,
    tx: tx / length,
    ty: ty / length,
    bend,
  };
}

/** One cell of a koi's body, with where it sits along the fish and across it. */
export interface KoiCell {
  density: number;
  /** Position along the fish: 0 at the head, 1 at the tail tip. */
  u: number;
  /** Signed offset across the fish, in cells. */
  t: number;
}

/**
 * The cells of one koi at a step, as a map from cell index (row * cols + col). The body is sampled
 * in fish space (along `s`, across `t`) and bent along the orbit, so it curves as a crescent at
 * every heading and stays one connected mass. Samples are finer than a cell, so there are no gaps.
 */
export function koiField(
  spec: Pick<KoiSpec, 'seed' | 'phase'>,
  scene: Pick<Scene, 'cols' | 'rows' | 'focus'>,
  step: number,
): { cells: Map<number, KoiCell>; length: number } {
  const orbit = orbitFor(scene);
  const table = orbitTable(orbit.rx, orbit.ry);
  const length = clamp(table.total / 4, 9, 26);
  const widest = clamp(length * 0.14, 1.9, 2.5);
  const lap = STEP_HZ * LAP_SECONDS;
  // The body's middle sits at `phase` of a lap at step 0; the head leads it by half a body.
  const head = spec.phase + step / lap + length / 2 / table.total;
  const cells = new Map<number, KoiCell>();
  const put = (x: number, y: number, density: number, u: number, t: number) => {
    const col = Math.round(x);
    const row = Math.round(y);
    if (col < 0 || row < 0 || col >= scene.cols || row >= scene.rows) return;
    const key = row * scene.cols + col;
    const existing = cells.get(key);
    if (!existing || existing.density < density) cells.set(key, { density, u, t });
  };
  const ds = 0.3;
  for (let s = 0; s <= length; s += ds) {
    const u = s / length;
    const at = orbitAt(table, orbit, head - s / table.total);
    // The normal points to the outside of the orbit. Offsets toward the inside are limited by the
    // bend, so the body never folds back over itself on a tight turn.
    const nx = at.ty;
    const ny = -at.tx;
    const inner = Math.max(0.35, at.bend - 0.8);
    const place = (lateral: number, density: number, t: number) => {
      const offset = Math.max(lateral, -inner);
      put(at.x + nx * offset, at.y + ny * offset, density, u, t);
    };
    // The tail swishes: a lateral shift that grows toward the tip.
    const swish =
      u > 0.55 ? Math.sin(step * 0.3 + spec.seed) * 1.1 * ((u - 0.55) / 0.45) ** 1.5 : 0;
    let half: number;
    if (u < 0.16) half = widest * Math.sqrt(Math.max(0, 1 - ((0.16 - u) / 0.16) ** 2));
    else if (u < 0.62) half = widest * (1 - 0.78 * ((u - 0.16) / 0.46) ** 1.2);
    else half = widest * 0.22;
    half = Math.max(half, 0.32);
    if (u <= 0.8) {
      for (let t = -half; t <= half; t += ds) {
        const density = 1.5 * (1 - Math.abs(t) / half);
        place(t + swish, density, t);
      }
    } else {
      // Forked tail: two lobes that spread away from the peduncle.
      const tau = (u - 0.8) / 0.2;
      const centre = 0.35 + 1.7 * tau;
      const lobe = 0.6 * (1 - 0.35 * tau);
      for (const sign of [-1, 1]) {
        for (let t = centre - lobe; t <= centre + lobe; t += ds) {
          const density = 1.4 * (1 - Math.abs(t - centre) / lobe);
          place(sign * t + swish, density, sign * t);
        }
      }
    }
    // Pectoral fins: two small sweeps behind the shoulders, glyph-weight rather than solid.
    if (u >= 0.2 && u <= 0.36) {
      const k = 1 - Math.abs(u - 0.28) / 0.08;
      if (k > 0) {
        for (const sign of [-1, 1]) {
          for (let reach = 0; reach <= 2.4 * k; reach += ds) {
            const t = sign * (half + 0.2 + reach);
            place(t, 0.42 * k * (1 - reach / (2.4 * k + 0.001)), t);
          }
        }
      }
    }
  }
  // Specks drift off the body and trail away behind the tail.
  for (let s = -1; s <= length + 9; s += 1.1) {
    const at = orbitAt(table, orbit, head - s / table.total);
    const nx = at.ty;
    const ny = -at.tx;
    const trail = Math.max(0, s - length);
    const spread = widest + 1.2 + trail * 0.25;
    for (const sign of [-1, 1]) {
      const h = hash(Math.round(s * 10), sign, spec.seed * 31 + Math.floor(step / 6));
      if (h > 0.3 - Math.min(0.2, trail * 0.025)) continue;
      const t = sign * (widest + 0.8 + hash(Math.round(s * 7), sign, spec.seed) * spread);
      put(at.x + nx * t, at.y + ny * t, -0.1, clamp(s / length, 0, 1.2), t);
    }
  }
  fillHoles(cells, scene.cols);
  return { cells, length };
}

/**
 * Fills any empty cell the solid body encloses, so snapping to the grid can never leave a hole in
 * the mass. The outside is found by flooding from the bounding box's border.
 */
function fillHoles(cells: Map<number, KoiCell>, cols: number) {
  const solid = new Set<number>();
  let r0 = Number.POSITIVE_INFINITY;
  let r1 = Number.NEGATIVE_INFINITY;
  let c0 = Number.POSITIVE_INFINITY;
  let c1 = Number.NEGATIVE_INFINITY;
  for (const [key, cell] of cells) {
    if (cell.density <= 0.55) continue;
    solid.add(key);
    const row = Math.floor(key / cols);
    const col = key % cols;
    r0 = Math.min(r0, row);
    r1 = Math.max(r1, row);
    c0 = Math.min(c0, col);
    c1 = Math.max(c1, col);
  }
  if (solid.size === 0) return;
  r0 -= 1;
  r1 += 1;
  c0 -= 1;
  c1 += 1;
  const outside = new Set<number>();
  const stack: [number, number][] = [[r0, c0]];
  // Cells are keyed with a stride wider than the box, so the border ring can sit off the grid.
  const stride = cols + 4;
  const id = (row: number, col: number) => (row + 2) * stride + (col + 2);
  outside.add(id(r0, c0));
  while (stack.length) {
    const [row = 0, col = 0] = stack.pop() ?? [];
    for (const [dr, dc] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const rr = row + dr;
      const cc = col + dc;
      if (rr < r0 || rr > r1 || cc < c0 || cc > c1) continue;
      const k = id(rr, cc);
      if (outside.has(k) || (cc >= 0 && cc < cols && rr >= 0 && solid.has(rr * cols + cc)))
        continue;
      outside.add(k);
      stack.push([rr, cc]);
    }
  }
  for (let row = r0; row <= r1; row++) {
    for (let col = c0; col <= c1; col++) {
      if (col < 0 || col >= cols || row < 0) continue;
      const key = row * cols + col;
      if (solid.has(key) || outside.has(id(row, col))) continue;
      // Take the tone from a neighbouring solid cell so the patch matches the body around it.
      const next = [key - 1, key + 1, key - cols, key + cols]
        .map((k) => cells.get(k))
        .find((cell) => cell && cell.density > 0.55);
      cells.set(key, { density: 0.9, u: next?.u ?? 0.3, t: next?.t ?? 0 });
    }
  }
}

/** Palette indexes for each koi: base, shade, light, patch. Zen tokens, in order, are coral, cream,
 * gold, ochre, vermilion, salmon, slate, violet. */
const KOI_TONES: readonly { base: number; shade: number; light: number; patch: number }[] = [
  { base: 0, shade: 4, light: 5, patch: 1 },
  { base: 2, shade: 3, light: 1, patch: 0 },
];

/** The cell for a koi body sample: bright solid core, translucent mid-tone, glyph-only, specks. */
function koiCell(
  spec: KoiSpec,
  sample: KoiCell,
  density: number,
  col: number,
  row: number,
  palette: FieldPalette,
): { cell: FieldCell; cellAlpha: number } | null {
  const tone = KOI_TONES[spec.hue] ?? KOI_TONES[0];
  if (!tone) return null;
  const colour = (index: number) => palette.colours[index] ?? palette.colours[0] ?? '';
  const h = hash(col, row, spec.seed * 17);
  const glyph = (set: string[], salt: number) => glyphFrom(set, col, row, spec.seed, salt);
  if (density > 0.55) {
    // Coherent patches travel with the fish; the tone steps from bright head to darker back.
    const blot =
      Math.sin(sample.u * 11 + spec.seed * 2.3) * Math.cos(sample.t * 0.8 + spec.seed) +
      0.4 * Math.sin(sample.u * 5 - sample.t);
    let index = sample.u < 0.12 ? tone.light : tone.base;
    if (sample.u >= 0.12 && blot > 0.62) index = tone.patch;
    else if (sample.u > 0.55 || Math.abs(sample.t) > 1.1) index = tone.shade;
    if (sample.u > 0.8) index = tone.light;
    // The odd cool cell, as in the reference.
    if (h < 0.05) index = h < 0.025 ? 6 : 7;
    return {
      cell: {
        col,
        row,
        glyph: glyph(DENSE, 2),
        color: palette.ink,
        fill: colour(index),
        fillAlpha: 0.92,
        alpha: 1,
      },
      cellAlpha: 1,
    };
  }
  if (density > 0.22) {
    return {
      cell: {
        col,
        row,
        glyph: glyph(MID, 3),
        color: colour(tone.light),
        fill: colour(h < 0.1 ? 6 : tone.shade),
        fillAlpha: 0.45,
        alpha: 1,
      },
      cellAlpha: 0.95,
    };
  }
  if (density > 0.06) {
    return {
      cell: {
        col,
        row,
        glyph: glyph(SPARSE, 5),
        color: colour(tone.base),
        fill: null,
        fillAlpha: 1,
        alpha: 1,
      },
      cellAlpha: 0.65,
    };
  }
  return {
    cell: {
      col,
      row,
      glyph: glyph(SPECK, 8),
      color: colour(tone.base),
      fill: null,
      fillAlpha: 1,
      alpha: 1,
    },
    cellAlpha: 0.4,
  };
}

// ---------------------------------------------------------------------------------------------
// Comets, galaxy, gas and editorial objects
// ---------------------------------------------------------------------------------------------

/** Comet head position for a step. */
export function cometHead(c: CometSpec, scene: Pick<Scene, 'cols' | 'rows'>, step: number) {
  const span = scene.rows + 2 * c.len + 6;
  const travel = c.phase * span + step * c.speed;
  const within = mod(travel, span);
  const y = within - c.len - 3;
  const initialY = c.phase * span - c.len - 3;
  const drift = c.dir * 1.25;
  const x = scene.cols * (c.lime ? 0.45 : 0.72) + drift * (y - initialY);
  const length = Math.hypot(1, drift);
  return { x: Math.round(x), y: Math.round(y), ux: drift / length, uy: 1 / length };
}

/** Comet density: a bright head with a tapering tail behind it. */
function cometDensity(
  c: CometSpec,
  head: { x: number; y: number; ux: number; uy: number },
  col: number,
  row: number,
): number {
  const dx = col - head.x;
  const dy = row - head.y;
  const along = dx * head.ux + dy * head.uy;
  const across = -dx * head.uy + dy * head.ux;
  const headDensity = 1 - Math.hypot(along / 2.1, across / (c.width * 0.9));
  if (along >= 0) return headDensity;
  const t = -along / c.len;
  if (t > 1) return headDensity;
  // A clean tail that narrows and fades, with glyph-only cells at its edge.
  const tailWidth = Math.max(0.3, c.width * 0.9 * (1 - 0.85 * t));
  const tail = (1 - Math.abs(across) / tailWidth) * (1 - t) ** 1.3;
  return Math.max(headDensity, tail);
}

function galaxyFrame(
  g: { x: number; y: number; radius: number; rotation: number },
  col: number,
  row: number,
) {
  const dx = col - g.x;
  const dy = row - g.y;
  const cos = Math.cos(g.rotation);
  const sin = Math.sin(g.rotation);
  const u = dx * cos + dy * sin;
  // Squashed across the tilt, so the disc reads as a galaxy seen at an angle.
  const v = (-dx * sin + dy * cos) / 0.55;
  const r = Math.hypot(u, v);
  return { u, v, r, rr: r / g.radius };
}

/**
 * A tilted two-arm logarithmic spiral. The core is a solid disc about 5 cells across. Each arm is a
 * continuous band that is solid near the core and thins to sparse punctuation outward. Cells
 * between the arms hold no stars, only the thin haze from galaxyHaze, so the gaps stay darker.
 */
function galaxyDensity(
  g: { x: number; y: number; radius: number; rotation: number },
  col: number,
  row: number,
  step: number,
): number {
  const { u, v, r, rr } = galaxyFrame(g, col, row);
  if (rr > 1.05) return -1;
  const core = 0.9 - 0.45 * (r / 3.4) ** 2;
  const theta = Math.atan2(v, u) - step * 0.002;
  let arm = -1;
  for (let k = 0; k < 2; k++) {
    // Arm k lies at ln(r) / pitch + k*pi; arms widen outward.
    const offset = wrapAngle(theta - (Math.log(r + 1) / 0.3 + k * Math.PI));
    const width = 0.5 + 0.45 * rr;
    const across = 1 - Math.abs(offset) / width;
    arm = Math.max(arm, across * (1.5 - 0.95 * rr));
  }
  const density = Math.max(core, arm);
  return density < 0 ? -1 : density;
}

/** Overall alpha of a planet's body and ring. */
const PLANET_ALPHA = 0.75;
/** The ring's tilt in radians, how flat it looks, and its span as a share of the planet's radius. */
const RING_TILT = 0.5;
const RING_SQUASH = 0.33;
const RING_INNER = 1.4;
const RING_OUTER = 2.15;

/** Reach of the galaxy's gas, as a share of its radius: a little past the tips of the arms. */
const HAZE_REACH = 1.3;
/** Peak alpha of the galaxy's gas, level with the free-floating clouds' upper range. */
const HAZE_MAX = 0.34;
/**
 * Paint priority of a gas cloud cell: above the background stars and below the galaxy's haze, and
 * so below every object. Its density only settles which of two overlapping clouds shows.
 */
const cloudPriority = (density: number) => -0.5 + density * 0.1;
/** Below this strength a haze cell is not drawn. */
const HAZE_MIN = 0.06;
/** Paint priority of a haze-only cell: above the background stars, below everything else. */
const HAZE_PRIORITY = -0.2;

/**
 * The gas the galaxy sits in: a warm glow around the core, clumpy lanes wider than the star arms,
 * and a faint disc that fills the gaps. It turns with the arms, so the clumps travel with them.
 * `knot` is high in the dense clumps, where the gas shows as star-forming pink.
 */
function galaxyHaze(
  g: { x: number; y: number; radius: number; rotation: number },
  col: number,
  row: number,
  step: number,
): { strength: number; bulge: number; rr: number; knot: number } {
  const { u, v, r, rr } = galaxyFrame(g, col, row);
  if (rr >= HAZE_REACH) return { strength: 0, bulge: 0, rr, knot: 0 };
  const theta = Math.atan2(v, u) - step * 0.002;
  const bulge = Math.max(0, 1 - rr / 0.6);
  const logR = Math.log(r + 1);
  let lane = 0;
  for (let k = 0; k < 2; k++) {
    const offset = wrapAngle(theta - (logR / 0.3 + k * Math.PI));
    lane = Math.max(lane, 1 - Math.abs(offset) / (0.6 + 0.5 * rr));
  }
  const knot = 0.5 + 0.5 * Math.sin(theta * 3 + logR * 5 + g.rotation);
  const clump = 0.6 + 0.4 * (0.6 * knot + 0.4 * (0.5 + 0.5 * Math.sin(theta * 5 - logR * 7)));
  const edge = 1 - rr / HAZE_REACH;
  const strength = Math.max(bulge, lane * clump * Math.min(1, edge * 2.2), 0.2 * edge);
  return { strength, bulge, rr, knot: knot * lane };
}

/** A soft gas cloud: density falls smoothly from the centre to nothing at the edge. */
function gasDensity(
  g: { x: number; y: number; radius: number },
  col: number,
  row: number,
  seed: number,
): number {
  const dx = col - g.x;
  const dy = row - g.y;
  const rr = Math.hypot(dx, dy * 1.2) / g.radius;
  if (rr >= 1) return -1;
  const wobble = 0.8 + 0.2 * Math.sin(3 * Math.atan2(dy, dx) + seed);
  return (1 - rr) ** 1.2 * wobble;
}

/** Fill share for the masthead and section labels, which print as solid blocks of ink. */
const SOLID_SHADE = 0.92;
/** Each section's label, longest first; solid blocks make a cut-off word obvious. */
const SECTION_LABELS = [
  ['FIELD NOTES', 'NOTES', 'NOTE'],
  ['PEOPLE', 'BIOS'],
  ['NEW IDEAS', 'IDEAS', 'IDEA'],
];
/** The longest option that fits, or nothing: print whole words only. */
const fitting = (options: readonly string[], limit: number) =>
  options.find((option) => option.length <= limit) ?? '';

/** Letters for the newspaper's body copy, so it prints in the same glyph grain as the creatures. */
const TYPE_SORTS = 'etaoinsrhldcum';
/** Crumbs of newsprint around the paper, and the texture of the mug. */
const PAPER_CRUMBS = ['.', ',', ':', "'"];
const MUG_GRAIN = ['8', '%', '#', '@', 'S', 'X'];
/** C is the coffee, B the body, H the handle, S the saucer. */
const MUG = ['CCCCCC  ', 'BBBBBBHH', 'BBBBBB H', 'BBBBBBHH', ' BBBB   ', 'SSSSSSSS'];
const MUG_HANDLE: Record<string, string> = {
  '1,6': '─',
  '1,7': '┐',
  '2,7': '│',
  '3,6': '─',
  '3,7': '┘',
};
/** The plane, as offsets from its nose, climbing to the right; the last three cells are the fold. */
const PLANE_BODY = [
  [0, 0],
  [-1, 0],
  [-3, 1],
  [-2, 1],
  [-1, 1],
  [-5, 2],
  [-4, 2],
  [-3, 2],
  [-2, 2],
] as const;
const PLANE_FOLD = [
  [-3, 3],
  [-2, 3],
  [-3, 4],
] as const;
/** One flight and the rest before the next, in steps. The offset keeps it in view on step 0. */
const PLANE_FLIGHT = STEP_HZ * 32;
const PLANE_CYCLE = STEP_HZ * 48;
const PLANE_START = Math.round(PLANE_FLIGHT * 0.9);

/** A pixel newspaper, memo, mug and paper plane, arranged like a small editorial desk. */
function editorialCells(scene: Scene, palette: FieldPalette, step: number): FieldCell[] {
  const cells = new Map<number, FieldCell>();
  const ink = palette.colours[0] ?? palette.ink;
  const spot = palette.colours[4] ?? ink;
  const blue = palette.colours[6] ?? ink;
  const ochre = palette.colours[5] ?? ink;
  const paperShade = 0.1;
  const noteShade = 0.18;
  // The grid rounds viewport height up; reserve its fractional last row below the bar.
  const top = scene.focus ? Math.max(0, Math.ceil(2 * (scene.focus.y + 1) - scene.rows)) : 0;
  const draw = (
    col: number,
    row: number,
    glyph: string,
    color = ink,
    fillAlpha = paperShade,
    fill = ink,
    alpha = 0.8,
  ) => {
    if (col < 0 || row < top || col >= scene.cols || row >= scene.rows) return;
    cells.set(row * scene.cols + col, { col, row, glyph, color, fill, fillAlpha, alpha });
  };
  const stacked = scene.cols < 25;
  const available = Math.max(1, scene.rows - top);
  const width = Math.max(5, Math.min(48, Math.floor(scene.cols * (stacked ? 0.92 : 0.65))));
  const height = Math.max(7, Math.min(48, Math.floor(available * (stacked ? 0.61 : 0.96))));
  const noteWidth = Math.max(4, Math.min(10, Math.floor(scene.cols * (stacked ? 0.5 : 0.18))));
  const noteHeight = Math.max(5, Math.min(14, Math.floor(available * (stacked ? 0.29 : 0.44))));
  const x = Math.max(0, Math.floor(scene.cols * 0.04));
  const y = top + Math.max(0, Math.floor(available * 0.04));
  const nx = stacked ? Math.max(x, width - noteWidth) : Math.floor(scene.cols * 0.73);
  const ny = stacked ? y + height + 1 : top + Math.floor(available * 0.43);
  const text = (
    left: number,
    top: number,
    value: string,
    limit: number,
    color = ink,
    shade = paperShade,
  ) => {
    [...value.slice(0, Math.max(0, limit))].forEach((letter, index) => {
      draw(left + index, top, letter, color, shade);
    });
  };
  const spacious = !stacked && height >= 23;
  const title = fitting(['THE DAILY POST', 'DAILY POST', 'DAILY'], width - 2);
  const titleRow = spacious ? 3 : 1;
  if (spacious) {
    text(x + 1, y + 1, 'VOL. 01', 7);
    text(x + width - 7, y + 1, 'NO. 28', 6, spot);
  }
  // Solid ink cells with a reversed glyph, the same grammar as the koi and the comets.
  const solidText = (left: number, top: number, value: string, fill: string) => {
    [...value].forEach((letter, index) => {
      draw(left + index, top, letter, palette.ink, SOLID_SHADE, fill, 1);
    });
  };
  for (let col = 1; col < width - 1; col++)
    draw(x + col, y + titleRow, '', ink, SOLID_SHADE, ink, 1);
  solidText(x + Math.max(1, Math.floor((width - title.length) / 2)), y + titleRow, title, ink);
  for (let col = 1; col < width - 1; col++) draw(x + col, y + titleRow + 1, '═', ink, 0, ink, 0.5);
  const contentTop = titleRow + 2;
  const postHeight = Math.max(1, Math.floor((height - contentTop) / 3));
  const imageWidth = Math.max(1, Math.floor((width - 3) * 0.38));
  const activePost = Math.floor(step / (STEP_HZ * 10)) % 3;
  const portrait = [
    '  HHHHH  ',
    '  HFFFH  ',
    '  FEFEF  ',
    '  FFNFF  ',
    '   FFF   ',
    ' JJJFJJJ ',
    'JJJJJJJJJ',
  ];
  for (let post = 0; post < 3; post++) {
    const postY = y + contentTop + post * postHeight;
    const imageX = post === 1 ? x + width - imageWidth - 1 : x + 1;
    const textX = post === 1 ? x + 1 : imageX + imageWidth + 1;
    const textWidth = width - imageWidth - 4;
    const imageHeight = Math.max(1, postHeight - 1);
    const phase =
      activePost === post ? (mod(step, STEP_HZ * 10) / (STEP_HZ * 10 - 1)) * Math.PI * 2 : 0;
    const tint = [spot, blue, ochre][post] ?? ink;
    for (let row = 0; row < imageHeight; row++) {
      for (let col = 0; col < imageWidth; col++) {
        let glyph = '·';
        let solid = false;
        let portraitShade = 0.12;
        if (post === 0) {
          const ridge = imageHeight * 0.62 + Math.sin(col * 0.65 + phase) * imageHeight * 0.18;
          solid = row >= ridge;
          glyph = solid ? '▓' : '·';
          if (row === Math.min(1, imageHeight - 1) && col === imageWidth - 2) glyph = '●';
        } else if (post === 1) {
          const sourceRow = Math.round(
            (row * (portrait.length - 1)) / Math.max(1, imageHeight - 1),
          );
          const sourceCol = Math.round((col * 8) / Math.max(1, imageWidth - 1));
          const mark = portrait[sourceRow]?.[sourceCol] ?? ' ';
          if (mark !== ' ') {
            portraitShade = mark === 'H' ? 0.5 : mark === 'J' ? 0.36 : 0.22;
            glyph =
              mark === 'H'
                ? '▓'
                : mark === 'J'
                  ? '▒'
                  : mark === 'E'
                    ? phase > 2.8 && phase < 3.05
                      ? '−'
                      : '•'
                    : mark === 'N'
                      ? '╵'
                      : '';
          }
        } else {
          const distance =
            Math.abs(col - (imageWidth - 1) / 2) + Math.abs(row - (imageHeight - 1) / 2);
          solid = distance <= Math.min(imageWidth, imageHeight) * 0.52;
          glyph = solid ? ((col + row + Math.floor(phase)) % 2 === 0 ? '◇' : '+') : '·';
        }
        draw(
          imageX + col,
          postY + row,
          glyph,
          tint,
          post === 1 ? portraitShade : solid ? 0.7 : 0.12,
          tint,
        );
      }
    }
    solidText(textX, postY, fitting(SECTION_LABELS[post] ?? [], textWidth), tint);
    if (postHeight >= 5)
      text(textX, postY + 1, ['ON LOCATION', 'IN PROFILE', 'IN THE MAKING'][post] ?? '', textWidth);
    for (let row = postHeight >= 5 ? 2 : 1; row < postHeight - 1; row++) {
      const length = Math.max(1, textWidth - Math.floor(hash(row, post, 28) * 3));
      for (let col = 0; col < length; col++) {
        // Word gaps stay open, so a column reads as set type and not as a filled bar.
        if (hash(col, row + post * 7, 29) < 0.17) continue;
        const sort = TYPE_SORTS[Math.floor(hash(col, row + post * 7, 30) * TYPE_SORTS.length)];
        draw(textX + col, postY + row, sort ?? 'e', ink, paperShade, ink, 0.62);
      }
    }
    // A one-row post has no spare row: a rule there would print over its image and label.
    if (post < 2 && postHeight > 1)
      for (let col = 1; col < width - 1; col++)
        draw(x + col, postY + postHeight - 1, '─', ink, 0, ink, 0.4);
  }
  // The paper has no frame. It frays from the last thing printed, and how far out the crumbs start
  // wanders along each edge, so they scatter and never line up into a dotted border.
  const printedTop = y + (spacious ? 1 : titleRow);
  const printedBottom = y + contentTop + 3 * postHeight - 2;
  const printedLeft = x + 1;
  const printedRight = x + width - 2;
  for (let row = printedTop - 5; row <= printedBottom + 5; row++) {
    for (let col = printedLeft - 5; col <= printedRight + 5; col++) {
      const reach = Math.max(
        printedLeft - col,
        col - printedRight,
        printedTop - row,
        row - printedBottom,
      );
      if (reach <= 0) continue;
      const along = col >= printedLeft && col <= printedRight ? col : row + 200;
      const drift = reach - Math.floor(hash(along, 0, 94) * 3);
      if (drift < 1 || hash(col, row, 91) >= 0.3 / drift) continue;
      const crumb = PAPER_CRUMBS[Math.floor(hash(col, row, 92) * PAPER_CRUMBS.length)] ?? '.';
      draw(col, row, crumb, ink, 0, ink, 0.6 - reach * 0.09);
    }
  }
  // A mug in the open corner above the memo. Its steam may run out of room at the top.
  const mugLeft = x + width + 2;
  const mugTop = ny - MUG.length - 3;
  if (!stacked && mugTop >= top && mugLeft + 8 <= scene.cols) {
    MUG.forEach((line, row) => {
      [...line].forEach((mark, col) => {
        const left = mugLeft + col;
        const down = mugTop + row;
        if (mark === 'H') {
          draw(left, down, MUG_HANDLE[`${row},${col}`] ?? '│', ochre, 0, ochre, 0.9);
        } else if (mark === 'C') {
          draw(left, down, '', ink, 0.55, palette.colours[7] ?? ink, 0.9);
        } else if (mark === 'S') {
          draw(left, down, '', ink, 0.42, palette.colours[1] ?? ink, 0.9);
        } else if (mark === 'B') {
          const grain = MUG_GRAIN[Math.floor(hash(left, down, 93) * MUG_GRAIN.length)];
          draw(left, down, grain ?? '8', palette.ink, 0.75, ochre, 0.9);
        }
      });
    });
    for (let wisp = 0; wisp < 3; wisp++) {
      for (let rise = 1; rise <= 5; rise++) {
        const sway = Math.sin(step * 0.09 + wisp * 2.1 + rise * 0.75);
        const glyph = rise > 3 ? "'" : sway > 0 ? ')' : '(';
        const colour = palette.colours[1] ?? ink;
        draw(
          mugLeft + 1 + wisp * 2 + Math.round(sway),
          mugTop - rise,
          glyph,
          colour,
          0,
          colour,
          0.85 - rise * 0.12,
        );
      }
    }
  }
  for (let row = 0; row < noteHeight; row++) {
    for (let col = 0; col < noteWidth; col++) draw(nx + col, ny + row, '', ink, noteShade);
  }
  solidText(nx + 1, ny + 1, fitting(['memo'], noteWidth - 2), blue);
  draw(nx + noteWidth - 1, ny, '◢', ink, 0.4);
  const lineWidth = noteWidth - 2;
  const writingLines = Math.max(1, Math.ceil((noteHeight - 4) / 2));
  const lineDuration = lineWidth * 4 + 8;
  const cycleLength = writingLines * lineDuration + STEP_HZ * 4;
  const cycle = Math.floor((step + 12) / cycleLength);
  const time = mod(step + 12, cycleLength);
  const line = Math.min(writingLines - 1, Math.floor(time / lineDuration));
  const lineProgress = Math.min(lineWidth, Math.floor(mod(time, lineDuration) / 4));
  const resting = time >= writingLines * lineDuration;
  const written = resting ? writingLines * lineWidth : line * lineWidth + lineProgress;
  for (let index = 0; index < written; index++) {
    const glyph = ['~', '∿', '⌁', '—'][Math.floor(hash(index, cycle, 81) * 4)] ?? '~';
    draw(
      nx + 1 + (index % lineWidth),
      ny + 3 + Math.floor(index / lineWidth) * 2,
      glyph,
      ink,
      noteShade,
    );
  }
  const tip = Math.min(lineWidth - 1, lineProgress);
  const px = Math.min(scene.cols - 4, resting ? nx + noteWidth : nx + 1 + tip);
  const py = resting ? ny + noteHeight - 2 : ny + 3 + line * 2;
  draw(px, py, '◆', spot, 0.65);
  for (let part = 1; part <= 5; part++) {
    draw(px + Math.floor((part + 1) / 2), py - part, part === 5 ? '╮' : '╱', palette.ink, 0.75);
  }
  // The plane flies over everything else on the desk; only its faint trail stays underneath.
  const behind: typeof draw = (col, row, ...rest) => {
    if (!cells.has(row * scene.cols + col)) draw(col, row, ...rest);
  };
  if (!stacked) {
    const time = mod(step + PLANE_START, PLANE_CYCLE);
    const at = (t: number) => ({
      col: Math.round(scene.cols * (0.6 + 0.42 * t)),
      row: Math.round(scene.rows * (1 - t) + Math.sin(t * Math.PI * 3) * 1.5),
    });
    if (time < PLANE_FLIGHT) {
      const t = time / PLANE_FLIGHT;
      const pale = palette.colours[3] ?? ink;
      const dark = palette.colours[2] ?? ink;
      for (let dot = 1; dot <= 6; dot++) {
        const trail = at(t - 0.05 - dot * 0.035);
        behind(trail.col - 4, trail.row + 3, '.', ink, 0, ink, 0.55 - dot * 0.07);
      }
      const nose = at(t);
      for (const [dx, dy] of PLANE_BODY) draw(nose.col + dx, nose.row + dy, '/', ink, 0.55, pale);
      for (const [dx, dy] of PLANE_FOLD) draw(nose.col + dx, nose.row + dy, '\\', ink, 0.5, dark);
    }
  }
  return [...cells.values()];
}

function emitters(scene: Scene, palette: FieldPalette, step: number): Emitter[] {
  const out: Emitter[] = [];
  const gridRadius = Math.min(scene.cols, scene.rows);
  for (const spec of scene.specs) {
    if (spec.kind === 'koi') {
      const orbit = orbitFor(scene);
      const { cells } = koiField(spec, scene, step);
      const cx = Math.round(orbit.x);
      const cy = Math.round(orbit.y);
      const sampleAt = (dx: number, dy: number) => cells.get((cy + dy) * scene.cols + (cx + dx));
      out.push({
        seed: spec.seed,
        tier: spec.tier,
        x: cx,
        y: cy,
        rx: Math.ceil(orbit.rx) + 8,
        ry: Math.ceil(orbit.ry) + 8,
        colours: palette.colours,
        pick: [0],
        density: (dx, dy) => sampleAt(dx, dy)?.density ?? -1,
        appearance: (dx, dy, density, col, row) => {
          const sample = sampleAt(dx, dy);
          return sample ? koiCell(spec, sample, density, col, row, palette) : null;
        },
      });
    } else if (spec.kind === 'comet') {
      const head = cometHead(spec, scene, step);
      const reach = spec.len + 4;
      out.push({
        seed: spec.seed,
        tier: spec.tier,
        x: head.x,
        y: head.y,
        rx: reach,
        ry: reach,
        colours: palette.colours,
        pick: [0, 1, 2],
        lime: spec.lime,
        foreground: true,
        density: (dx, dy) => cometDensity(spec, head, head.x + dx, head.y + dy),
      });
    } else if (spec.kind === 'station') {
      const sprite =
        scene.cols < 24
          ? ['   B   ', 'PP-C-PP', 'PP C PP']
          : [
              '     B     ',
              '     |     ',
              'PPP CCC PPP',
              'PPP-WCW-PPP',
              'PPP CCC PPP',
              '     D     ',
            ];
      const w = sprite[0]?.length ?? 0;
      const h = sprite.length;
      const markAt = (dx: number, dy: number) =>
        sprite[dy + Math.floor(h / 2)]?.[dx + Math.floor(w / 2)] ?? ' ';
      const rx = Math.floor(w / 2);
      const ry = Math.floor(h / 2);
      const centreY = clamp(
        Math.round(scene.rows * spec.fy),
        ry + 1,
        Math.max(ry + 1, scene.rows - ry - 1),
      );
      const shift = [0, 1, 0, -1][Math.floor(mod(step, STEP_HZ * 4) / STEP_HZ)] ?? 0;
      const rise = mod(step, STEP_HZ * 3) < STEP_HZ * 1.5 ? 0 : 1;
      const centreX = clamp(
        Math.round(scene.cols * spec.fx),
        rx + 1,
        Math.max(rx + 1, scene.cols - rx - 2),
      );
      const pulsePhase = (mod(step, STEP_HZ * 6) / (STEP_HZ * 6)) * Math.PI * 2;
      const glyphShift = Math.floor(step / (STEP_HZ * 0.75));
      // A short flash once every four seconds, like a navigation light.
      const beaconOn = mod(step, STEP_HZ * 4) < STEP_HZ * 0.6;
      out.push({
        seed: spec.seed,
        tier: spec.tier,
        x: clamp(centreX + shift, rx, Math.max(rx, scene.cols - rx - 1)),
        y: Math.max(ry, centreY - rise),
        rx,
        ry,
        colours: palette.colours,
        pick: [1],
        density: (dx, dy) => (markAt(dx, dy) === ' ' ? -1 : 1),
        appearance: (dx, dy, _density, col, row) => {
          const mark = markAt(dx, dy);
          // Struts are thin lines, so the wings and mast read as joined by something slight.
          if (mark === '|' || mark === '-') {
            return {
              cell: {
                col,
                row,
                glyph: mark === '|' ? '│' : '─',
                color: palette.colours[1] ?? '',
                fill: null,
                fillAlpha: 1,
                alpha: 1,
              },
              cellAlpha: 0.9,
            };
          }
          const grain = glyphFrom(DENSE, dx + glyphShift, dy, spec.seed, 2);
          // The hull is lit from the upper left, so it reads as a solid module.
          const lit = clamp(0.78 - 0.1 * (dx + dy), 0.55, 0.95);
          const looks: Record<string, { glyph: string; fill: number; fillAlpha: number }> = {
            P: {
              glyph: '=',
              fill: 6,
              fillAlpha: 0.6 + 0.15 * Math.sin(dx * 0.65 - pulsePhase),
            },
            W: { glyph: 'o', fill: 4, fillAlpha: 0.9 },
            B: { glyph: '*', fill: 4, fillAlpha: beaconOn ? 0.95 : 0.25 },
            D: { glyph: grain, fill: 2, fillAlpha: 0.8 },
          };
          const look = looks[mark] ?? { glyph: grain, fill: 1, fillAlpha: lit };
          return {
            cell: {
              col,
              row,
              glyph: look.glyph,
              color: palette.ink,
              fill: palette.colours[look.fill] ?? '',
              fillAlpha: look.fillAlpha,
              alpha: 1,
            },
            cellAlpha: 0.9,
          };
        },
      });
    } else if (spec.kind === 'planet') {
      const radius = spec.radius * Math.min(1, gridRadius / 24);
      const x = Math.round(scene.cols * spec.fx);
      const y = Math.round(scene.rows * spec.fy);
      // Lit from the middle of the screen, so the side a corner planet shows is its bright side.
      const sunX = Math.sign(0.5 - spec.fx);
      const sunY = Math.sign(0.5 - spec.fy);
      const sunLength = Math.hypot(sunX, sunY, 1);
      const lightAt = (nx: number, ny: number, nz: number) =>
        Math.max(0, (nx * sunX + ny * sunY + nz) / sunLength);
      const glowWidth = Math.max(1.5, radius * 0.28);
      const ringAt = (dx: number, dy: number) => {
        if (!spec.ringed) return null;
        const u = dx * Math.cos(RING_TILT) + dy * Math.sin(RING_TILT);
        const v = (-dx * Math.sin(RING_TILT) + dy * Math.cos(RING_TILT)) / RING_SQUASH;
        const reach = Math.hypot(u, v) / radius;
        if (reach < RING_INNER || reach > RING_OUTER) return null;
        return { inFront: v > 0, across: (reach - RING_INNER) / (RING_OUTER - RING_INNER), u, v };
      };
      const reach = Math.ceil(radius * (spec.ringed ? RING_OUTER : 1) + glowWidth);
      const phase = (mod(step, STEP_HZ * 24) / (STEP_HZ * 24)) * Math.PI * 2;
      out.push({
        seed: spec.seed,
        tier: spec.tier,
        x,
        y,
        rx: reach,
        ry: reach,
        colours: palette.colours,
        pick: [spec.hue],
        density: (dx, dy) => {
          const distance = Math.hypot(dx, dy);
          const ring = ringAt(dx, dy);
          if (distance <= radius) return ring?.inFront ? 0.95 : 0.9;
          if (ring) return 0.95;
          return distance <= radius + glowWidth ? 0.6 : -1;
        },
        appearance: (dx, dy, _density, col, row) => {
          const distance = Math.hypot(dx, dy);
          const hue = palette.colours[spec.hue] ?? '';
          const ring = ringAt(dx, dy);
          if (ring && (distance > radius || ring.inFront)) {
            // Bright inner bands and a dimmer outer one, with a darker lane between them.
            const band = ring.across < 0.4 ? 0.57 : ring.across < 0.62 ? 0.2 : 0.4;
            const angle = mod(Math.atan2(ring.v, ring.u) + phase, Math.PI * 2);
            return {
              cell: {
                col,
                row,
                glyph: glyphFrom(
                  DENSE,
                  Math.floor(angle * radius),
                  Math.floor(ring.across * 5),
                  spec.seed,
                  4,
                ),
                color: palette.ink,
                // Warm and quieter than the planet, so the ring never outweighs its own body.
                fill: palette.colours[5] ?? '',
                fillAlpha: band,
                alpha: 1,
              },
              cellAlpha: PLANET_ALPHA,
            };
          }
          if (distance > radius) {
            // A thin atmosphere, strongest on the lit side.
            const outward = 1 - (distance - radius) / glowWidth;
            const facing = lightAt(dx / distance, dy / distance, 0);
            const alpha = 0.3 * outward * (0.25 + 0.75 * facing);
            if (alpha < 0.02) return null;
            return {
              cell: { col, row, glyph: '', color: hue, fill: hue, fillAlpha: 1, alpha },
              cellAlpha: alpha,
            };
          }
          const nx = dx / radius;
          const ny = dy / radius;
          const light = lightAt(nx, ny, Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny)));
          const longitude = Math.asin(
            clamp(dx / Math.sqrt(Math.max(0.01, radius * radius - dy * dy)), -1, 1),
          );
          const patch = spec.ringed
            ? // Bands along the ring's tilt, wavering as the planet turns.
              Math.sin(
                (ny * Math.cos(RING_TILT) - nx * Math.sin(RING_TILT)) * 8 +
                  0.9 * Math.sin(longitude * 2 + phase),
              )
            : Math.sin((longitude + phase) * 3 + ny * 4 + spec.seed);
          const surface = patch > 0.6 ? 1 : patch > -0.3 ? 0.8 : 0.6;
          return {
            cell: {
              col,
              row,
              glyph: glyphFrom(
                DENSE,
                Math.floor(mod(longitude + phase, Math.PI * 2) * radius),
                Math.round(ny * radius),
                spec.seed,
                2,
              ),
              color: palette.ink,
              fill: hue,
              fillAlpha: clamp(surface * (0.3 + 0.85 * light), 0.2, 0.98),
              alpha: 1,
            },
            cellAlpha: PLANET_ALPHA,
          };
        },
      });
    } else if (spec.kind === 'galaxy') {
      const g = {
        x: scene.cols * spec.fx,
        y: scene.rows * spec.fy,
        radius: clamp(
          Math.round(scene.cols * 0.3),
          10,
          Math.max(10, Math.floor(gridRadius * 0.45)),
        ),
        rotation: spec.rotation,
      };
      const stars: Emitter = {
        seed: spec.seed,
        tier: spec.tier,
        x: g.x,
        y: g.y,
        rx: g.radius + 1,
        ry: g.radius + 1,
        colours: palette.colours,
        pick: [4],
        density: (dx, dy) => galaxyDensity(g, g.x + dx, g.y + dy, step),
        colourAt: (dx, dy) => {
          // A warm core that shifts through rose to blue and violet arms.
          const { r, rr } = galaxyFrame(g, g.x + dx, g.y + dy);
          return r < 3.4 ? 4 : rr < 0.4 ? 5 : rr < 0.7 ? 6 : 7;
        },
      };
      const reach = Math.ceil(g.radius * HAZE_REACH);
      out.push({
        ...stars,
        rx: reach,
        ry: reach,
        density: (dx, dy) => {
          const star = stars.density(dx, dy);
          if (star >= 0) return star;
          const haze = galaxyHaze(g, g.x + dx, g.y + dy, step);
          return haze.strength >= HAZE_MIN ? HAZE_PRIORITY : -1;
        },
        appearance: (dx, dy, density, col, row) => {
          const entry = density >= 0 ? cellFor(stars, density, dx, dy, col, row, palette) : null;
          // The solid core and the inner arms already fill their cell.
          if (entry?.cell.fill) return entry;
          const haze = galaxyHaze(g, g.x + dx, g.y + dy, step);
          if (haze.strength < HAZE_MIN) return entry;
          // A stable jitter frays the borders between hues, so they do not read as hard rings.
          const jitter = (hash(col, row, spec.seed + 13) - 0.5) * 0.18;
          const tint =
            (haze.bulge + jitter > 0.25
              ? palette.colours[haze.bulge + jitter > 0.6 ? 4 : 5]
              : haze.knot + jitter > 0.62
                ? palette.gas[1]
                : palette.gas[haze.rr + jitter > 0.85 ? 2 : 0]) ?? palette.gas[0];
          // Eased so the thin outer gas still registers on a dark page.
          const alpha = HAZE_MAX * Math.min(1, haze.strength) ** 0.6;
          // Stars keep the gas behind them, so an arm reads as lit gas, not holes in it.
          if (entry) {
            entry.cell.fill = tint;
            entry.cell.fillAlpha = alpha / entry.cellAlpha;
            return entry;
          }
          return {
            cell: { col, row, glyph: '', color: tint, fill: tint, fillAlpha: 1, alpha },
            cellAlpha: alpha,
          };
        },
      });
    } else if (spec.kind === 'gas') {
      const g = {
        x: scene.cols * spec.fx,
        y: scene.rows * spec.fy,
        radius: Math.round(clamp(Math.round(scene.cols * 0.24), 8, 13) * (spec.scale ?? 1)),
      };
      out.push({
        seed: spec.seed,
        tier: spec.tier,
        x: g.x,
        y: g.y,
        rx: g.radius,
        ry: g.radius,
        colours: palette.gas,
        pick: [spec.hues[0]],
        tint: true,
        tintMax: 0.34,
        density: (dx, dy) => gasDensity(g, g.x + dx, g.y + dy, spec.seed),
        colourAt: (dx, dy) => {
          // The cloud shades from one hue into another across its width.
          const shade = dx / g.radius + 0.25 * Math.sin(dy * 0.5 + spec.seed);
          return shade < 0 ? spec.hues[0] : spec.hues[1];
        },
      });
    }
  }
  return out;
}

function glyphFrom(set: string[], col: number, row: number, seed: number, salt: number): string {
  return set[Math.floor(hash(col, row, seed + salt) * set.length)] ?? '';
}

/** True if one of the eight neighbours of a feathered cell is part of the solid body. */
function touchesBody(e: Emitter, dx: number, dy: number): boolean {
  for (let i = -1; i <= 1; i++) {
    for (let j = -1; j <= 1; j++) {
      if ((i || j) && e.density(dx + i, dy + j) > 0.55) return true;
    }
  }
  return false;
}

/** The cell for one density sample, or null for empty space. */
function cellFor(
  e: Emitter,
  density: number,
  dx: number,
  dy: number,
  col: number,
  row: number,
  palette: FieldPalette,
): { cell: FieldCell; cellAlpha: number } | null {
  if (e.appearance) return e.appearance(dx, dy, density, col, row);
  const colourIndex = () =>
    e.colourAt
      ? e.colourAt(dx, dy)
      : (e.pick[Math.floor(hash(col, row, e.seed + 1) * e.pick.length)] ?? 0);
  const colour = (index: number) => e.colours[index] ?? e.colours[0] ?? '';
  if (e.tint) {
    // A soft cloud: alpha follows the density, so it is strongest at the centre and fades out.
    if (density < 0.04) return null;
    const alpha = clamp((e.tintMax ?? 0.1) * density, 0.004, e.tintMax ?? 0.1);
    const tint = colour(colourIndex());
    return {
      cell: { col, row, glyph: '', color: tint, fill: tint, fillAlpha: 1, alpha },
      cellAlpha: alpha,
    };
  }
  if (density > 0.55) {
    // A comet head core takes the lime accent, on comets only.
    const lime = e.lime && density > 0.8 ? palette.accent : null;
    const fill = lime ?? colour(colourIndex());
    return {
      cell: {
        col,
        row,
        glyph: glyphFrom(DENSE, col, row, e.seed, 2),
        color: palette.ink,
        fill,
        fillAlpha: 0.92,
        alpha: 1,
      },
      cellAlpha: 1,
    };
  }
  if (e.dither) {
    // Feathered edges: nothing outside the feather, and a stable pattern of dropouts inside it.
    if (density <= 0 || hash(col, row, e.seed + 11) > density * 1.6) return null;
  }
  if (density > 0.22) {
    return {
      cell: {
        col,
        row,
        glyph: glyphFrom(MID, col, row, e.seed, 3),
        color: colour(colourIndex()),
        fill: null,
        fillAlpha: 1,
        alpha: 1,
      },
      cellAlpha: 0.95,
    };
  }
  if (density > 0.06) {
    return {
      cell: {
        col,
        row,
        glyph: glyphFrom(SPARSE, col, row, e.seed, 5),
        color: colour(colourIndex()),
        fill: null,
        fillAlpha: 1,
        alpha: 1,
      },
      cellAlpha: 0.6,
    };
  }
  // Dissolve: a few dim specks just outside the outline.
  if (density > -0.3 && hash(col, row, e.seed + 7) < 0.1) {
    return {
      cell: {
        col,
        row,
        glyph: glyphFrom(SPECK, col, row, e.seed, 8),
        color: colour(colourIndex()),
        fill: null,
        fillAlpha: 1,
        alpha: 1,
      },
      cellAlpha: 0.35,
    };
  }
  return null;
}

/**
 * Cells that sit under page text. A cell is ghosted if its square, grown by the rect's margin,
 * touches a text rect. Ghosted cells are drawn at DIM_ALPHA, so text always has a dim background.
 */
export function buildGhostMask(rects: readonly Rect[], cols: number, rows: number): Uint8Array {
  const mask = new Uint8Array(cols * rows);
  for (const rect of rects) {
    const margin = rect.margin ?? PITCH;
    const c0 = Math.max(0, Math.floor((rect.left - margin) / PITCH));
    const c1 = Math.min(cols - 1, Math.floor((rect.right + margin) / PITCH));
    const r0 = Math.max(0, Math.floor((rect.top - margin) / PITCH));
    const r1 = Math.min(rows - 1, Math.floor((rect.bottom + margin) / PITCH));
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) mask[row * cols + col] = 1;
    }
  }
  return mask;
}

export interface FrameOptions {
  /** Cells under page text, from buildGhostMask. */
  ghost?: Uint8Array | null;
  /** Tier multipliers; defaults to fully visible. */
  levels?: Levels;
}

/** Every lit cell for a step. Overlaps keep the denser cell; stars fill only empty cells. */
export function frameCells(
  scene: Scene,
  palette: FieldPalette,
  step: number,
  options: FrameOptions = {},
): FieldCell[] {
  const levels = options.levels ?? { full: 1, sparse: 1 };
  const ghost = options.ghost ?? null;
  const cells = new Map<number, { cell: FieldCell; density: number }>();
  const put = (
    entry: { cell: FieldCell; cellAlpha: number } | null,
    density: number,
    tier: 0 | 1,
    foreground = false,
  ) => {
    if (!entry) return;
    const { cell, cellAlpha } = entry;
    const level = tier === 0 ? levels.full : levels.sparse;
    // A creature at zero level is not drawn at all.
    if (level <= 0) return;
    const key = cell.row * scene.cols + cell.col;
    const existing = cells.get(key);
    if (existing && !foreground && existing.density >= density) return;
    const ghosted = ghost?.[key] === 1;
    cell.alpha = cellAlpha * (ghosted ? Math.min(DIM_ALPHA, level) : level);
    if (existing?.cell.glyph === STAR && cell.glyph === '' && cell.fill) {
      // Gas is thin: a star behind it still shines through, over the gas's colour.
      cell.fillAlpha = Math.min(1, cell.alpha / Math.max(existing.cell.alpha, 1e-6));
      cell.alpha = existing.cell.alpha;
      cell.glyph = STAR;
      cell.color = existing.cell.color;
    }
    if (foreground && !cell.fill && existing?.cell.fill) {
      // A comet's tail crosses a planet as glyphs on its surface, not as a dark hole through it.
      cell.fill = existing.cell.fill;
      cell.fillAlpha = Math.min(
        1,
        (existing.cell.alpha * existing.cell.fillAlpha) / Math.max(cell.alpha, 1e-6),
      );
    }
    cells.set(key, { cell, density });
  };
  if (scene.theme === 'editorial') {
    for (const cell of editorialCells(scene, palette, step)) {
      put({ cell, cellAlpha: cell.alpha }, 1, 0);
    }
  }
  if (scene.theme === 'space') {
    for (let row = 0; row < scene.rows; row++) {
      for (let col = 0; col < scene.cols; col++) {
        const star = hash(col, row, 777);
        if (star < STAR_SHARE) {
          // A third of the stars are bright, the rest fainter, so the sky has some depth.
          const bright = star < STAR_SHARE / 3;
          put(
            {
              cell: {
                col,
                row,
                glyph: STAR,
                color: palette.colours[bright ? 0 : 3] ?? '',
                fill: null,
                fillAlpha: 1,
                alpha: 1,
              },
              cellAlpha: bright ? 0.9 : 0.7,
            },
            -1,
            0,
          );
        }
      }
    }
  }
  if (scene.theme === 'zen') {
    // Pads float above the koi, including their feathered rims.
    for (const pad of padCells(scene.cols, scene.rows)) {
      if (pad.col >= scene.cols || pad.row >= scene.rows) continue;
      put(padCell(pad.mark, pad.col, pad.row, palette), Number.POSITIVE_INFINITY, 0);
    }
  }
  // Foreground emitters go last, so they find what they cover already in place.
  const ordered = emitters(scene, palette, step).sort(
    (a, b) => Number(a.foreground ?? false) - Number(b.foreground ?? false),
  );
  for (const e of ordered) {
    const x0 = Math.max(0, Math.floor(e.x - e.rx));
    const x1 = Math.min(scene.cols - 1, Math.ceil(e.x + e.rx));
    const y0 = Math.max(0, Math.floor(e.y - e.ry));
    const y1 = Math.min(scene.rows - 1, Math.ceil(e.y + e.ry));
    for (let row = y0; row <= y1; row++) {
      for (let col = x0; col <= x1; col++) {
        const dx = col - e.x;
        const dy = row - e.y;
        const density = e.density(dx, dy);
        if (density <= -0.3) continue;
        // A feathered cell must touch the body, so no stray fragments float free of it.
        if (e.dither && density < 0.55 && !touchesBody(e, dx, dy)) continue;
        put(
          cellFor(e, density, dx, dy, col, row, palette),
          // A stable jitter frays the seam where two clouds meet, so they blend into one another.
          e.tint ? cloudPriority(density + (hash(col, row, 991) - 0.5) * 0.25) : density,
          e.tier,
          e.foreground,
        );
      }
    }
  }
  return [...cells.values()].map((entry) => entry.cell);
}

/**
 * The one koi orbit for a visible area. Its size comes only from that area, never from what a page
 * contains, so the fish keep the same path on every page and as content loads. Only a resize or a
 * sidebar collapse changes it.
 */
export function fixedOrbit(centre: { x: number; y: number }, cols: number, rows: number): Focus {
  return { x: centre.x, y: centre.y, rx: cols * 0.4, ry: rows * 0.33 };
}

// ---------------------------------------------------------------------------------------------
// Lily pads (Zen only)
// ---------------------------------------------------------------------------------------------

/**
 * Hand-drawn pad sprites. Legend: # solid cell, v lighter vein or highlight, o translucent mid-tone,
 * . glyph only at the rim, , a faint speck, F coral and f cream (flower), space empty. Every pad has
 * a V notch from its centre to the rim, in a few sizes and directions. Sprites have an odd width and
 * height, so the centre cell is exact.
 */
export const PADS: Readonly<Record<string, readonly string[]>> = {
  PAD7_R: [',.mmm. ', '.o##vo.', 'm#v##  ', 'mvv    ', 'm#v##  ', '.o###o.', ' .mmm. '],
  PAD7_D: [' .mmm. ', '.o#v#o.', 'm#vvv#m', 'm## ##m', 'mv# ##m', '.o   o.', ' .   .,'],
  PAD7_L: [' .mmm.,', '.ov##o.', '  ##v#m', '    vvm', '  ##v#m', '.o###o.', ' .mmm. '],
  PAD7_U: [',.   . ', '.o   o.', 'mv# ##m', 'm## ##m', 'm#vvv#m', '.o#v#o.', ' .mmm. '],
  PAD7_DIAG: [' .mmm. ', '.o#v#o.', 'm#v###m', 'mv#  #m', 'm##   m', '.o##  .', ',.mm   '],
  PAD5_R: [' .m. ', 'm#v  ', 'mv   ', 'm#v  ', ' .m. '],
  PAD5_D: [' .m. ', 'm#v#m', 'mv vm', '.o o.', '.   .'],
  PAD5_L: [',.m. ', '  v#m', '   vm', '  v#m', ' .m. '],
  PAD5_U: ['.   .', '.o o.', 'mv vm', 'm#v#m', ' .m.,'],
};

/** Pads with a flower on them. They have no notch; the flower sits at the centre. */
export const FLOWER_PADS: Readonly<Record<string, readonly string[]>> = {
  FLOWER9: [
    '  .mmm.  ',
    ' .o###o. ',
    '.o##v##o.',
    'm###F###m',
    'm##FfF##m',
    'm###F###m',
    '.o##v##o.',
    ' .o###o. ',
    ' ,.mmm.  ',
  ],
  FLOWER7: [' .mmm. ', '.o#v#o.', 'm##F##m', 'm#FfF#m', 'm##F##m', '.o#v#o.', ',.mmm. '],
  FLOWER5: [' .m. ', 'm#F#m', 'mFfFm', 'mvFvm', ' .m.,'],
};

interface PadPlacement {
  overflow?: boolean;
  sprite: string;
  /** Centre of the pad as a fraction of the layer, so it follows the area as it resizes. */
  fx: number;
  fy: number;
}

/**
 * Where the pads sit: fixed fractions of the visible area, never anything about the page. Clusters
 * go to the corners, outside the koi path, so the middle stays open. Phones and short windows get
 * two small pads so the fish stay the heroes.
 */
export function padPlacements(cols: number, rows: number): PadPlacement[] {
  if (cols < 24 || rows < 24) {
    return [
      { sprite: 'PAD5_D', fx: 0.15, fy: 0.16 },
      { sprite: 'FLOWER5', fx: 0.86, fy: 0.88 },
    ];
  }
  return [
    // Centre edge pads extend beyond the pond boundary.
    { sprite: 'PAD5_R', fx: 0.44, fy: 0.03, overflow: true },
    { sprite: 'PAD5_D', fx: 0.57, fy: 0.1, overflow: true },
    { sprite: 'FLOWER9', fx: 0.44, fy: 1, overflow: true },
    { sprite: 'PAD5_U', fx: 0.57, fy: 1, overflow: true },
    // Top left corner
    { sprite: 'FLOWER9', fx: 0.12, fy: 0.16 },
    { sprite: 'PAD5_R', fx: 0.24, fy: 0.12 },
    { sprite: 'PAD5_D', fx: 0.08, fy: 0.34 },
    // Top right corner
    { sprite: 'FLOWER5', fx: 0.93, fy: 0.2 },
    { sprite: 'PAD7_U', fx: 0.83, fy: 0.13 },
    // Bottom left corner
    { sprite: 'PAD7_DIAG', fx: 0.07, fy: 0.8 },
    // Bottom right corner
    { sprite: 'FLOWER9', fx: 0.89, fy: 0.87 },
  ];
}

function spriteFor(name: string): readonly string[] {
  return PADS[name] ?? FLOWER_PADS[name] ?? [];
}

interface PadCell {
  col: number;
  row: number;
  mark: string;
}

/** Corner pads remain inset; overflowing edge pads are clipped to the grid. */
export function padCells(cols: number, rows: number): PadCell[] {
  const out: PadCell[] = [];
  for (const place of padPlacements(cols, rows)) {
    const sprite = spriteFor(place.sprite);
    const h = sprite.length;
    const w = sprite[0]?.length ?? 0;
    const col0 = clamp(Math.round(place.fx * cols - w / 2), 0, Math.max(0, cols - w));
    const desiredRow = Math.round(place.fy * rows - h / 2);
    const row0 = place.overflow ? desiredRow : clamp(desiredRow, 3, Math.max(3, rows - h - 2));
    sprite.forEach((line, r) => {
      [...line].forEach((mark, c) => {
        const col = col0 + c;
        const row = row0 + r;
        if (mark !== ' ' && col >= 0 && col < cols && row >= 0 && row < rows) {
          out.push({ col, row, mark });
        }
      });
    });
  }
  return out;
}

/** The cell for one pad mark, in the koi's cell language. */
function padCell(
  mark: string,
  col: number,
  row: number,
  palette: FieldPalette,
): { cell: FieldCell; cellAlpha: number } | null {
  const [sage, moss, light] = palette.pads;
  const colour = (index: number) => palette.colours[index] ?? palette.colours[0] ?? '';
  const glyph = (set: string[], salt: number) => glyphFrom(set, col, row, 91, salt);
  const solid = (fill: string, cellAlpha = 1) => ({
    cell: {
      col,
      row,
      glyph: glyph(DENSE, 2),
      color: palette.ink,
      fill,
      fillAlpha: 0.92,
      alpha: 1,
    },
    cellAlpha,
  });
  if (mark === '#') return solid(sage);
  if (mark === 'v') return solid(light, 0.95);
  if (mark === 'm') return solid(moss);
  if (mark === 'F') return solid(colour(0), 0.65);
  if (mark === 'f') return solid(colour(1), 0.7);
  const faint = (
    set: string[],
    salt: number,
    tone: string,
    fill: string | null,
    fa: number,
    a: number,
  ) => ({
    cell: { col, row, glyph: glyph(set, salt), color: tone, fill, fillAlpha: fa, alpha: 1 },
    cellAlpha: a,
  });
  if (mark === 'o') return faint(MID, 3, light, moss, 0.6, 0.95);
  if (mark === '.') return faint(SPARSE, 5, sage, null, 1, 0.65);
  if (mark === ',') return faint(SPECK, 8, sage, null, 1, 0.4);
  return null;
}

/** Page text only matters while the field is, or is becoming, prominent. A dimmed field draws every
 * cell at the dim level whatever sits above it, so measuring the page would cost for nothing. */
export function shouldMeasure(target: number, presence: number): boolean {
  return target > 0 || presence > 0;
}

/** Whether a box (in px from the top of the viewport) is near enough to the screen to matter. */
export function nearView(top: number, bottom: number, height: number, pad = PITCH * 3): boolean {
  return bottom >= -pad && top <= height + pad;
}
