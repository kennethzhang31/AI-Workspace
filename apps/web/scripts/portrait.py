#!/usr/bin/env python3
"""Builds apps/web/src/portrait-data.ts, the ASCII portrait behind the "Dream girl" theme.

Usage: python3 apps/web/scripts/portrait.py /path/to/photo.jpeg [out.ts]

Only derived data is committed; the source photo is never copied into the repository. The cut-out
is tuned for one portrait (long dark hair, a raised right hand, a light blurred backdrop):

  1. Background estimate: colours sampled from the top band, the upper left and right edges and a
     strip right of the arm, quantised into a few backdrop colours. A pixel far from all of them
     is subject (this catches all the hair).
  2. Skin is as pale as the backdrop, so colour alone cannot find it. Holes enclosed by the hair
     are filled (the face), and a few hand-placed polygons and an ellipse cover the hand, shoulder,
     neck and hairline, where skin meets backdrop.
  3. A median filter cleans the edge; a blur turns coverage into an edge falloff, so border cells
     are drawn fainter.

Each cell then gets a palette colour (median cut on the cells' mean colours, nudged toward a
rose pastel), a glyph from a brightness ramp, and where the luminance gradient is strong (eyes,
brows, lips, hairline, silhouette) a line glyph that follows the edge. Several sizes are emitted
so the page can pick the one that fits without resampling.

Per tier, each row has two strings. glyphs: one character per cell. tones: '.' for no cell, a
hex digit for a palette index at full strength, 'g'..'v' (16 + index) for the same colour on a
faint edge cell.
"""
import json
import math
import os
import sys

from PIL import Image, ImageChops, ImageDraw, ImageEnhance, ImageFilter

TIER_ROWS = [32, 40, 48, 56, 64, 72]
# Head, shoulder and the raised hand only: the tighter the crop, the more cells the face gets.
CROP = (20, 0, 497, 440)
# The winking eye (her right, the viewer's left: the larger, cleaner one), as a box in the source
# photo: lashes to lower lid, brow left out. Hand-tuned for this photo.
WINK_BOX = (146, 164, 202, 194)
PALETTE_SIZE = 16
RAMP = ' .:-=+*#%@'
EDGE_MIN = 0.14
STRAND_COUNT = 15  # strands across the portrait's width
STRAND_DEPTH = 0.7  # how much a strand lightens or darkens the hair colour
ROSE = (242, 184, 204)
HEX = '0123456789abcdefghijklmnopqrstuv'

# Hand-placed regions where skin is too close to the backdrop for colour to tell them apart.
SKIN_POLYGONS = [
    [(375, 242), (395, 228), (420, 220), (438, 226), (458, 242), (478, 252), (482, 270), (470, 292),
     (448, 330), (441, 370), (440, 420), (437, 470), (436, 540), (440, 617), (340, 617), (350, 400),
     (372, 330)],  # raised hand and forearm
    [(100, 470), (100, 400), (140, 340), (185, 325), (230, 335), (265, 380), (300, 450), (335, 490),
     (340, 617), (150, 617), (130, 560)],  # shoulder and chest
    [(150, 285), (270, 285), (285, 360), (150, 360)],  # neck
    [(90, 75), (150, 30), (230, 24), (285, 62), (300, 120), (90, 140)],  # crown of the hair
]
FACE_ELLIPSE = (112, 90, 290, 310)


