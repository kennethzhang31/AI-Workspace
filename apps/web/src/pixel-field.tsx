import { createContext, useEffect, useRef } from 'react';
import {
  buildGhostMask,
  CELL_GAP,
  createScene,
  DIM_ALPHA,
  type FieldPalette,
  type FieldTheme,
  type Focus,
  fixedOrbit,
  frameCells,
  nearView,
  orbitFor,
  PITCH,
  RAMP_MS,
  type Rect,
  type Scene,
  STEP_HZ,
  shouldMeasure,
  visibleCentre,
} from './pixel-field-logic';

/**
 * A fixed, decorative field of pixel creatures behind the workspace, drawn to the right of the
 * sidebar. The grid hairlines are CSS on .pixel-field at the design pitch (RES cells across each
 * hairline square); the creatures are one canvas. Colours come from --pixel-* tokens on the theme blocks. Creatures are drawn at dim
 * alpha wherever page text sits, so text keeps its contrast.
 */

/** The chat screen reports whether its conversation is empty; WorkspaceShell reads it. */
export const FieldChatEmptyContext = createContext<(empty: boolean) => void>(() => {});

export interface FieldHandle {
  setProminent(prominent: boolean): void;
  stop(): void;
}

const NOOP_HANDLE: FieldHandle = { setProminent() {}, stop() {} };
/** Text measurement is throttled to this interval while scrolling or the DOM changes. */
const MEASURE_MS = 120;

function readTheme(root: HTMLElement): FieldTheme {
  const theme = root.dataset.theme;
  return theme === 'editorial' || theme === 'space' || theme === 'dreamgirl' ? theme : 'zen';
}

function readPalette(root: HTMLElement): FieldPalette {
  const style = getComputedStyle(root);
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const defaults = [
    '#e0694c',
    '#f1e6cf',
    '#d9a441',
    '#9c6d24',
    '#d4472a',
    '#eb9a85',
    '#7a8798',
    '#8f7bb3',
  ];
  return {
    colours: defaults.map((fallback, index) => token(`--pixel-${index + 1}`, fallback)),
    gas: [
      token('--pixel-gas-1', '#7c5ce0'),
      token('--pixel-gas-2', '#d04aa8'),
      token('--pixel-gas-3', '#3ea8a8'),
      token('--pixel-gas-4', '#d8412c'),
      token('--pixel-gas-5', '#e8853a'),
    ],
    pads: [
      token('--pixel-pad-1', '#86a07a'),
      token('--pixel-pad-2', '#5f7d57'),
      token('--pixel-pad-3', '#a9c09a'),
    ],
    ink: token('--pixel-ink', '#151412'),
    accent: token('--pixel-accent', '#c6d94a'),
    mono: token('--mono', 'monospace'),
  };
}

/**
 * Page text under the field, as rects in layer px. Each line of text is measured on its own, so a
 * centred heading is covered by its letters and not by the wider box around them. Anything well off
 * screen is skipped without being read, so a long transcript costs nothing for the part that is not
 * visible. Text inside the chat composer is excluded: it is frosted glass whose own opacity keeps
 * its text readable over a full-strength cell, so the creatures stay visible, blurred, behind it.
 * The chat's move form counts as one solid box with no margin: its short label and its controls
 * would otherwise dim a jagged patch of the field, and it sits close to the art beside it.
 */
function textRects(root: Element, layer: HTMLElement): Rect[] {
  const origin = layer.getBoundingClientRect();
  const height = window.innerHeight;
  const boxes: DOMRect[] = [];
  const tight: DOMRect[] = [];
  const range = document.createRange();
  const visit = (element: Element) => {
    if (element.matches('.chat-composer')) return;
    const box = element.getBoundingClientRect();
    if (!nearView(box.top, box.bottom, height)) return;
    if (element.matches('.chat-move')) {
      tight.push(box);
      return;
    }
    // Controls have no text node to measure, so their own box counts.
    if (element.matches('input, textarea, select, button')) {
      boxes.push(...element.getClientRects());
      return;
    }
    for (const node of element.childNodes) {
      if (node.nodeType === 3) {
        if (!node.textContent?.trim()) continue;
        range.selectNodeContents(node);
        boxes.push(...range.getClientRects());
      } else if (node instanceof Element) visit(node);
    }
  };
  visit(root);
  const rects: Rect[] = [];
  const add = (box: DOMRect, margin?: number) => {
    if (box.width === 0 || box.height === 0) return;
    rects.push({
      left: box.left - origin.left,
      top: box.top - origin.top,
      right: box.right - origin.left,
      bottom: box.bottom - origin.top,
      margin,
    });
  };
  for (const box of boxes) add(box);
  for (const box of tight) add(box, 0);
  return rects;
}

/**
 * Starts the field on a layer and canvas. Returns a handle; with no 2D context (jsdom, old
 * browsers) it returns a no-op handle and draws nothing. stop() removes every listener and timer.
 */
