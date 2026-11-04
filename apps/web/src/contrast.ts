/**
 * WCAG contrast, and a reader for the theme tokens in styles.css, so the checks on the pixel field's
 * colours run against the real tokens and not against copies of them.
 */

export type Rgb = [number, number, number];

/** `#rrggbb` or `rgb(r g b / a)` as channels 0 to 255, with alpha 0 to 1. */
export function parseColour(value: string): { rgb: Rgb; alpha: number } {
  const text = value.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(text);
  if (hex?.[1]) {
    const n = Number.parseInt(hex[1], 16);
    return { rgb: [(n >> 16) & 255, (n >> 8) & 255, n & 255], alpha: 1 };
  }
  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[/,]\s*([\d.]+%?))?\s*\)$/i.exec(
    text,
  );
  if (!fn) throw new Error(`Cannot read colour: ${value}`);
  const alpha =
    fn[4] === undefined
      ? 1
      : fn[4].endsWith('%')
        ? Number.parseFloat(fn[4]) / 100
        : Number.parseFloat(fn[4]);
  return { rgb: [Number(fn[1]), Number(fn[2]), Number(fn[3])], alpha };
}

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG contrast ratio of two opaque colours. */
export function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** `top` laid over `bottom` at `alpha`. */
export function over(top: Rgb, bottom: Rgb, alpha: number): Rgb {
  return [0, 1, 2].map((i) => (top[i] ?? 0) * alpha + (bottom[i] ?? 0) * (1 - alpha)) as Rgb;
}

/** The custom properties declared in the first rule that starts with `selector`. */
export function readTokens(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(selector);
  if (start < 0) throw new Error(`No rule starts with ${selector}`);
  const end = css.indexOf('\n}', start);
  const tokens: Record<string, string> = {};
  for (const match of css.slice(start, end).matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
    if (match[1] && match[2]) tokens[match[1]] = match[2].trim();
  }
  return tokens;
}