def subject_mask(im):
    W, H = im.size
    half = im.resize((W // 2, H // 2), Image.BOX)
    w, h = half.size
    px = half.load()
    samples = []

    def sample(x0, y0, x1, y1):
        for y in range(int(y0), int(y1), 2):
            for x in range(int(x0), int(x1), 2):
                samples.append(px[x, y])

    sample(0, 0, w, h * 0.045)
    sample(0, 0, w * 0.1, h * 0.4)
    sample(w * 0.8, 0, w, h * 0.3)
    sample(w * 0.935, h * 0.5, w, h * 0.82)
    bins = {}
    for s in samples:
        bins.setdefault((s[0] // 10, s[1] // 10, s[2] // 10), []).append(s)
    backdrop = [tuple(sum(c) // len(v) for c in zip(*v)) for v in bins.values() if len(v) >= 4]

    def far(p):
        return min(math.dist(p, c) for c in backdrop) > 28

    m = Image.new('L', (w, h))
    mp = m.load()
    for y in range(h):
        for x in range(w):
            mp[x, y] = 255 if far(px[x, y]) else 0
    m = m.resize((W, H)).filter(ImageFilter.MedianFilter(5))
    inv = ImageChops.invert(m)
    ImageDraw.floodfill(inv, (2, 2), 128)  # what the backdrop reaches stays 128; holes stay 255
    m = ImageChops.lighter(m, inv.point(lambda v: 255 if v == 255 else 0))
    draw = ImageDraw.Draw(m)
    for poly in SKIN_POLYGONS:
        draw.polygon(poly, fill=255)
    draw.ellipse(FACE_ELLIPSE, fill=255)
    return m.filter(ImageFilter.MedianFilter(9))


def fill_holes(glyphs, tones, hair_ids):
    """Fill empty cells that have a cell on all four sides along their row and column (mask
    pinholes, such as where the hair meets the shoulder). Copies the left neighbour."""
    rows, cols = len(tones), len(tones[0])
    # A single empty cell with a cell on each side of it in its row is a gap in the mask, not an
    # outline: it would split a run of hair in two.
    for r in range(rows):
        line = list(tones[r])
        for c in range(1, cols - 1):
            if line[c] == '.' and line[c - 1] != '.' and line[c + 1] != '.':
                line[c] = line[c - 1]
                glyphs[r] = glyphs[r][:c] + ' ' + glyphs[r][c + 1:]
        tones[r] = ''.join(line)
    src = [list(t) for t in tones]
    for r in range(1, rows - 1):
        for c in range(1, cols - 1):
            if src[r][c] != '.':
                continue
            left = any(src[r][x] != '.' for x in range(c))
            right = any(src[r][x] != '.' for x in range(c + 1, cols))
            up = any(src[y][c] != '.' for y in range(r))
            down = any(src[y][c] != '.' for y in range(r + 1, rows))
            if left and right and up and down:
                # Only a true pinhole: a lit cell on at least three of the four sides, touching.
                near = [src[r][c - 1], src[r][c + 1], src[r - 1][c], src[r + 1][c]]
                lit = [i for i, t in enumerate(near) if t != '.']
                if len(lit) >= 3:
                    tones[r] = tones[r][:c] + src[r][c - 1 if near[0] != '.' else c + 1] + tones[r][c + 1:]
                    glyphs[r] = glyphs[r][:c] + ' ' + glyphs[r][c + 1:]
    # A faint cell is an edge cell. Where the soft mask dips inside the figure (hair meeting the
    # shoulder) a faint cell with lit cells on all four sides would read as a dark hole, so it
    # goes to full strength.
    src = [list(t) for t in tones]
    for r in range(1, rows - 1):
        for c in range(1, cols - 1):
            if HEX.index(src[r][c]) < 16 if src[r][c] != '.' else True:
                continue
            if all(src[y][x] != '.' for y, x in ((r, c - 1), (r, c + 1), (r - 1, c), (r + 1, c))):
                tones[r] = tones[r][:c] + HEX[HEX.index(src[r][c]) - 16] + tones[r][c + 1:]


def claim_edge_hair(glyphs, tones, hair_ids):
    """Cells at the far left of a row that the mask called skin or shadow, with hair right beside
    them, are hair: the shoulder keep-out clips the hair's outer edge. Left as they were they would
    stay put while the hair around them moves, and tear the outline."""
    cols = len(tones[0])
    for r, line in enumerate(tones):
        cells = list(line)
        i = 0
        while i < cols and cells[i] == '.':
            i += 1
        j = i
        while j < min(cols, i + 4) and cells[j] != '.' and HEX.index(cells[j]) % 16 not in hair_ids:
            j += 1
        if j == i or j >= cols or cells[j] == '.' or HEX.index(cells[j]) % 16 not in hair_ids:
            continue
        if i > cols * 0.2:
            continue
        for k in range(i, j):
            cells[k] = cells[j]
            glyphs[r] = glyphs[r][:k] + ' ' + glyphs[r][k + 1:]
        tones[r] = ''.join(cells)


def wink_patches(glyphs, tones, rows, cols, raw, hair_ids, lum_of, eye_x):
    """Alternate cells for the winking eye: half closed and closed, same box in cells as the open
    eye. The lid is skin (the commonest pale tone around the eye); the lash is the darkest tone
    in the eye. Closed is a thin curved lash line, half is the upper lid pulled down over it."""
    W, H = CROP[2] - CROP[0], CROP[3] - CROP[1]
    c0 = int((WINK_BOX[0] - CROP[0]) / W * cols)
    c1 = math.ceil((WINK_BOX[2] - CROP[0]) / W * cols)
    r0 = int(WINK_BOX[1] / H * rows)
    r1 = math.ceil(WINK_BOX[3] / H * rows)
    idx = lambda ch: HEX.index(ch) % 16
    ring = [
        idx(tones[r][c])
        for r in range(r0 - 1, r1 + 1)
        for c in range(c0 - 1, c1 + 1)
        if not (r0 <= r < r1 and c0 <= c < c1) and tones[r][c] != '.'
        and idx(tones[r][c]) not in hair_ids and lum_of(raw[idx(tones[r][c])]) > 150
    ]
    skin = max(set(ring), key=ring.count)
    inside = [idx(tones[r][c]) for r in range(r0, r1) for c in range(c0, c1) if tones[r][c] != '.']
    lash = min((i for i in inside if i not in hair_ids), key=lambda i: lum_of(raw[i]))
    h, w = r1 - r0, c1 - c0
    sk, la = HEX[skin], HEX[lash]
    # The lash spans the open eye as drawn: the brown cells (iris and upper lid) in the eye's
    # darkest row. The photo's thin eyeliner tails and the reddish corner cells don't count, or
    # the closed line comes out wider than the open eye looks.
    def brown(r, c):
        ch = tones[r][c]
        return ch != '.' and idx(ch) not in hair_ids and lum_of(raw[idx(ch)]) < 110

    best = max(range(r0, r1), key=lambda r: sum(brown(r, c) for c in range(c0, c1)))
    cells = [c - c0 for c in range(c0, c1) if brown(best, c)]
    if cells:
        fl, fr = min(cells), max(cells) + 1
    else:
        fl = (eye_x[0] - CROP[0]) / W * cols - c0
        fr = (eye_x[1] + 1 - CROP[0]) / W * cols - c0

    open_grid = [[(glyphs[r0 + r][c0 + c], tones[r0 + r][c0 + c]) for c in range(w)] for r in range(h)]

    def eyeish(r, c):
        """A cell of the eye itself (iris, lash, reddish corner): darker than the lid skin."""
        ch = tones[r0 + r][c0 + c]
        return ch != '.' and idx(ch) not in hair_ids and lum_of(raw[idx(ch)]) < 150

    def blank():
        # Only the eye's own cells become lid; the skin texture around it stays, so the closed
        # eye is no wider than the open one.
        return [[(' ', sk) if eyeish(r, c) else open_grid[r][c] for c in range(w)] for r in range(h)]

    def lash_row(grid, row, raised_row):
        """Draw the lash across [fl, fr]: a cell mostly inside is a dark cell, one only partly
        inside is a short glyph on skin, so the line ends where the eye does."""
        for c in range(w):
            cover = min(c + 1, fr) - max(c, fl)
            if cover < 0.25:
                continue
            r = raised_row if c == math.floor(fl) else row
            if cover >= 0.65:
                grid[r][c] = ('\\' if r == raised_row and raised_row != row else '_', la)
            else:
                grid[r][c] = ("'" if r == raised_row and raised_row != row else '_', sk)

    closed = blank()
    mid = min(h - 1, round(h * 0.55))
    # The outer corner (the left end) sits a row higher, the lid's upturn.
    lash_row(closed, mid, max(0, mid - 1) if h >= 3 and fr - fl >= 3 else mid)
    half = [row[:] for row in open_grid]
    lid = max(0, round(h * 0.4) - 1)
    for r in range(lid):
        half[r] = [(' ', sk) if eyeish(r, c) else half[r][c] for c in range(w)]
    for c in range(w):
        if min(c + 1, fr) - max(c, fl) >= 0.25:
            half[lid][c] = ('-', la)
        elif half[lid][c][1] != sk:
            half[lid][c] = (' ', sk)

    def pack(grid):
        return {'glyphs': [''.join(g for g, _ in row) for row in grid],
                'tones': [''.join(t for _, t in row) for row in grid]}

    return {'col': c0, 'row': r0, 'cols': w, 'rows': h, 'half': pack(half), 'closed': pack(closed)}


# How far colours lean toward the rose accent, how much saturation is added back, and how much
# the palest tones are pulled down, so skin stays warm instead of washing out to white.
ROSE_BLEND = 0.06
SATURATION = 1.35
HIGHLIGHT_CAP = 0.84


def nudge(c):
    """Lift the darks off the plum page, keep skin saturated, and lean slightly toward the rose accent."""
    lum = (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255
    lift = max(0.0, 0.34 - lum) * 0.55
    grey = lum * 255
    # Above this luminance, scale toward HIGHLIGHT_CAP so near-white skin keeps some colour.
    dim = 1.0 - max(0.0, lum - 0.7) / 0.3 * (1.0 - HIGHLIGHT_CAP)
    out = []
    for i, v in enumerate(c):
        v = grey + (v - grey) * SATURATION
        v = v * dim
        v = v + (255 - v) * lift
        v = v * (1 - ROSE_BLEND) + ROSE[i] * ROSE_BLEND
        out.append(max(0, min(255, round(v))))
    return tuple(out)


def main():
    src = sys.argv[1]
    dest = sys.argv[2] if len(sys.argv) > 2 else 'apps/web/src/portrait-data.ts'
    im = Image.open(src).convert('RGB')
    W, H = im.size
    mask = subject_mask(im)
    # Horizontal extent of the open winking eye: where the box has dark pixels (lash, iris).
    lum_src = im.convert('L')
    dark_x = [x for x in range(WINK_BOX[0] - 8, WINK_BOX[2] + 8)
              for y in range(WINK_BOX[1] + 4, WINK_BOX[3]) if lum_src.getpixel((x, y)) < 110]
    eye_x = (min(dark_x), max(dark_x))
    # Hair is the subject minus every skin region and anything pale (skin highlights, rings). The
    # crown polygon is hair, so it is not subtracted. The page moves hair cells and holds the rest.
    hair = mask.copy()
    keep = ImageDraw.Draw(hair)
    for poly in SKIN_POLYGONS[:3]:
        keep.polygon(poly, fill=0)
    keep.ellipse(FACE_ELLIPSE, fill=0)
    hair = ImageChops.multiply(hair, im.convert('L').point(lambda v: 255 if v < 190 else 0))
    # Silhouette cut from the full photo; the crop below keeps only the upper part.
    # Local contrast and a touch of colour, so a face survives being cut into 14px cells.
    im = ImageEnhance.Contrast(im).enhance(1.3)
    im = ImageEnhance.Color(im).enhance(1.15)
    im = im.filter(ImageFilter.UnsharpMask(radius=8, percent=260, threshold=1))
    im, mask, hair = im.crop(CROP), mask.crop(CROP), hair.crop(CROP)
    W, H = im.size
    soft = mask.filter(ImageFilter.GaussianBlur(4))
    luma = im.convert('L')

    def cells_for(rows):
        cols = round(rows * W / H)
        # Mean colour of the subject pixels in each cell, via a premultiplied box resize.
        prem = ImageChops.multiply(im, Image.merge('RGB', (mask, mask, mask)))
        sum_img = prem.resize((cols, rows), Image.BOX)
        cov_img = mask.resize((cols, rows), Image.BOX)
        soft_img = soft.resize((cols, rows), Image.BOX)
        hair_img = hair.resize((cols, rows), Image.BOX)
        hp = hair_img.load()
        fine = luma.resize((cols * 3, rows * 3), Image.BOX)
        fp = fine.load()
        fw, fh = fine.size

        def g(x, y):
            return fp[max(0, min(fw - 1, x)), max(0, min(fh - 1, y))] / 255

        sp, cp, sf = sum_img.load(), cov_img.load(), soft_img.load()
        grid = []
        for r in range(rows):
            line = []
            for c in range(cols):
                cov = cp[c, r] / 255
                if cov < 0.5 or sf[c, r] < 110:
                    line.append(None)
                    continue
                rgb = tuple(min(255, round(v / max(cov, 1e-3))) for v in sp[c, r])
                best = (0.0, 0.0, 0.0)
                for fy in range(r * 3, r * 3 + 3):
                    for fx in range(c * 3, c * 3 + 3):
                        gx = (g(fx + 1, fy - 1) + 2 * g(fx + 1, fy) + g(fx + 1, fy + 1)
                              - g(fx - 1, fy - 1) - 2 * g(fx - 1, fy) - g(fx - 1, fy + 1)) / 4
                        gy = (g(fx - 1, fy + 1) + 2 * g(fx, fy + 1) + g(fx + 1, fy + 1)
                              - g(fx - 1, fy - 1) - 2 * g(fx, fy - 1) - g(fx + 1, fy - 1)) / 4
                        mag = math.hypot(gx, gy)
                        if mag > best[0]:
                            best = (mag, gx, gy)
                faint = sf[c, r] < 200
                is_hair = hp[c, r] > 140
                strand = 0.0
                if is_hair:
                    # Wavy strands of light and dark running down the hair, laid out in the
                    # portrait's own proportions so every size gets the same pattern. The photo's
                    # hair is too even for a sideways sway to show, and strands make it show.
                    ph = 2 * math.pi * (c / cols * STRAND_COUNT + r / rows * 1.4
                                        + 0.5 * math.sin(2 * math.pi * r / rows * 1.3))
                    strand = math.sin(ph)
                    rgb = tuple(max(0, min(255, round(v * (1 + STRAND_DEPTH * strand)))) for v in rgb)
                line.append((rgb, best, faint, is_hair, strand))
            grid.append(line)
        return cols, grid

    tiers = [cells_for(rows) for rows in TIER_ROWS]
    # One shared palette, from the largest tier's cell colours.
    big_cols, big = tiers[-1]
    flat_hair = [cell[0] for line in big for cell in line if cell and cell[3]]
    flat = [cell[0] for line in big for cell in line if cell and not cell[3]]

    def lum_of(c):
        return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]

    def quantise(colours, n):
        if not colours:
            return []
        swatch = Image.new('RGB', (len(colours), 1))
        swatch.putdata(colours)
        q = swatch.quantize(n, method=Image.Quantize.MEDIANCUT)
        pal = q.getpalette()
        return [tuple(pal[i * 3 : i * 3 + 3]) for i in range(min(n, len(q.getcolors())))]

    # Hair has its own palette entries and nothing else uses them, so the page can tell hair from
    # the cell's colour alone and the data needs no extra flag. The few vivid cells (lips, rings)
    # and the pale skin also get their own budgets, so the big areas do not swallow them.
    vivid = [c for c in flat if max(c) - min(c) > 80 and lum_of(c) > 60]
    vset = set(vivid)
    rest = [c for c in flat if c not in vset]
    raw = quantise(vivid, 3) + quantise([c for c in rest if lum_of(c) < 100], 2)
    raw += quantise([c for c in rest if lum_of(c) >= 100], 5)
    hair_start = len(raw)
    raw += quantise(flat_hair, PALETTE_SIZE - hair_start)
    hair_ids = list(range(hair_start, len(raw)))
    other_ids = list(range(hair_start))
    palette = [nudge(c) for c in raw]

    def nearest(rgb, is_hair):
        return min(hair_ids if is_hair else other_ids, key=lambda i: math.dist(rgb, raw[i]))

    out_tiers = []
    for rows, (cols, grid) in zip(TIER_ROWS, tiers):
        glyphs, tones = [], []
        for line in grid:
            gl, tn = '', ''
            for cell in line:
                if cell is None:
                    gl += ' '
                    tn += '.'
                    continue
                rgb, (mag, gx, gy), faint, is_hair, strand = cell
                lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]
                # The fill carries the tone, so the glyph adds shading: on pale cells denser
                # means darker (eye sockets, lips, nostrils); on dark hair denser means a highlight.
                if lum >= 105:
                    t = max(0.0, min(1.0, (250 - lum) / 120)) ** 0.7
                else:
                    t = max(0.0, min(1.0, (lum - 40) / 65)) * 0.7
                glyph = RAMP[min(len(RAMP) - 1, int(t * len(RAMP)))]
                if is_hair and strand > 0.55 and mag <= EDGE_MIN:
                    glyph = '|'
                if mag > EDGE_MIN:
                    ax, ay = abs(gx), abs(gy)
                    if ax > 2 * ay:
                        glyph = '|'
                    elif ay > 2 * ax:
                        glyph = '-'
                    else:
                        glyph = '/' if gx * gy > 0 else '\\'
                idx = nearest(rgb, is_hair)
                gl += glyph
                tn += HEX[idx + (16 if faint else 0)]
            glyphs.append(gl)
            tones.append(tn)
        fill_holes(glyphs, tones, hair_ids)
        claim_edge_hair(glyphs, tones, hair_ids)
        out_tiers.append({'rows': rows, 'cols': cols, 'glyphs': glyphs, 'tones': tones})
        out_tiers[-1]['wink'] = wink_patches(glyphs, tones, rows, cols, raw, hair_ids, lum_of, eye_x)

    hexes = ['#%02x%02x%02x' % c for c in palette]
    body = (
        '// Generated by apps/web/scripts/portrait.py from a supplied photo. Do not edit by hand.\n'
        '// Only derived data lives here; the photo itself is not part of the repository.\n'
        '// Each tier is the same portrait at a different size (rows x cols cells). `glyphs` is one\n'
        "// character per cell; `tones` is '.' for no cell, a hex digit for a palette index, and\n"
        "// 'g'..'v' (16 + index) for that colour on a faint edge cell.\n"
        f'export const PORTRAIT_PALETTE: readonly string[] = {json.dumps(hexes)};\n'
        '/** Palette indices used only by hair cells. The page flows these and holds every other cell. */\n'
        f'export const PORTRAIT_HAIR: readonly number[] = {json.dumps(hair_ids)};\n'
        '/** Cells of the winking eye in the same coordinates as the tier, in its half closed and closed states. */\n'
        'export interface PortraitWink {\n  col: number;\n  row: number;\n  cols: number;\n  rows: number;\n  half: { glyphs: readonly string[]; tones: readonly string[] };\n  closed: { glyphs: readonly string[]; tones: readonly string[] };\n}\n'
        'export interface PortraitTier {\n  rows: number;\n  cols: number;\n  glyphs: readonly string[];\n  tones: readonly string[];\n  wink: PortraitWink;\n}\n'
        'export const PORTRAIT_TIERS: readonly PortraitTier[] = '
        + '[\n'
        + ',\n'.join(json.dumps(t, separators=(',', ':')) for t in out_tiers)
        + '\n];\n'
    )
    with open(dest, 'w') as f:
        f.write(body)
    print(dest, len(body), 'bytes', [(t['rows'], t['cols']) for t in out_tiers], 'hair', hair_ids)
    # Preview: palette-coloured glyph sheet of the largest tier, for checking the cut-out.
    if len(sys.argv) > 3:
        tier = out_tiers[int(os.environ.get('PREVIEW_TIER', -1))]
        cw = 14
        sheet = Image.new('RGB', (tier['cols'] * cw, tier['rows'] * cw), (22, 12, 28))
        d = ImageDraw.Draw(sheet)
        for r in range(tier['rows']):
            for c in range(tier['cols']):
                ch = tier['tones'][r][c]
                if ch == '.':
                    continue
                i = HEX.index(ch) % 16
                d.rectangle((c * cw + 1, r * cw + 1, c * cw + cw - 2, r * cw + cw - 2), fill=(60, 110, 200) if os.environ.get('HAIRVIS') and i in hair_ids else palette[i])
                d.text((c * cw + 2, r * cw), tier['glyphs'][r][c], fill=(20, 8, 26))
        sheet.save(sys.argv[3])


main()