export function startPixelField(
  layer: HTMLElement,
  canvas: HTMLCanvasElement,
  initialProminent: boolean,
): FieldHandle {
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return NOOP_HANDLE;
  const root = document.documentElement;
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
  let reduced = reduce?.matches ?? false;
  let disposed = false;
  let target = initialProminent ? 1 : 0;
  // 0 is the dimmed state and 1 the prominent one. It eases between them, so it survives changes.
  let presence = target;
  let step = 0;
  let scene: Scene | null = null;
  let palette = readPalette(root);
  let ghost: Uint8Array | null = null;
  // The orbit eases toward its target, so a resize or a sidebar collapse glides, not jumps.
  let focus: Focus | null = null;
  let focusTarget: Focus | null = null;
  // The centre of the visible content area, in layer cells. The orbit never leaves it.
  let centre = { x: 0, y: 0 };
  let width = 0;
  let height = 0;
  let dpr = 1;
  let timer: number | undefined;
  let measureTimer: number | undefined;
  let dprQuery: MediaQueryList | null = null;

  const paint = () => {
    if (!scene || disposed) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = `500 ${PITCH / 2 + 1}px ${palette.mono}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const cell = PITCH - CELL_GAP * 2;
    const levels = { full: DIM_ALPHA + (1 - DIM_ALPHA) * presence, sparse: presence };
    scene.focus = focus;
    if (focus) {
      // Read by the browser check that the orbit is centred on the visible area.
      const o = orbitFor(scene);
      const text = [o.x, o.y, o.rx, o.ry].map((n) => n.toFixed(3)).join(',');
      if (layer.dataset.orbit !== text) layer.dataset.orbit = text;
      // The orbit is in cells of this size; the browser check converts it to px.
      if (layer.dataset.pitch !== String(PITCH)) layer.dataset.pitch = String(PITCH);
    }
    // Most cells share a colour with the one before, and a canvas state write is not free at this
    // cell count, so only changes are written.
    let style = '';
    let alpha = -1;
    for (const item of frameCells(scene, palette, step, { ghost, levels })) {
      const x = item.col * PITCH;
      const y = item.row * PITCH;
      if (item.fill) {
        // A translucent fill under a crisp glyph, as in the reference.
        const a = item.alpha * item.fillAlpha;
        if (a !== alpha) ctx.globalAlpha = alpha = a;
        if (item.fill !== style) ctx.fillStyle = style = item.fill;
        ctx.fillRect(x + CELL_GAP, y + CELL_GAP, cell, cell);
      }
      if (item.glyph) {
        if (item.alpha !== alpha) ctx.globalAlpha = alpha = item.alpha;
        if (item.color !== style) ctx.fillStyle = style = item.color;
        ctx.fillText(item.glyph, x + PITCH / 2, y + PITCH / 2);
      }
    }
    ctx.globalAlpha = 1;
  };

  const measure = () => {
    if (!scene || disposed) return;
    const { cols, rows } = scene;
    if (!shouldMeasure(target, presence)) {
      // A dimmed field draws every cell at the dim level whatever sits above it, so the page is not
      // read at all: a long transcript costs nothing here.
      ghost = null;
    } else {
      const content = document.querySelector('.main-content') ?? layer.parentElement;
      ghost = content ? buildGhostMask(textRects(content, layer), cols, rows) : null;
    }
    // The path depends only on the visible area, so reading the page can never move the fish.
    focusTarget = fixedOrbit(centre, cols, rows);
    if (!focus || reduced) focus = focusTarget;
  };

  const scheduleMeasure = () => {
    // Scrolling and streaming reach here often; a dimmed field has nothing to measure.
    if (measureTimer !== undefined || disposed || !shouldMeasure(target, presence)) return;
    measureTimer = window.setTimeout(() => {
      measureTimer = undefined;
      measure();
      paint();
    }, MEASURE_MS);
  };

  // Left edge: right of the sidebar on desktop, the full width when the sidebar stacks on mobile.
  const layout = () => {
    const sidebar = layer.parentElement?.querySelector<HTMLElement>(':scope > .sidebar');
    let left = 0;
    if (sidebar) {
      const box = sidebar.getBoundingClientRect();
      if (box.width < window.innerWidth * 0.5 && box.left <= 0.5) left = box.right;
    }
    layer.style.left = `${left}px`;
  };

  const sizeCanvas = () => {
    width = layer.clientWidth;
    height = layer.clientHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const cols = Math.ceil(width / PITCH);
    const rows = Math.ceil(height / PITCH);
    // The visible area is right of the sidebar and below the top bar. Read per layout, never on
    // scroll, so the centre does not follow the page.
    const bar = document.querySelector('.connection-bar');
    const inset = bar ? Math.max(0, bar.getBoundingClientRect().bottom) : 0;
    const left = Number.parseFloat(layer.style.left) || 0;
    const area = visibleCentre({ width: width + left, height }, left, inset);
    centre = { x: area.x, y: area.y };
    const theme = readTheme(root);
    // Only a theme change rebuilds the creatures. A resize keeps their state: positions are
    // functions of the step, so a new grid size just moves them in place.
    if (!scene || scene.theme !== theme) scene = createScene({ cols, rows, theme });
    else Object.assign(scene, { cols, rows });
  };

  const armDpr = () => {
    dprQuery?.removeEventListener('change', onDpr);
    dprQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`) ?? null;
    dprQuery?.addEventListener('change', onDpr);
  };
  const onDpr = () => {
    sizeCanvas();
    armDpr();
    measure();
    paint();
  };

  const tick = () => {
    step += 1;
    const stepMs = 1000 / STEP_HZ;
    if (focus && focusTarget) {
      const k = 0.18;
      const next = {
        x: focus.x + (focusTarget.x - focus.x) * k,
        y: focus.y + (focusTarget.y - focus.y) * k,
        rx: focus.rx + (focusTarget.rx - focus.rx) * k,
        ry: focus.ry + (focusTarget.ry - focus.ry) * k,
      };
      // Close enough: land exactly on the target so a settled orbit has no drift.
      const near = (a: number, b: number) => Math.abs(a - b) < 0.02;
      focus =
        near(next.x, focusTarget.x) &&
        near(next.y, focusTarget.y) &&
        near(next.rx, focusTarget.rx) &&
        near(next.ry, focusTarget.ry)
          ? focusTarget
          : next;
    }
    if (presence < target) presence = Math.min(target, presence + stepMs / RAMP_MS);
    else if (presence > target) presence = Math.max(target, presence - stepMs / RAMP_MS);
    paint();
  };
  const halt = () => {
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
  };
  const start = () => {
    if (reduced || timer !== undefined || disposed || document.hidden) return;
    timer = window.setInterval(tick, 1000 / STEP_HZ);
  };
  const onVisibility = () => (document.hidden ? halt() : start());
  const onMotion = () => {
    reduced = reduce?.matches ?? false;
    if (reduced) {
      halt();
      presence = target;
      // A still frame is the rest pose: hair at its crown-to-tip start and the eyes open.
      step = 0;
      paint();
    } else start();
  };

  const onResize = () => {
    layout();
    sizeCanvas();
    // A dimmed field reads no page; its orbit just follows the new centre.
    if (shouldMeasure(target, presence)) scheduleMeasure();
    else measure();
    paint();
  };
  const resizeObserver =
    typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onResize);
  resizeObserver?.observe(layer);
  // The layer sits right of the sidebar, so a collapse or expand changes where it should start.
  // Watching the sidebar's own size re-runs the layout, and so the orbit, as it moves.
  const sidebar = layer.parentElement?.querySelector(':scope > .sidebar');
  if (sidebar) resizeObserver?.observe(sidebar);
  if (!resizeObserver) window.addEventListener('resize', onResize);
  // Theme and mode live on the root's dataset. A switch rebuilds the palette and the creatures.
  const themeObserver = new MutationObserver(() => {
    palette = readPalette(root);
    sizeCanvas();
    measure();
    paint();
  });
  themeObserver.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-mode'] });
  // Text can appear, move or change; the scroll listener catches the window scrolling.
  const contentObserver = new MutationObserver(scheduleMeasure);
  contentObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  window.addEventListener('scroll', scheduleMeasure, { passive: true, capture: true });
  document.addEventListener('visibilitychange', onVisibility);
  reduce?.addEventListener?.('change', onMotion);
  armDpr();
  void document.fonts?.ready?.then(() => {
    scheduleMeasure();
    paint();
  });

  layout();
  sizeCanvas();
  palette = readPalette(root);
  measure();
  paint();
  start();

  return {
    setProminent(prominent) {
      target = prominent ? 1 : 0;
      if (reduced) {
        presence = target;
        measure();
        paint();
      } else {
        start();
        scheduleMeasure();
      }
    },
    stop() {
      disposed = true;
      halt();
      if (measureTimer !== undefined) window.clearTimeout(measureTimer);
      measureTimer = undefined;
      themeObserver.disconnect();
      contentObserver.disconnect();
      resizeObserver?.disconnect();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', scheduleMeasure, { capture: true });
      document.removeEventListener('visibilitychange', onVisibility);
      reduce?.removeEventListener?.('change', onMotion);
      dprQuery?.removeEventListener('change', onDpr);
      dprQuery = null;
    },
  };
}

export function PixelField({ prominent }: { prominent: boolean }) {
  const layerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const handle = useRef<FieldHandle | null>(null);
  const initial = useRef(prominent);
  // One lifecycle for the page: prominence changes go to the running field, which keeps its state.
  useEffect(() => {
    const layer = layerRef.current;
    const canvas = canvasRef.current;
    if (!layer || !canvas) return;
    handle.current = startPixelField(layer, canvas, initial.current);
    return () => {
      handle.current?.stop();
      handle.current = null;
    };
  }, []);
  useEffect(() => {
    handle.current?.setProminent(prominent);
  }, [prominent]);
  return (
    <div ref={layerRef} className="pixel-field" aria-hidden="true">
      <canvas ref={canvasRef} />
    </div>
  );
}
