/**
 * Pure model for the pixel creature field. A scene is a set of creature specs on the 28px grid.
 * `frameCells` says which cells are lit at a step, with glyph, fill and alpha. The canvas component
 * paints the result and measures the page text; this file has no DOM dependency.
 *
 * Zen has two koi circling on one shared elliptical orbit, bent along the path. Editorial
 * has an unframed newspaper with changing posts, a note being written, a steaming mug and a paper
 * plane. Dream girl is one ASCII portrait with flowing hair and a few drifting sparkles. Space has comets (one with a lime head), a tilted spiral galaxy in its own gas, soft coloured gas
 * clouds and stars.
 */

import {
  PORTRAIT_HAIR,
  PORTRAIT_PALETTE,
  PORTRAIT_TIERS,
  type PortraitTier,
} from './portrait-data';

/**
 * The design grid: every creature is drawn to this 28px pitch, and the page grid in styles.css
 * (.pixel-field) uses the same number. Text keeps one design pitch of dimmed margin.
 */
export const BASE_PITCH = 28;
/** Cells per design cell along each axis. 2 makes one design cell four cells: same size, 2x detail. */
export const RES = 2;
/** Grid pitch in CSS px. */
export const PITCH = BASE_PITCH / RES;
/** Space between a filled cell and its neighbours, in CSS px. */
export const CELL_GAP = 3 / RES;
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

export type FieldTheme = 'zen' | 'editorial' | 'space' | 'dreamgirl';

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
  /** Margin of dimmed cells around the rect, in px. Text gets one design pitch unless it says otherwise. */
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

/** The Dream girl portrait. Its size and place come from the grid, so the spec carries no more. */
interface PortraitSpec {
  kind: 'portrait';
  tier: 0 | 1;
  seed: number;
}

export type Spec =
  | PortraitSpec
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
  /**
   * Cells per design cell along each axis. Every length below is written in design cells and is
   * multiplied by this, so a creature has the same size on screen at any value.
   */
  res: number;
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
/** Share of design cells that hold a background star (a cell holds 1/res^2 of that share). */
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
  res = RES,
}: {
  cols: number;
  rows: number;
  theme: FieldTheme;
  res?: number;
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
  } else if (theme === 'dreamgirl') {
    specs.push({ kind: 'portrait', tier: 0, seed: 90 });
  } else {
    specs.push({ kind: 'newspaper', tier: 0, seed: 80 });
    specs.push({ kind: 'note', tier: 0, seed: 81 });
  }
  return { theme, cols, rows, res, focus: null, specs };
}

// ---------------------------------------------------------------------------------------------
// The koi orbit
// ---------------------------------------------------------------------------------------------

/**
 * The orbit ellipse for a scene. Its centre is never moved: only the radii are limited, so the
 * ellipse stays inside the grid with room for the fish's width on every side.
 */
