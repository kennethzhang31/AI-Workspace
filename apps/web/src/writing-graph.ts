/**
 * A small force layout for the graph view: repulsion between every pair, springs along edges and a
 * pull to the centre, stepped with velocity Verlet and cooled over a fixed budget. Pure and seeded,
 * so the same notes give the same picture.
 */
export interface LayoutNode {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
}
export interface Layout {
  nodes: LayoutNode[];
  /** Index pairs into `nodes`. */
  links: [number, number][];
  /** Steps taken so far. */
  tick: number;
  /** Steps after which the layout stops whatever its energy. */
  budget: number;
  /** Repulsion pairs computed in the last step (a work measure for tests). */
  pairs: number;
}

const REPULSION = 1800;
const SPRING = 0.06;
const REST = 60;
const GRAVITY = 0.012;
const DAMPING = 0.82;
const SETTLED = 0.02;
/** Nodes further apart than this do not repel each other. */
const CUTOFF = 160;
const cellKey = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768);

function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createLayout(
  ids: string[],
  edges: { from: string; to: string }[],
  seed = 1,
): Layout {
  const next = random(seed);
  const radius = 30 + Math.sqrt(ids.length) * 24;
  const index = new Map(ids.map((id, i) => [id, i]));
  const nodes = ids.map((id, i) => {
    const angle = (i / Math.max(ids.length, 1)) * Math.PI * 2 + next() * 0.5;
    const r = radius * (0.5 + next() * 0.5);
    return { id, x: Math.cos(angle) * r, y: Math.sin(angle) * r, vx: 0, vy: 0 };
  });
  const links: [number, number][] = [];
  for (const edge of edges) {
    const a = index.get(edge.from);
    const b = index.get(edge.to);
    if (a !== undefined && b !== undefined && a !== b) links.push([a, b]);
  }
  return {
    nodes,
    links,
    tick: 0,
    pairs: 0,
    budget: ids.length > 1000 ? 40 : ids.length > 600 ? 100 : 320,
  };
}

/** Advances one step; returns the kinetic energy per node, which falls as the layout settles. */
export function step(layout: Layout): number {
  const { nodes, links } = layout;
  const alpha = Math.max(0.05, 1 - layout.tick / layout.budget);
  const fx = new Float64Array(nodes.length);
  const fy = new Float64Array(nodes.length);
  // Repulsion is local: only nodes in the same or a neighbouring grid cell push each other.
  const cells = new Map<number, number[]>();
  const cellOf = (n: LayoutNode) => [Math.floor(n.x / CUTOFF), Math.floor(n.y / CUTOFF)] as const;
  for (const [i, node] of nodes.entries()) {
    const [cx, cy] = cellOf(node);
    const key = cellKey(cx, cy);
    const list = cells.get(key);
    if (list) list.push(i);
    else cells.set(key, [i]);
  }
  layout.pairs = 0;
  const push = (i: number, j: number) => {
    layout.pairs++;
    const a = nodes[i] as LayoutNode;
    const b = nodes[j] as LayoutNode;
    let dx = a.x - b.x;
    let dy = a.y - b.y;
    let d2 = dx * dx + dy * dy;
    if (d2 < 0.01) {
      // Two nodes on one spot are pushed apart in a fixed direction.
      dx = (i - j) * 0.1;
      dy = 0.1;
      d2 = dx * dx + dy * dy;
    }
    const d = Math.sqrt(d2);
    const force = REPULSION / d2;
    fx[i] = (fx[i] ?? 0) + (dx / d) * force;
    fy[i] = (fy[i] ?? 0) + (dy / d) * force;
    fx[j] = (fx[j] ?? 0) - (dx / d) * force;
    fy[j] = (fy[j] ?? 0) - (dy / d) * force;
  };
  for (const [i, node] of nodes.entries()) {
    const [cx, cy] = cellOf(node);
    for (let ox = -1; ox <= 1; ox++)
      for (let oy = -1; oy <= 1; oy++)
        for (const j of cells.get(cellKey(cx + ox, cy + oy)) ?? []) if (j > i) push(i, j);
  }
  for (const [i, j] of links) {
    const a = nodes[i] as LayoutNode;
    const b = nodes[j] as LayoutNode;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 0.01;
    const force = (d - REST) * SPRING;
    fx[i] = (fx[i] ?? 0) + (dx / d) * force;
    fy[i] = (fy[i] ?? 0) + (dy / d) * force;
    fx[j] = (fx[j] ?? 0) - (dx / d) * force;
    fy[j] = (fy[j] ?? 0) - (dy / d) * force;
  }
  let energy = 0;
  for (const [i, node] of nodes.entries()) {
    node.vx = (node.vx + ((fx[i] ?? 0) - node.x * GRAVITY) * alpha) * DAMPING;
    node.vy = (node.vy + ((fy[i] ?? 0) - node.y * GRAVITY) * alpha) * DAMPING;
    node.x += node.vx;
    node.y += node.vy;
    energy += node.vx * node.vx + node.vy * node.vy;
  }
  layout.tick++;
  return energy / Math.max(nodes.length, 1);
}

export const isSettled = (layout: Layout, energy: number) =>
  layout.tick >= layout.budget || (layout.tick > 20 && energy < SETTLED);

/** Steps to take in one animation frame so that big graphs do not stall it. */
export const stepsPerFrame = (count: number) =>
  Math.max(1, Math.floor(200_000 / (count * count || 1)));

/** Runs the layout to its end at once, for reduced motion and tests. */
export function settle(layout: Layout): Layout {
  for (let energy = Infinity; !isSettled(layout, energy); ) energy = step(layout);
  return layout;
}

export const NODE_TYPES = [
  'character',
  'place',
  'faction',
  'item',
  'lore',
  'event',
  'thread',
  'chapter',
  'fic',
  'note',
] as const;
/** Neighbours of a node, for the hover highlight. */
export function neighbours(edges: { from: string; to: string }[], id: string): Set<string> {
  const out = new Set<string>();
  for (const edge of edges) {
    if (edge.from === id) out.add(edge.to);
    else if (edge.to === id) out.add(edge.from);
  }
  return out;
}

/** The view after zooming by `factor` with the point `at` (in graph-space screen units) held still. */
export function zoomAt(
  view: { x: number; y: number; k: number },
  at: { x: number; y: number },
  factor: number,
) {
  const k = Math.min(4, Math.max(0.2, view.k * factor));
  const ratio = k / view.k;
  return { k, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio };
}