export function orbitFor(scene: Pick<Scene, 'cols' | 'rows' | 'focus' | 'res'>): Focus {
  const { cols, rows, res } = scene;
  const base = scene.focus ?? {
    x: (cols - 1) / 2,
    y: (rows - 1) / 2,
    rx: cols * 0.32,
    ry: rows * 0.32,
  };
  // The fish needs room either side of its centre line; a phone has little to spare.
  const side = Math.min(3 * res, cols * 0.15);
  const rx = clamp(base.rx, 3 * res, Math.max(3 * res, Math.min(base.x, cols - 1 - base.x) - side));
  const ry = clamp(
    base.ry,
    3 * res,
    Math.max(3 * res, Math.min(base.y, rows - 1 - base.y) - 3 * res),
  );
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
  scene: Pick<Scene, 'cols' | 'rows' | 'focus' | 'res'>,
  step: number,
): { cells: Map<number, KoiCell>; length: number } {
  const k = scene.res;
  const orbit = orbitFor(scene);
  const table = orbitTable(orbit.rx, orbit.ry);
  const length = clamp(table.total / 4, 9 * k, 26 * k);
  const widest = clamp(length * 0.14, 1.9 * k, 2.5 * k);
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
  // Samples are finer than a cell, so there are no gaps.
  const ds = 0.3 * Math.min(k, 1.5);
  for (let s = 0; s <= length; s += ds) {
    const u = s / length;
    const at = orbitAt(table, orbit, head - s / table.total);
    // The normal points to the outside of the orbit. Offsets toward the inside are limited by the
    // bend, so the body never folds back over itself on a tight turn.
    const nx = at.ty;
    const ny = -at.tx;
    const inner = Math.max(0.35 * k, at.bend - 0.8 * k);
    const place = (lateral: number, density: number, t: number) => {
      const offset = Math.max(lateral, -inner);
      put(at.x + nx * offset, at.y + ny * offset, density, u, t);
    };
    // The tail swishes: a lateral shift that grows toward the tip.
    const swish =
      u > 0.55 ? Math.sin(step * 0.3 + spec.seed) * 1.1 * k * ((u - 0.55) / 0.45) ** 1.5 : 0;
    let half: number;
    if (u < 0.16) half = widest * Math.sqrt(Math.max(0, 1 - ((0.16 - u) / 0.16) ** 2));
    else if (u < 0.62) half = widest * (1 - 0.78 * ((u - 0.16) / 0.46) ** 1.2);
    else half = widest * 0.22;
    half = Math.max(half, 0.32 * k);
    if (u <= 0.8) {
      for (let t = -half; t <= half; t += ds) {
        const density = 1.5 * (1 - Math.abs(t) / half);
        place(t + swish, density, t);
      }
    } else {
      // Forked tail: two lobes that spread away from the peduncle.
      const tau = (u - 0.8) / 0.2;
      const centre = (0.35 + 1.7 * tau) * k;
      const lobe = 0.6 * k * (1 - 0.35 * tau);
      for (const sign of [-1, 1]) {
        for (let t = centre - lobe; t <= centre + lobe; t += ds) {
          const density = 1.4 * (1 - Math.abs(t - centre) / lobe);
          place(sign * t + swish, density, sign * t);
        }
      }
    }
    // Pectoral fins: two small sweeps behind the shoulders, glyph-weight rather than solid.
    if (u >= 0.2 && u <= 0.36) {
      const fin = 1 - Math.abs(u - 0.28) / 0.08;
      if (fin > 0) {
        for (const sign of [-1, 1]) {
          for (let reach = 0; reach <= 2.4 * k * fin; reach += ds) {
            const t = sign * (half + 0.2 * k + reach);
            place(t, 0.42 * fin * (1 - reach / (2.4 * k * fin + 0.001)), t);
          }
        }
      }
    }
  }
  // Specks drift off the body and trail away behind the tail.
  // A design cell holds k x k cells, so each design step along the body draws k rounds of specks to
  // keep the same number of specks per area.
  for (let s = -k; s <= length + 9 * k; s += 1.1) {
    const at = orbitAt(table, orbit, head - s / table.total);
    const nx = at.ty;
    const ny = -at.tx;
    const trail = Math.max(0, s - length);
    const spread = widest + 1.2 * k + trail * 0.25;
    for (const sign of [-1, 1]) {
      for (let round = 0; round < k; round++) {
        const h = hash(
          Math.round(s * 10),
          sign,
          spec.seed * 31 + Math.floor(step / 6) + round * 7919,
        );
        if (h > 0.3 - Math.min(0.2, (trail / k) * 0.025)) continue;
        const t =
          sign *
          (widest + 0.8 * k + hash(Math.round(s * 7), sign, spec.seed + round * 7919) * spread);
        put(at.x + nx * t, at.y + ny * t, -0.1, clamp(s / length, 0, 1.2), t);
      }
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
  res: number,
): { cell: FieldCell; cellAlpha: number } | null {
  const tone = KOI_TONES[spec.hue] ?? KOI_TONES[0];
  if (!tone) return null;
  const colour = (index: number) => palette.colours[index] ?? palette.colours[0] ?? '';
  const h = hash(col, row, spec.seed * 17);
  const glyph = (set: string[], salt: number) => glyphFrom(set, col, row, spec.seed, salt);
  if (density > 0.55) {
    // Coherent patches travel with the fish; the tone steps from bright head to darker back.
    const across = sample.t / res;
    const blot =
      Math.sin(sample.u * 11 + spec.seed * 2.3) * Math.cos(across * 0.8 + spec.seed) +
      0.4 * Math.sin(sample.u * 5 - across);
    let index = sample.u < 0.12 ? tone.light : tone.base;
    if (sample.u >= 0.12 && blot > 0.62) index = tone.patch;
    else if (sample.u > 0.55 || Math.abs(across) > 1.1) index = tone.shade;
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
export function cometHead(c: CometSpec, scene: Pick<Scene, 'cols' | 'rows' | 'res'>, step: number) {
  const k = scene.res;
  const len = c.len * k;
  const span = scene.rows + 2 * len + 6 * k;
  const travel = c.phase * span + step * c.speed * k;
  const within = mod(travel, span);
  const y = within - len - 3 * k;
  const initialY = c.phase * span - len - 3 * k;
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
  k: number,
): number {
  const dx = col - head.x;
  const dy = row - head.y;
  const along = dx * head.ux + dy * head.uy;
  const across = -dx * head.uy + dy * head.ux;
  const headDensity = 1 - Math.hypot(along / (2.1 * k), across / (c.width * k * 0.9));
  if (along >= 0) return headDensity;
  const t = -along / (c.len * k);
  if (t > 1) return headDensity;
  // A clean tail that narrows and fades, with glyph-only cells at its edge.
  const tailWidth = Math.max(0.3 * k, c.width * k * 0.9 * (1 - 0.85 * t));
  const tail = (1 - Math.abs(across) / tailWidth) * (1 - t) ** 1.3;
  return Math.max(headDensity, tail);
}

/**
 * Where a galaxy sits (cells) and how big it is (`radius`, in design cells; `res` converts). Its
 * maths runs in design cells, so it looks the same however finely the grid is cut.
 */
interface GalaxyShape {
  x: number;
  y: number;
  radius: number;
  rotation: number;
  res: number;
}

function galaxyFrame(g: GalaxyShape, col: number, row: number) {
  const dx = (col - g.x) / g.res;
  const dy = (row - g.y) / g.res;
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
function galaxyDensity(g: GalaxyShape, col: number, row: number, step: number): number {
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
  g: GalaxyShape,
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
  g: { x: number; y: number; radius: number; res: number },
  col: number,
  row: number,
  seed: number,
): number {
  const dx = (col - g.x) / g.res;
  const dy = (row - g.y) / g.res;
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

/**
 * How a design cell of the editorial desk becomes res x res cells. 'repeat' copies the glyph into
 * every cell, 'letter' puts a letter in one cell and leaves the rest as paper (so words keep their
 * spacing and stay readable), and a set re-picks the glyph per cell, so type and grain get finer.
 */
type SubMode = 'repeat' | 'letter' | readonly string[];

/**
 * The editorial desk is pixel art laid out in design cells (the newspaper's columns, the mug, the
 * plane), so it is drawn on the design grid and then cut into finer cells.
 */
function editorialCells(scene: Scene, palette: FieldPalette, step: number): FieldCell[] {
  const k = scene.res;
  if (k === 1) return editorialDesign(scene, palette, step).cells;
  const centre = (n: number) => (n + 0.5) / k - 0.5;
  const design: Scene = {
    ...scene,
    cols: Math.ceil(scene.cols / k),
    rows: Math.ceil(scene.rows / k),
    res: 1,
    focus: scene.focus && {
      x: centre(scene.focus.x),
      y: centre(scene.focus.y),
      rx: scene.focus.rx / k,
      ry: scene.focus.ry / k,
    },
  };
  const { cells, modes } = editorialDesign(design, palette, step);
  const out: FieldCell[] = [];
  for (const cell of cells) {
    const mode = modes.get(cell) ?? 'repeat';
    for (let j = 0; j < k; j++) {
      for (let i = 0; i < k; i++) {
        const col = cell.col * k + i;
        const row = cell.row * k + j;
        if (col >= scene.cols || row >= scene.rows) continue;
        let glyph = cell.glyph;
        if (mode === 'letter') {
          if (i !== 0 || j !== k - 1) glyph = '';
        } else if (mode !== 'repeat' && glyph) {
          glyph = mode[Math.floor(hash(col, row, 95) * mode.length)] ?? glyph;
        }
        out.push({ ...cell, col, row, glyph });
      }
    }
  }
  return out;
}

/** A pixel newspaper, memo, mug and paper plane, arranged like a small editorial desk. */
function editorialDesign(scene: Scene, palette: FieldPalette, step: number) {
  const cells = new Map<number, FieldCell>();
  const modes = new Map<FieldCell, SubMode>();
  let sub: SubMode = 'repeat';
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
    const cell = { col, row, glyph, color, fill, fillAlpha, alpha };
    cells.set(row * scene.cols + col, cell);
    if (sub !== 'repeat') modes.set(cell, sub);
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
    sub = 'letter';
    [...value.slice(0, Math.max(0, limit))].forEach((letter, index) => {
      draw(left + index, top, letter, color, shade);
    });
    sub = 'repeat';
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
    sub = 'letter';
    [...value].forEach((letter, index) => {
      draw(left + index, top, letter, palette.ink, SOLID_SHADE, fill, 1);
    });
    sub = 'repeat';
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
        sub = [...TYPE_SORTS];
        draw(textX + col, postY + row, sort ?? 'e', ink, paperShade, ink, 0.62);
        sub = 'repeat';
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
          sub = MUG_GRAIN;
          draw(left, down, grain ?? '8', palette.ink, 0.75, ochre, 0.9);
          sub = 'repeat';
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
  return { cells: [...cells.values()], modes };
}

function emitters(scene: Scene, palette: FieldPalette, step: number): Emitter[] {
  const out: Emitter[] = [];
  const k = scene.res;
  // Sizes that depend on the grid are decided in design cells, so a creature is the same size at
  // every resolution.
  const gridRadius = Math.min(scene.cols, scene.rows) / k;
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
        rx: Math.ceil(orbit.rx) + 8 * scene.res,
        ry: Math.ceil(orbit.ry) + 8 * scene.res,
        colours: palette.colours,
        pick: [0],
        density: (dx, dy) => sampleAt(dx, dy)?.density ?? -1,
        appearance: (dx, dy, density, col, row) => {
          const sample = sampleAt(dx, dy);
          return sample ? koiCell(spec, sample, density, col, row, palette, scene.res) : null;
        },
      });
    } else if (spec.kind === 'comet') {
      const head = cometHead(spec, scene, step);
      const reach = (spec.len + 4) * scene.res;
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
        density: (dx, dy) => cometDensity(spec, head, head.x + dx, head.y + dy, scene.res),
      });
    } else if (spec.kind === 'station') {
      const sprite =
        scene.cols / k < 24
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
      // Each sprite mark is a k x k block of cells. The centre mark's block starts at the centre.
      const markAt = (dx: number, dy: number) =>
        sprite[Math.floor(dy / k) + Math.floor(h / 2)]?.[Math.floor(dx / k) + Math.floor(w / 2)] ??
        ' ';
      const rx = Math.floor(w / 2) * k;
      const ry = Math.floor(h / 2) * k;
      const centreY = clamp(
        Math.round(scene.rows * spec.fy),
        ry + k,
        Math.max(ry + k, scene.rows - ry - k),
      );
      const shift = ([0, 1, 0, -1][Math.floor(mod(step, STEP_HZ * 4) / STEP_HZ)] ?? 0) * k;
      const rise = mod(step, STEP_HZ * 3) < STEP_HZ * 1.5 ? 0 : k;
      const centreX = clamp(
        Math.round(scene.cols * spec.fx),
        rx + k,
        Math.max(rx + k, scene.cols - rx - 2 * k),
      );
      const pulsePhase = (mod(step, STEP_HZ * 6) / (STEP_HZ * 6)) * Math.PI * 2;
      const glyphShift = Math.floor(step / (STEP_HZ * 0.75));
      // A short flash once every four seconds, like a navigation light.
      const beaconOn = mod(step, STEP_HZ * 4) < STEP_HZ * 0.6;
      out.push({
        seed: spec.seed,
        tier: spec.tier,
        x: clamp(centreX + shift, rx, Math.max(rx, scene.cols - rx - k)),
        y: Math.max(ry, centreY - rise),
        // One block more than the sprite's half size, as the block of the last mark reaches past it.
        rx: rx + k,
        ry: ry + k,
        colours: palette.colours,
        pick: [1],
        density: (dx, dy) => (markAt(dx, dy) === ' ' ? -1 : 1),
        appearance: (dx, dy, _density, col, row) => {
          const mark = markAt(dx, dy);
          // Lighting and the panel shimmer run in design cells, so they look the same at any k.
          const bx = dx / k;
          const by = dy / k;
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
          const lit = clamp(0.78 - 0.1 * (bx + by), 0.55, 0.95);
          const looks: Record<string, { glyph: string; fill: number; fillAlpha: number }> = {
            P: {
              glyph: '=',
              fill: 6,
              fillAlpha: 0.6 + 0.15 * Math.sin(bx * 0.65 - pulsePhase),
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
      const reach = Math.ceil((radius * (spec.ringed ? RING_OUTER : 1) + glowWidth) * k);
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
        density: (cx, cy) => {
          // The planet is shaped in design cells (radius, glow, ring), then sampled per cell.
          const dx = cx / k;
          const dy = cy / k;
          const distance = Math.hypot(dx, dy);
          const ring = ringAt(dx, dy);
          if (distance <= radius) return ring?.inFront ? 0.95 : 0.9;
          if (ring) return 0.95;
          return distance <= radius + glowWidth ? 0.6 : -1;
        },
        appearance: (cx, cy, _density, col, row) => {
          const dx = cx / k;
          const dy = cy / k;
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
                  Math.floor(angle * radius * k),
                  Math.floor(ring.across * 5 * k),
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
                Math.floor(mod(longitude + phase, Math.PI * 2) * radius * k),
                Math.round(ny * radius * k),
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
      const g: GalaxyShape = {
        x: scene.cols * spec.fx,
        y: scene.rows * spec.fy,
        // In design cells, like the gas and the planets.
        radius: clamp(
          Math.round((scene.cols / k) * 0.3),
          10,
          Math.max(10, Math.floor(gridRadius * 0.45)),
        ),
        rotation: spec.rotation,
        res: k,
      };
      const stars: Emitter = {
        seed: spec.seed,
        tier: spec.tier,
        x: g.x,
        y: g.y,
        rx: (g.radius + 1) * k,
        ry: (g.radius + 1) * k,
        colours: palette.colours,
        pick: [4],
        density: (dx, dy) => galaxyDensity(g, g.x + dx, g.y + dy, step),
        colourAt: (dx, dy) => {
          // A warm core that shifts through rose to blue and violet arms.
          const { r, rr } = galaxyFrame(g, g.x + dx, g.y + dy);
          return r < 3.4 ? 4 : rr < 0.4 ? 5 : rr < 0.7 ? 6 : 7;
        },
      };
      const reach = Math.ceil(g.radius * HAZE_REACH * k);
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
        // In design cells, as the density maths expects.
        radius: Math.round(clamp(Math.round((scene.cols / k) * 0.24), 8, 13) * (spec.scale ?? 1)),
        res: k,
      };
      out.push({
        seed: spec.seed,
        tier: spec.tier,
        x: g.x,
        y: g.y,
        rx: g.radius * k,
        ry: g.radius * k,
        colours: palette.gas,
        pick: [spec.hues[0]],
        tint: true,
        tintMax: 0.34,
        density: (dx, dy) => gasDensity(g, g.x + dx, g.y + dy, spec.seed),
        colourAt: (dx, dy) => {
          // The cloud shades from one hue into another across its width.
          const shade = dx / (g.radius * k) + 0.25 * Math.sin((dy / k) * 0.5 + spec.seed);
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
export function buildGhostMask(
  rects: readonly Rect[],
  cols: number,
  rows: number,
  pitch = PITCH,
): Uint8Array {
  const mask = new Uint8Array(cols * rows);
  for (const rect of rects) {
    const margin = rect.margin ?? BASE_PITCH;
    const c0 = Math.max(0, Math.floor((rect.left - margin) / pitch));
    const c1 = Math.min(cols - 1, Math.floor((rect.right + margin) / pitch));
    const r0 = Math.max(0, Math.floor((rect.top - margin) / pitch));
    const r1 = Math.min(rows - 1, Math.floor((rect.bottom + margin) / pitch));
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
    // The same number of stars per screen area at any resolution.
    const share = STAR_SHARE / (scene.res * scene.res);
    for (let row = 0; row < scene.rows; row++) {
      for (let col = 0; col < scene.cols; col++) {
        const star = hash(col, row, 777);
        if (star < share) {
          // A third of the stars are bright, the rest fainter, so the sky has some depth.
          const bright = star < share / 3;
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
  if (scene.theme === 'dreamgirl') {
    // Hair is denser than petals' 0.8 only where it is skin: petals pass over hair, never over
    // the face, eyes, hand or shoulder.
    for (const cell of portraitCells(scene, step)) {
      put({ cell, cellAlpha: cell.alpha }, PETAL_FLOW.has(cell.fill ?? '') ? 0.5 : 1, 0);
    }
    // The tree is behind everything: hair is 0.5, so wherever any portrait cell is this frame, it wins.
    for (const cell of treeCells(scene, palette, step)) {
      put({ cell, cellAlpha: cell.alpha }, TREE_DENSITY, 0);
    }
    for (const { cell, tier } of petalCells(scene, palette, step)) {
      put({ cell, cellAlpha: cell.alpha }, 0.8, tier);
    }
    // Sparkles never cover the portrait: their density is below any portrait cell's.
    for (const cell of sparkleCells(scene, palette, step)) {
      put({ cell, cellAlpha: cell.alpha }, -0.5, 0);
    }
  }
  if (scene.theme === 'zen') {
    // Pads float above the koi, including their feathered rims.
    for (const pad of padCells(scene.cols, scene.rows, scene.res)) {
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
// Dream girl: an ASCII portrait
// ---------------------------------------------------------------------------------------------

/** Share of the grid height the portrait fills, and of the grid width it may not exceed. */
const PORTRAIT_HEIGHT = 0.86;
const PORTRAIT_WIDTH = 0.92;
/** Empty columns between the portrait and the right edge. */
const PORTRAIT_MARGIN = 2;
const TONE_DIGITS = '0123456789abcdefghijklmnopqrstuv';
/** Fill strength under a portrait glyph, and the alpha of a faint edge cell. */
const PORTRAIT_FILL = 0.9;
const PORTRAIT_FAINT = 0.5;

export interface PortraitPlacement {
  tier: PortraitTier;
  /** Size on the grid, in cells. Equal to the tier's own size unless the grid is too small for it. */
  cols: number;
  rows: number;
  /** Top left corner on the grid. */
  left: number;
  top: number;
}

/**
 * Where the portrait sits. It takes the biggest stored size that fits the grid; if even the
 * smallest is too big, that one is sampled down, so the face is never cropped. It sits against the
 * right edge and the bottom, where the photo's own crop ends, leaving the left for page text.
 */
export function portraitPlacement(cols: number, rows: number): PortraitPlacement {
  const first = PORTRAIT_TIERS[0] as PortraitTier;
  const aspect = first.cols / first.rows;
  const height = Math.max(
    8,
    Math.floor(Math.min(rows * PORTRAIT_HEIGHT, (cols * PORTRAIT_WIDTH) / aspect)),
  );
  let tier = first;
  // A stored size up to 12% over is sampled down a little rather than dropping to a smaller one.
  for (const candidate of PORTRAIT_TIERS) if (candidate.rows <= height * 1.12) tier = candidate;
  const h = Math.min(tier.rows, height);
  const w = Math.max(1, Math.round((h * tier.cols) / tier.rows));
  return {
    tier,
    cols: w,
    rows: h,
    left: Math.max(0, cols - w - PORTRAIT_MARGIN),
    top: Math.max(0, rows - h),
  };
}

let glyphInks: string[] | null = null;
/** For each palette colour, the glyph colour that reads on it: dark on pale, pale on dark. */
function portraitInks(): string[] {
  if (glyphInks) return glyphInks;
  glyphInks = PORTRAIT_PALETTE.map((hex) => {
    const rgb = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
    const lum = (0.299 * (rgb[0] ?? 0) + 0.587 * (rgb[1] ?? 0) + 0.114 * (rgb[2] ?? 0)) / 255;
    // Pale cells get a deep plum glyph, dark cells (hair) a lifted, warm one.
    const mix = lum > 0.45 ? [58, 28, 62] : [240, 190, 200];
    const k = lum > 0.45 ? 0.52 : 0.42;
    const out = rgb.map((v, i) => Math.round(v * (1 - k) + (mix[i] ?? 0) * k));
    return `rgb(${out.join(' ')})`;
  });
  return glyphInks;
}

/**
 * Hair streams in a steady wind from the right. Each hair cell is read from a cell a little to
 * one side of it (sampling, so no hole opens behind it). That offset is a constant lean to the
 * left that grows toward the tips, plus a wave travelling down the hair, all scaled by a slow gust
 * envelope so the wind breathes. The left mass leans and ripples far more than the right. Nothing
 * moves at the crown. Skin, face, hand and rings are held still and always win.
 *
 * Lengths are in cells for a 52-row portrait and scale with its size.
 */
const HAIR_LEAN_LEFT = 14;
const HAIR_LEAN_RIGHT = 3;
const HAIR_WAVE_LEFT = 5.5;
const HAIR_WAVE_RIGHT = 2.6;
/** A faster, tighter ripple that only wakes in a gust, so the inside of the hair bends too. */
const HAIR_RIPPLE = 1.6;
const HAIR_RIPPLE_WAVELENGTH = 0.17;
const HAIR_RIPPLE_SECONDS = 3.1;
const HAIR_RIPPLE_FROM = 0.65;
/** The portrait height the lengths above are written for. */
const HAIR_REFERENCE_ROWS = 52;
/** Rows of the portrait over which the effect grows from nothing to full (share of height). */
const HAIR_CROWN = 0.14;
/** One wave down the hair: seconds per cycle, and the share of the portrait height per wavelength. */
const HAIR_SECONDS = 6.5;
const HAIR_WAVELENGTH = 0.42;
const HAIR_SLOW_SECONDS = 11;
/** The right of the hair lags the left by this many radians. */
const HAIR_SIDE_PHASE = 1.1;
/** Gusts: the wind swells and eases over these periods, in seconds. */
const GUST_SECONDS = 8.3;
const GUST_SLOW_SECONDS = 13.7;
/** The hair sides blend between these shares of the portrait width, from the left edge. */
const HAIR_SIDE_FROM = 0.3;
const HAIR_SIDE_TO = 0.55;

/** Gust strength: a base, a swing every 8 s and a slow swell, so it ranges 0.34 to 1.40. */
const GUST_BASE = 0.87;
const GUST_SWING = 0.38;
const GUST_SWELL = 0.15;
export const GUST_MAX = GUST_BASE + GUST_SWING + GUST_SWELL;

export function gust(seconds: number): number {
  const tau = 2 * Math.PI;
  return (
    GUST_BASE +
    GUST_SWING * Math.sin(tau * (seconds / GUST_SECONDS)) +
    GUST_SWELL * Math.sin(tau * (seconds / GUST_SLOW_SECONDS) + 1.3)
  );
}

/**
 * The distance the wind has carried things by `seconds`: the integral of the gust. A petal moves
 * by its own speed times the change in this, so it runs faster in a gust and slower in a lull,
 * and its position is still a pure function of time.
 */
export function windDistance(seconds: number): number {
  const tau = 2 * Math.PI;
  const swing = (GUST_SECONDS / tau) * (1 - Math.cos(tau * (seconds / GUST_SECONDS)));
  const swell =
    (GUST_SLOW_SECONDS / tau) *
    (Math.cos(1.3) - Math.cos(tau * (seconds / GUST_SLOW_SECONDS) + 1.3));
  return GUST_BASE * seconds + GUST_SWING * swing + GUST_SWELL * swell;
}

/**
 * How far, in cells, the hair at row `r` of `rows` and across-share `x` (0 left edge to 1 right
 * edge of the portrait) is read from, at time `seconds`. Negative reads from the right, so the
 * hair appears pushed left. `scale` is the portrait's rows over the reference rows.
 */
export function hairOffset(r: number, rows: number, x: number, seconds: number, scale = 1): number {
  const u = r / Math.max(1, rows - 1);
  const grow = clamp((u - HAIR_CROWN) / (1 - HAIR_CROWN), 0, 1);
  if (grow === 0) return 0;
  const weight = grow * grow * (3 - 2 * grow);
  const side = clamp((x - HAIR_SIDE_FROM) / (HAIR_SIDE_TO - HAIR_SIDE_FROM), 0, 1);
  const right = side * side * (3 - 2 * side);
  const tau = 2 * Math.PI;
  const phase = right * HAIR_SIDE_PHASE;
  const wave =
    Math.sin(tau * (u / HAIR_WAVELENGTH - seconds / HAIR_SECONDS) + phase) * 0.72 +
    Math.sin(tau * (u / (HAIR_WAVELENGTH * 2.1) - seconds / HAIR_SLOW_SECONDS) + 2 + phase) * 0.28;
  const lean = HAIR_LEAN_LEFT + (HAIR_LEAN_RIGHT - HAIR_LEAN_LEFT) * right;
  const sway = HAIR_WAVE_LEFT + (HAIR_WAVE_RIGHT - HAIR_WAVE_LEFT) * right;
  const wind = gust(seconds);
  const ripple =
    HAIR_RIPPLE *
    Math.max(0, wind - HAIR_RIPPLE_FROM) *
    Math.sin(tau * (u / HAIR_RIPPLE_WAVELENGTH - seconds / HAIR_RIPPLE_SECONDS) + phase * 2);
  return scale * weight * (-lean * wind + sway * wave * (0.5 + 0.5 * wind) + ripple);
}

/** The most `hairOffset` can reach, either way, for a portrait of this scale. */
export function hairReach(scale = 1): number {
  const wave = HAIR_WAVE_LEFT * (0.5 + 0.5 * GUST_MAX);
  return Math.ceil(
    (HAIR_LEAN_LEFT * GUST_MAX + wave + HAIR_RIPPLE * (GUST_MAX - HAIR_RIPPLE_FROM)) * scale,
  );
}

/**
 * An occasional wink. Time is cut into slots; each slot holds one wink at a hashed offset, so the
 * gap between winks is 12 to 24 seconds and never a fixed loop.
 */
const WINK_SLOT_SECONDS = 18;
const WINK_FIRST = 3;
const WINK_SPREAD = 6;
/** Total time of one wink: 9 steps, as half 2, closed 5, half 2. */
const WINK_SECONDS = 9 / STEP_HZ;

/** 0 eye open, 1 half closed, 2 closed. */
export function winkPhase(seconds: number): 0 | 1 | 2 {
  if (seconds < 0) return 0;
  const slot = Math.floor(seconds / WINK_SLOT_SECONDS);
  const start = slot * WINK_SLOT_SECONDS + WINK_FIRST + hash(slot, 1, 99) * WINK_SPREAD;
  const u = (seconds - start) / WINK_SECONDS;
  if (u < 0 || u >= 1) return 0;
  return u < 2 / 9 || u >= 7 / 9 ? 1 : 2;
}

/** The most the hair's edge may move between neighbouring rows, in cells: no stair-step tears. */
const HAIR_ROW_STEP = 0.9;

/**
 * Per row, how far the hair's outer edge moves, left edge and right edge. Each is the wave and
 * lean at that row, then limited so neighbouring rows never differ by more than HAIR_ROW_STEP and
 * the outline stays one smooth curve.
 */
function hairEdgeShifts(rows: number, seconds: number, scale: number) {
  const left: number[] = [];
  const right: number[] = [];
  for (const [side, x] of [
    [left, 0],
    [right, 1],
  ] as const) {
    let previous = 0;
    for (let r = 0; r < rows; r++) {
      const wanted = hairOffset(r, rows, x, seconds, scale);
      const limited = clamp(wanted, previous - HAIR_ROW_STEP, previous + HAIR_ROW_STEP);
      side.push(limited);
      previous = limited;
    }
  }
  return { left, right };
}

export function portraitCells(scene: Scene, step: number): FieldCell[] {
  const place = portraitPlacement(scene.cols, scene.rows);
  const { tier } = place;
  const inks = portraitInks();
  const hair = new Set(PORTRAIT_HAIR);
  const out: FieldCell[] = [];
  const seconds = step / STEP_HZ;
  const scale = place.rows / HAIR_REFERENCE_ROWS;
  const edges = hairEdgeShifts(place.rows, seconds, scale);
  const eye = tier.wink;
  const lid = winkPhase(seconds);
  const patch = lid === 0 ? null : lid === 1 ? eye.half : eye.closed;
  const sourceRow = (r: number) =>
    Math.min(tier.rows - 1, Math.floor(((r + 0.5) * tier.rows) / place.rows));
  const sourceCol = (c: number) => Math.floor(((c + 0.5) * tier.cols) / place.cols);
  // Per row: 0 nothing, 1 hair, 2 held (skin, face, hand, eyes).
  const kind = new Uint8Array(place.cols);
  const tone = new Int8Array(place.cols);
  const push = (c: number, row: number, from: number, glyphs: string) => {
    const code = tone[from] as number;
    const colour = code % 16;
    const glyph = glyphs[sourceCol(from)] ?? ' ';
    out.push({
      col: place.left + c,
      row,
      glyph: glyph === ' ' ? '' : glyph,
      color: inks[colour] ?? '',
      fill: PORTRAIT_PALETTE[colour] ?? null,
      fillAlpha: PORTRAIT_FILL,
      alpha: code >= 16 ? PORTRAIT_FAINT : 1,
    });
  };
  for (let r = 0; r < place.rows; r++) {
    const row = place.top + r;
    if (row >= scene.rows) continue;
    const sr = sourceRow(r);
    let glyphs = tier.glyphs[sr] ?? '';
    let tones = tier.tones[sr] ?? '';
    if (patch && sr >= eye.row && sr < eye.row + eye.rows) {
      // The winking eye: swap the patch's cells into this row. Hair never reads them as hair.
      const at = (line: string, part: string | undefined) =>
        line.slice(0, eye.col) + (part ?? '') + line.slice(eye.col + eye.cols);
      glyphs = at(glyphs, patch.glyphs[sr - eye.row]);
      tones = at(tones, patch.tones[sr - eye.row]);
    }
    for (let c = 0; c < place.cols; c++) {
      const t = TONE_DIGITS.indexOf(tones[sourceCol(c)] ?? '.');
      tone[c] = t;
      kind[c] = t < 0 ? 0 : hair.has(t % 16) ? 1 : 2;
      // Held cells never move.
      if (kind[c] === 2 && place.left + c >= 0 && place.left + c < scene.cols) {
        push(c, row, c, glyphs);
      }
    }
    // Each run of hair is stretched, not slid. A side that meets a held cell stays put; a free
    // side moves with the wind. Every output cell between the two edges reads a hair cell from
    // the run, so the hair stays one piece however far its edge goes.
    const shiftLeft = edges.left[r] ?? 0;
    const shiftRight = edges.right[r] ?? 0;
    for (let a = 0; a < place.cols; a++) {
      if (kind[a] !== 1 || (a > 0 && kind[a - 1] === 1)) continue;
      let b = a;
      while (b < place.cols && kind[b] === 1) b++;
      const anchoredLeft = a > 0 && kind[a - 1] === 2;
      const anchoredRight = b < place.cols && kind[b] === 2;
      const dLeft = anchoredLeft || a / place.cols >= 0.5 ? 0 : Math.round(shiftLeft);
      const dRight = anchoredRight || b / place.cols < 0.5 ? 0 : Math.round(shiftRight);
      const from = a + dLeft;
      const to = Math.max(from + 1, b + dRight);
      for (let c = from; c < to; c++) {
        const col = place.left + c;
        if (col < 0 || col >= scene.cols) continue;
        if (c >= 0 && c < place.cols && kind[c] === 2) continue;
        const source = clamp(a + Math.floor(((c - from + 0.5) * (b - a)) / (to - from)), a, b - 1);
        push(c, row, source, glyphs);
      }
    }
  }
  // A faint cell marks the outline. One with lit cells on all four sides (where displaced hair
  // lands next to the shoulder) would read as a dark hole, so it is drawn at full strength.
  const lit = new Uint8Array(scene.cols * scene.rows);
  for (const cell of out) lit[cell.row * scene.cols + cell.col] = 1;
  for (const cell of out) {
    // Only hair moves, so only hair cells are promoted; held cells never change.
    if (cell.alpha >= 1 || cell.col < 1 || cell.row < 1 || !PETAL_FLOW.has(cell.fill ?? ''))
      continue;
    const k = cell.row * scene.cols + cell.col;
    if (lit[k - 1] && lit[k + 1] && lit[k - scene.cols] && lit[k + scene.cols]) cell.alpha = 1;
  }
  if (lid === 2) {
    // A small glint beside the eye while it is closed: the cell up and to the right of it.
    const col = place.left + Math.round(((eye.col + eye.cols + 0.5) * place.cols) / tier.cols);
    const row = place.top + Math.round(((eye.row - 0.5) * place.rows) / tier.rows);
    const glint = out.find((cell) => cell.col === col && cell.row === row);
    if (glint) {
      glint.glyph = '+';
      glint.color = '#d0507a';
    }
  }
  return out;
}

/** About one sparkle per this many grid cells, never fewer than 4 nor more than 12. */
const SPARKLE_AREA = 1000;
const SPARKLE_SECONDS = 7;
const SPARKLE_GLYPHS = ['.', '+', '*', '+', '.'];

/** A few petals of light that drift down and left across the whole field, twinkling as they go. */
function sparkleCells(scene: Scene, palette: FieldPalette, step: number): FieldCell[] {
  const count = clamp(Math.round((scene.cols * scene.rows) / SPARKLE_AREA), 4, 12);
  const seconds = step / STEP_HZ;
  const out: FieldCell[] = [];
  for (let i = 0; i < count; i++) {
    const period = SPARKLE_SECONDS * (0.8 + hash(i, 1, 94) * 0.6);
    const cycle = seconds / period + hash(i, 2, 94);
    const phase = mod(cycle, 1);
    const lap = Math.floor(cycle);
    // Each lap starts somewhere new, then drifts a short way: down and to the left.
    const x = hash(i, lap, 95) * scene.cols - phase * 4 * scene.res;
    const y = hash(i, lap, 96) * scene.rows + phase * 6 * scene.res;
    const col = Math.floor(mod(x, scene.cols));
    const row = Math.floor(mod(y, scene.rows));
    out.push({
      col,
      row,
      glyph:
        SPARKLE_GLYPHS[
          Math.min(SPARKLE_GLYPHS.length - 1, Math.floor(phase * SPARKLE_GLYPHS.length))
        ] ?? '.',
      color: i % 3 === 0 ? (palette.colours[1] ?? '') : palette.accent,
      fill: null,
      fillAlpha: 1,
      alpha: 0.85 * Math.sin(Math.PI * phase),
    });
  }
  // Loose strands peel off the left of the hair when a gust is up and ride the wind, then fade.
  const place = portraitPlacement(scene.cols, scene.rows);
  const inks = portraitInks();
  const loose = PORTRAIT_HAIR[PORTRAIT_HAIR.length - 1] ?? 0;
  const wind = gust(seconds);
  const reach = place.rows / HAIR_REFERENCE_ROWS;
  for (let i = 0; i < LOOSE_STRANDS; i++) {
    // Strand i only wakes once the gust passes its own threshold, so there are more in a strong gust.
    const awake = clamp((wind - (0.5 + i * 0.045)) / 0.15, 0, 1);
    if (awake <= 0) continue;
    const period = LOOSE_SECONDS * (0.8 + hash(i, 3, 94) * 0.5);
    const cycle = seconds / period + hash(i, 4, 94);
    const phase = mod(cycle, 1);
    const lap = Math.floor(cycle);
    const launch = (lap - hash(i, 4, 94)) * period;
    const rowIn = Math.floor((0.5 + hash(i, lap, 97) * 0.45) * place.rows);
    const row = place.top + rowIn;
    // It leaves from where the hair's edge is when it lets go, then the wind carries it on.
    const edge =
      place.left +
      Math.round(place.cols * 0.06) +
      Math.round(hairOffset(rowIn, place.rows, 0.05, launch, reach));
    const speed = (4 + hash(i, lap, 99) * 3) * scene.res;
    const col = Math.round(edge - speed * (windDistance(seconds) - windDistance(launch)));
    if (col < 0 || col >= scene.cols || row >= scene.rows) continue;
    out.push({
      col,
      row,
      glyph: LOOSE_GLYPHS[Math.floor(hash(i, lap, 98) * LOOSE_GLYPHS.length)] ?? '~',
      color: inks[loose] ?? '',
      fill: null,
      fillAlpha: 1,
      alpha: 0.75 * Math.sin(Math.PI * phase) * awake,
    });
  }
  return out;
}

const LOOSE_STRANDS = 15;
const LOOSE_SECONDS = 3.2;
const LOOSE_GLYPHS = ['~', '-', '=', '('];

// ---------------------------------------------------------------------------------------------
// Sakura petals (Dream girl only)
// ---------------------------------------------------------------------------------------------

/** One petal per this many grid cells, between the bounds below. */
const PETAL_AREA = 200;
const PETAL_MIN = 10;
const PETAL_MAX = 40;
/** Columns beyond each side of the field where petals enter and leave. */
const PETAL_MARGIN = 3;
const PETAL_GLYPHS = ['*', "'", ',', '.', '+', '`'];
/** Every fourth petal is carried off the hair's left edge instead of entering from the right. */
const PETAL_FROM_HAIR = 4;
/** Petals with this remainder (of PETAL_FROM_HAIR) are shaken loose from the blossom canopy. */
const PETAL_FROM_TREE = 2;
const PETAL_FLOW = new Set(PORTRAIT_HAIR.map((i) => PORTRAIT_PALETTE[i]));

/** Petals blowing right to left with the gust: pink, tumbling, fluttering up and down. */
export function petalCells(
  scene: Scene,
  palette: FieldPalette,
  step: number,
): { cell: FieldCell; tier: 0 | 1; index: number }[] {
  const count = clamp(Math.round((scene.cols * scene.rows) / PETAL_AREA), PETAL_MIN, PETAL_MAX);
  const seconds = step / STEP_HZ;
  const wind = gust(seconds);
  const carried = windDistance(seconds);
  const place = portraitPlacement(scene.cols, scene.rows);
  const reach = place.rows / HAIR_REFERENCE_ROWS;
  const span = scene.cols + 2 * PETAL_MARGIN;
  const tree = treeShape(scene.cols, scene.rows);
  const tints = [palette.colours[0], palette.colours[2], palette.colours[5], palette.colours[0]];
  const out: { cell: FieldCell; tier: 0 | 1; index: number }[] = [];
  for (let j = 0; j < count; j++) {
    const speed = (2.4 + hash(j, 1, 201) * 2.6) * scene.res;
    const flutterRate = 0.5 + hash(j, 2, 201) * 0.5;
    const flutterPhase = hash(j, 3, 201);
    let x: number;
    let y: number;
    let fade = 1;
    let lap: number;
    if (j % PETAL_FROM_HAIR === 0) {
      // Let go of the hair's left edge, then blown on across the field.
      const life = 6 + hash(j, 4, 201) * 4;
      const cycle = seconds / life + hash(j, 5, 201);
      lap = Math.floor(cycle);
      const phase = cycle - lap;
      const launch = (lap - hash(j, 5, 201)) * life;
      const rowIn = Math.floor((0.35 + hash(j, lap, 202) * 0.5) * place.rows);
      const edge =
        place.left +
        Math.round(place.cols * 0.08) +
        Math.round(hairOffset(rowIn, place.rows, 0.05, launch, reach));
      x = edge - speed * 1.2 * (carried - windDistance(launch));
      y = place.top + rowIn;
      fade = Math.min(1, phase * 8, (1 - phase) * 4);
    } else if (tree && tree.blooms.length > 0 && j % PETAL_FROM_HAIR === PETAL_FROM_TREE) {
      // Shaken off a blossom where the canopy is at that moment, then blown left and sinking.
      const life = 5 + hash(j, 4, 205) * 4;
      const cycle = seconds / life + hash(j, 5, 205);
      lap = Math.floor(cycle);
      const phase = cycle - lap;
      const launch = (lap - hash(j, 5, 205)) * life;
      const bloom = tree.blooms[Math.floor(hash(j, lap, 206) * tree.blooms.length)] as TreeCell;
      const run = carried - windDistance(launch);
      x = bloom.col + treeSway(tree, bloom, launch) - speed * 1.2 * run;
      y = bloom.row + 0.25 * speed * run;
      fade = Math.min(1, phase * 8, (1 - phase) * 4);
    } else {
      const raw = hash(j, 6, 201) * span - speed * carried;
      lap = Math.floor(raw / span);
      x = raw - lap * span - PETAL_MARGIN;
      // Each trip across starts at a new height, and the petal sinks a little as it goes.
      y = mod(hash(j, lap, 202) * scene.rows + 0.5 * speed * carried, scene.rows);
    }
    const flutter =
      (1.2 + hash(j, 7, 201) * 1.8) *
      scene.res *
      (0.4 + 0.6 * wind) *
      Math.sin(2 * Math.PI * (carried * flutterRate + flutterPhase));
    const col = Math.floor(x);
    const row = Math.floor(y + flutter);
    if (fade <= 0 || col < 0 || col >= scene.cols || row < 0 || row >= scene.rows) continue;
    const tumble = Math.floor(carried * (1.6 + hash(j, 8, 201)) * 2 + hash(j, 9, 201) * 6);
    const fill = tints[Math.floor(hash(j, 10, 201) * tints.length)] ?? '';
    out.push({
      tier: j % 3 === 0 ? 0 : 1,
      index: j,
      cell: {
        col,
        row,
        glyph: PETAL_GLYPHS[mod(tumble, PETAL_GLYPHS.length)] ?? '*',
        color: palette.colours[1] ?? '',
        fill,
        fillAlpha: 0.85,
        alpha: (0.8 + 0.2 * hash(j, lap, 203)) * fade,
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Sakura tree (Dream girl only)
// ---------------------------------------------------------------------------------------------

/** Behind the portrait's hair (0.5) and below petals (0.8). */
const TREE_DENSITY = 0.3;
/** The most a branch tip is blown left, in cells, for a portrait of the reference size. */
const TREE_SWAY = 2.6;
/** Bark: shadow side, lit side and the body between, with the glyph colour that reads on them. */
const TREE_SHADOW = '#3e2b2d';
const TREE_MID = '#5f4541';
const TREE_LIT = '#8e7060';
const TREE_BARK_INK = '#c2a38e';
const TREE_WHITE = '#e3dadb';

const mutedColours = new Map<string, string>();
/** The tree sits back behind the girl: a quarter less saturation and a tenth darker. Non-hex passes through. */
function mute(colour: string): string {
  const known = mutedColours.get(colour);
  if (known) return known;
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(colour);
  let out = colour;
  if (m) {
    const [r, g, b] = [m[1], m[2], m[3]].map((x) => Number.parseInt(x as string, 16)) as [
      number,
      number,
      number,
    ];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    const k = (c: number) => Math.round((y + (c - y) * 0.75) * 0.9);
    out = `#${[r, g, b].map((c) => k(c).toString(16).padStart(2, '0')).join('')}`;
  }
  mutedColours.set(colour, out);
  return out;
}
/** Fewer rows than this and the portrait is too small for a tree beside it. */
const TREE_MIN_ROWS = 14;
/** The trunk's centre at the base, in portrait widths from its left edge, and where it forks (share of rows). */
const TREE_TRUNK_AT = 0.9;
const TREE_FORK = 0.24;
/**
 * Main limbs. Each starts on the trunk's top (`from`, in rows below the fork, as a share of rows)
 * and arches to a crown: `x` in portrait widths from its left edge, `y` as a share of the grid's
 * rows, `bend` the arch (positive bows up for a limb going left), `thick` its width in cells at
 * the trunk, and `rx`/`ry` the crown's radii (portrait widths, share of rows).
 */
const TREE_LIMBS: readonly {
  from: number;
  x: number;
  y: number;
  bend: number;
  thick: number;
  rx: number;
  ry: number;
}[] = [
  { from: 0, x: 0.58, y: 0.11, bend: 0.3, thick: 5, rx: 0.2, ry: 0.085 },
  { from: 0.03, x: 0.06, y: 0.15, bend: 0.3, thick: 5, rx: 0.2, ry: 0.09 },
  { from: 0, x: 0.99, y: 0.04, bend: -0.1, thick: 4, rx: 0.17, ry: 0.07 },
  { from: 0.09, x: -0.18, y: 0.25, bend: 0.18, thick: 3, rx: 0.1, ry: 0.055 },
  // Lower limbs, some reaching out and down rather than up.
  { from: 0.12, x: 0.36, y: 0.3, bend: 0.15, thick: 4, rx: 0.16, ry: 0.07 },
  { from: 0.05, x: 0.46, y: 0.35, bend: -0.15, thick: 3, rx: 0.13, ry: 0.06 },
  { from: 0.16, x: 1.02, y: 0.37, bend: -0.2, thick: 3, rx: 0.1, ry: 0.06 },
  { from: 0.2, x: 0.74, y: 0.43, bend: 0.1, thick: 3, rx: 0.12, ry: 0.06 },
];

export interface TreeCell {
  col: number;
  row: number;
  glyph: string;
  /** 0 bark shadow, 1 bark lit, 6 bark body, 2 white blossom, 3 light pink, 4 mid pink, 5 deep pink. */
  tone: number;
  /** How far the wind moves it: 0 for the trunk, up to 1 at the tips of the canopy. */
  weight: number;
  fill: boolean;
  alpha: number;
}

export interface TreeShape {
  cells: TreeCell[];
  /** The cells worth drawing: those that can ever show, so not the ones always behind her skin. */
  visible: TreeCell[];
  blooms: TreeCell[];
  scale: number;
}

const BLOOM_GLYPHS: readonly (readonly string[])[] = [
  ['@', '*'],
  ['*', 'o'],
  ['o', '%'],
  ['%', '#', '@'],
];

let treeCache: { key: string; shape: TreeShape | null } | null = null;

/** The tree's still shape for a grid, built once and reused for every frame. */
export function treeShape(cols: number, rows: number): TreeShape | null {
  const key = `${cols}x${rows}`;
  if (treeCache?.key === key) return treeCache.shape;
  const shape = buildTree(cols, rows);
  treeCache = { key, shape };
  return shape;
}

function buildTree(cols: number, rows: number): TreeShape | null {
  const place = portraitPlacement(cols, rows);
  if (place.rows < TREE_MIN_ROWS) return null;
  const { left: L, cols: w, rows: h } = place;
  const scale = h / HAIR_REFERENCE_ROWS;
  // Nothing past this on the left: the crown only overhangs, it never fills the text column.
  const minCol = Math.max(0, Math.round(L - 0.32 * w));
  const map = new Map<number, TreeCell>();
  const inside = (c: number, r: number) => c >= minCol && c < cols && r >= 0 && r < rows;
  const forkY = Math.max(3, Math.round(rows * TREE_FORK));
  const base = rows - 1;
  const span = Math.max(1, base - forkY);
  const baseHalf = Math.max(3.5, 0.08 * w);
  const trunkX = (s: number) => L + TREE_TRUNK_AT * w - 0.05 * w * s + 0.015 * w * Math.sin(s * 5);
  const forkX = trunkX(1);
  const farthest = 1.1 * w;
  const bloomWeight = (c: number, r: number) =>
    clamp(Math.hypot(c - forkX, (r - forkY) * 1.3) / farthest, 0.3, 1);
  const stamp = (c: number, r: number, glyph: string, tone: number, weight: number) => {
    if (!inside(c, r)) return;
    map.set(r * cols + c, { col: c, row: r, glyph, tone, weight, fill: true, alpha: 0.95 });
  };
  // Trunk: from the bottom edge, flaring at the roots, tapering toward the fork. Shadow on the
  // left, lit on the right, textured bark between.
  const BARK = ['#', '%', ')', '|', '#', '('];
  for (let r = base; r >= forkY; r--) {
    const s = (base - r) / span;
    const half = baseHalf * (1 - 0.5 * s) + 4 * (1 - s) ** 5;
    const x = trunkX(s);
    const lo = Math.round(x - half);
    const hi = Math.round(x + half);
    for (let c = lo; c <= hi; c++) {
      const edge = c <= lo + 1 ? 0 : c >= hi - 1 ? 1 : 6;
      const glyph =
        c === lo ? '(' : c === hi ? ')' : (BARK[Math.floor(hash(c, r, 320) * BARK.length)] ?? '#');
      stamp(c, r, glyph, edge, 0);
    }
  }
  const crowns: { x: number; y: number; rx: number; ry: number; hang?: boolean }[] = [];
  // A tapering stroke along a curve, wider across the way it runs.
  const limb = (
    sx: number,
    sy: number,
    ex: number,
    ey: number,
    bend: number,
    thick: number,
    seed: number,
  ) => {
    const len = Math.hypot(ex - sx, ey - sy);
    const mx = (sx + ex) / 2 - ((ey - sy) / len) * bend * len;
    const my = (sy + ey) / 2 + ((ex - sx) / len) * bend * len;
    const steps = Math.ceil(len * 2.5);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const u = 1 - t;
      const x = u * u * sx + 2 * u * t * mx + t * t * ex;
      const y = u * u * sy + 2 * u * t * my + t * t * ey;
      const dx = 2 * u * (mx - sx) + 2 * t * (ex - mx);
      const dy = 2 * u * (my - sy) + 2 * t * (ey - my);
      const flat = Math.abs(dx) > Math.abs(dy);
      const width = Math.max(1, Math.round(thick * (1 - t) + 1 * t));
      const first = -Math.floor((width - 1) / 2);
      const weight = clamp(t ** 1.2, 0, 1) * 0.85;
      const c0 = Math.round(x);
      const r0 = Math.round(y);
      for (let k = first; k < first + width; k++) {
        const edge =
          width === 1
            ? 6
            : k === first
              ? flat
                ? 1
                : 0
              : k === first + width - 1
                ? flat
                  ? 0
                  : 1
                : 6;
        const glyph =
          edge === 6
            ? (BARK[Math.floor(hash(c0 + k, r0, 321 + seed) * BARK.length)] ?? '#')
            : Math.abs(dx) < 0.4 * Math.abs(dy)
              ? '|'
              : Math.abs(dy) < 0.4 * Math.abs(dx)
                ? '-'
                : dx * dy < 0
                  ? '/'
                  : '\\';
        stamp(flat ? c0 : c0 + k, flat ? r0 + k : r0, glyph, edge, weight);
      }
    }
  };
  TREE_LIMBS.forEach((spec, n) => {
    const sy = forkY + spec.from * rows;
    const sx = trunkX((base - sy) / span);
    const ex = L + spec.x * w;
    const ey = spec.y * rows;
    limb(sx, sy, ex, ey, spec.bend, spec.thick, n * 7);
    crowns.push({ x: ex, y: ey, rx: spec.rx * w * 1.25, ry: spec.ry * rows * 1.25 });
    // Three or four secondary branches off the limb, each forking into twigs that end in clusters.
    const run = Math.hypot(ex - sx, ey - sy);
    const along = (t: number) => ({
      x: sx + (ex - sx) * t,
      y: sy + (ey - sy) * t - Math.sin(Math.PI * t) * spec.bend * run,
    });
    [0.3, 0.5, 0.68, 0.85].forEach((t, i) => {
      const side = i % 2 === 0 ? 1 : -1;
      const from = along(t);
      const tx = from.x - 0.1 * w * (0.3 + hash(n, i, 323));
      const ty = from.y - side * 0.05 * rows - 0.02 * rows;
      limb(from.x, from.y, tx, ty, 0.2 * side, 3, n * 7 + i);
      crowns.push({ x: tx, y: ty, rx: 0.07 * w, ry: 0.04 * rows });
      // One or two twigs off the branch's tip, each with its own small cluster.
      for (let k = 0; k < 1 + (i % 2); k++) {
        const wx = tx - 0.07 * w * (0.4 + hash(n, i * 3 + k, 324));
        const wy = ty + (k === 0 ? -1 : 1) * (0.03 + 0.03 * hash(n, i, 325)) * rows;
        limb(tx, ty, wx, wy, 0.15, 1, n * 7 + i + k);
        crowns.push({ x: wx, y: wy, rx: 0.045 * w, ry: 0.028 * rows });
      }
    });
    const mid = along(0.58);
    crowns.push({ x: mid.x, y: mid.y - 0.02 * rows, rx: 0.07 * w, ry: 0.04 * rows });
  });
  // Hanging sprays: pendulous clumps under the crowns, thinner and longer, that sway a little more.
  const hanging: typeof crowns = [];
  crowns.forEach((crown, n) => {
    if (crown.hang || crown.y > rows * 0.42 || crown.x < L) return;
    const count = crown.rx > 0.12 * w ? 2 : hash(n, 9, 330) < 0.5 ? 1 : 0;
    for (let k = 0; k < count; k++) {
      const jitter = hash(n, k, 326) - 0.5;
      hanging.push({
        x: crown.x + jitter * crown.rx * 1.2,
        y: Math.min(rows * 0.42, crown.y + crown.ry * (1.5 + 0.8 * k + hash(n, k, 327))),
        rx: crown.rx * (0.4 + 0.15 * hash(n, k, 328)),
        ry: crown.ry * (0.9 + 0.6 * hash(n, k, 329)),
        hang: true,
      });
    }
  });
  crowns.push(...hanging);
  // Blossom clusters: dense at the heart, dithered and lumpy at the rim, pale on top, deeper below.
  const bloomKeys = new Set<number>();
  crowns.forEach(({ x: cx, y: cy, rx, ry, hang }, n) => {
    for (let r = Math.floor(cy - ry * 1.3 - 1); r <= Math.ceil(cy + ry * 1.3 + 1); r++) {
      for (let c = Math.floor(cx - rx * 1.3 - 1); c <= Math.ceil(cx + rx * 1.3 + 1); c++) {
        if (!inside(c, r)) continue;
        const angle = Math.atan2((r - cy) / ry, (c - cx) / rx);
        const d = Math.hypot((c - cx) / rx, (r - cy) / ry) / (1 + 0.28 * Math.sin(3 * angle + n));
        const lump = hash(c >> 1, r >> 1, 311 + n) * 0.6 + hash(c, r, 312) * 0.4;
        if (1 - d + (lump - 0.5) * 0.5 < 0.04) continue;
        if (hash(c, r, 313) > 0.55 + 0.45 * Math.sqrt(Math.max(0, 1 - d))) continue;
        const key = r * cols + c;
        const old = map.get(key);
        if (
          old &&
          (old.tone >= 2 && old.tone <= 5
            ? true
            : old.weight === 0 || d > 0.5 || hash(c, r, 318) < 0.4)
        )
          continue;
        const v = hash(c, r, 314) + ((r - cy) / ry) * 0.25;
        const tone = v < 0.22 ? 2 : v < 0.5 ? 3 : v < 0.8 ? 4 : 5;
        const glyphs = BLOOM_GLYPHS[tone - 2] as readonly string[];
        const cell: TreeCell = {
          col: c,
          row: r,
          glyph: glyphs[Math.floor(hash(c, r, 316) * glyphs.length)] ?? '*',
          tone,
          weight: hang ? Math.max(0.9, bloomWeight(c, r)) : bloomWeight(c, r),
          fill: tone >= 3 || hash(c, r, 317) < 0.5,
          alpha: 0.8 + 0.2 * hash(c, r, 330),
        };
        map.set(key, cell);
        bloomKeys.add(key);
      }
    }
  });
  const cells = [...map.values()];
  const blooms = cells.filter((cell) => cell.tone >= 2 && cell.tone <= 5);
  // Cells that stay under held portrait cells (skin, face, hand) however far the wind pushes them
  // are never seen, so frames skip them.
  const held = new Set<number>();
  for (const cell of portraitCells({ cols, rows } as Scene, 0)) {
    if (!PETAL_FLOW.has(cell.fill ?? '')) held.add(cell.row * cols + cell.col);
  }
  const maxPush = Math.ceil(TREE_SWAY * scale * (0.78 * GUST_MAX + 0.22));
  const visible = cells.filter((cell) => {
    const reach = Math.ceil(maxPush * cell.weight);
    for (let d = 0; d <= reach; d++) if (!held.has(cell.row * cols + cell.col - d)) return true;
    return false;
  });
  return { cells, visible, blooms, scale };
}

/** Cells a blossom or branch is blown left by at `seconds`: nothing at the trunk, most at the tips. */
function treeSway(shape: TreeShape, cell: TreeCell, seconds: number): number {
  if (cell.weight === 0) return 0;
  const lull = Math.sin(2 * Math.PI * (seconds / 4.3 + cell.row * 0.035));
  return -Math.round(TREE_SWAY * shape.scale * cell.weight * (0.78 * gust(seconds) + 0.22 * lull));
}

/** The tree's cells for a step. It is a pure function of the step; the trunk never moves. */
export function treeCells(scene: Scene, palette: FieldPalette, step: number): FieldCell[] {
  const shape = treeShape(scene.cols, scene.rows);
  if (!shape) return [];
  const seconds = step / STEP_HZ;
  const bloomColours = [
    TREE_WHITE,
    mute(palette.colours[0] ?? ''),
    mute(palette.colours[2] ?? ''),
    mute(palette.colours[5] ?? ''),
  ];
  const out: FieldCell[] = [];
  const wind = 0.78 * gust(seconds);
  const reach = TREE_SWAY * shape.scale;
  const lulls = new Float64Array(scene.rows).fill(Number.NaN);
  for (const cell of shape.visible) {
    let col = cell.col;
    if (cell.weight !== 0) {
      let lull = lulls[cell.row] as number;
      if (Number.isNaN(lull)) {
        lull = 0.22 * Math.sin(2 * Math.PI * (seconds / 4.3 + cell.row * 0.035));
        lulls[cell.row] = lull;
      }
      col -= Math.round(reach * cell.weight * (wind + lull));
    }
    if (col < 0 || col >= scene.cols) continue;
    if (cell.tone <= 1 || cell.tone === 6) {
      out.push({
        col,
        row: cell.row,
        glyph: cell.glyph,
        color: TREE_BARK_INK,
        fill: cell.tone === 0 ? TREE_SHADOW : cell.tone === 1 ? TREE_LIT : TREE_MID,
        fillAlpha: 0.95,
        alpha: 0.95,
      });
      continue;
    }
    const colour = bloomColours[cell.tone - 2] ?? '';
    out.push({
      col,
      row: cell.row,
      glyph: cell.glyph,
      color: colour,
      fill: cell.fill ? colour : null,
      fillAlpha: cell.tone >= 4 ? 0.55 : 0.35,
      alpha: cell.alpha,
    });
  }
  return out;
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

/**
 * Corner pads remain inset; overflowing edge pads are clipped to the grid. Pads are laid out on the
 * design grid (`cols` x `rows` cells, `res` of them per design cell), and each mark of a sprite
 * becomes a res x res block of cells.
 */
export function padCells(cols: number, rows: number, res = 1): PadCell[] {
  const out: PadCell[] = [];
  const designCols = Math.ceil(cols / res);
  const designRows = Math.ceil(rows / res);
  for (const place of padPlacements(designCols, designRows)) {
    const sprite = spriteFor(place.sprite);
    const h = sprite.length;
    const w = sprite[0]?.length ?? 0;
    const col0 = clamp(Math.round(place.fx * designCols - w / 2), 0, Math.max(0, designCols - w));
    const desiredRow = Math.round(place.fy * designRows - h / 2);
    const row0 = place.overflow
      ? desiredRow
      : clamp(desiredRow, 3, Math.max(3, designRows - h - 2));
    sprite.forEach((line, r) => {
      [...line].forEach((mark, c) => {
        if (mark === ' ') return;
        for (let j = 0; j < res; j++) {
          for (let i = 0; i < res; i++) {
            const col = (col0 + c) * res + i;
            const row = (row0 + r) * res + j;
            if (col >= 0 && col < cols && row >= 0 && row < rows) out.push({ col, row, mark });
          }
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
export function nearView(
  top: number,
  bottom: number,
  height: number,
  pad = BASE_PITCH * 3,
): boolean {
  return bottom >= -pad && top <= height + pad;
}
