"""
picture_art: take the artwork from a picture of the part and lay it flat on the die outline, with plain rules (no AI model).

Engineering drawings often dimension the die in one view and show the artwork as a separate picture, sometimes tilted
(an isometric 3D view). A flat part seen at any angle is an "affine" copy of itself (moved, scaled, turned, slanted), so
the picture can be laid flat exactly:

  1. Outline fit. Line up the picture's silhouette with the die outline (centre, spread, then every turn, keep the best
     overlap). A picture that cannot be made to cover the die outline is not the part and is ignored.
  2. Hole fit. Where the die has three or more holes that show in the picture, refine so the hole centres coincide.
  3. Lay flat. Resample the picture in the die view's coordinates, keep only what is inside the cut lines, and (3D views
     only) paint over the thin dark rims a 3D view draws along every edge.

The result is a picture for the editor to trace into vector colour areas. It is only as sharp as the drawing's picture.
Needs: poppler (pdftoppm), python3 with numpy and pillow.
"""
import os, subprocess, tempfile
import numpy as np
from PIL import Image, ImageDraw

WHITE = 245              # a pixel with every channel at least this is background
MIN_OVERLAP = 0.93       # the picture's silhouette must cover the die outline at least this well
KEEP_SHAPE = (0.015, 0.12)  # a flat picture this far off the die's shape keeps its own proportions (see keep_proportions)
MAX_SLANT = 2.2          # a view stretched more than this one way than the other is not believed (isometric is 1.73)
RIM_IN = 0.05            # 3D views: this much along every cut edge is edge shading, not art
EDGE_IN = 0.02           # a mark wholly this close to the cut edge is not printed art (a die cannot hold it)


# ---- small raster helpers --------------------------------------------------------------------------------------------
def _neighbours(m):
    """The four shifted copies of a 2-D (or 3-D) array, without wrapping round the edges."""
    out = []
    for axis, step in ((0, 1), (0, -1), (1, 1), (1, -1)):
        s = np.roll(m, step, axis=axis)
        edge = [slice(None)] * m.ndim
        edge[axis] = 0 if step == 1 else -1
        s[tuple(edge)] = 0
        out.append(s)
    return out


def _erode(m, n):
    for _ in range(n):
        for s in _neighbours(m):
            m = m & s
    return m


def _regions(mask):
    """4-connected regions of a boolean mask -> [(pixel count, ys, xs, touches the border)], biggest first (run based)."""
    h, w = mask.shape
    parent, runs, prev = [], [], []

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]; i = parent[i]
        return i
    for y in range(h):
        edges = np.flatnonzero(np.diff(np.concatenate(([0], mask[y].astype(np.int8), [0]))))
        cur, j = [], 0
        for x0, x1 in zip(edges[0::2], edges[1::2]):
            i = len(parent); parent.append(i); runs.append((y, x0, x1)); cur.append((x0, x1, i))
            while j < len(prev) and prev[j][1] <= x0:
                j += 1
            k = j
            while k < len(prev) and prev[k][0] < x1:
                a, b = find(i), find(prev[k][2])
                if a != b:
                    parent[a] = b
                k += 1
        prev = cur
    groups = {}
    for i, r in enumerate(runs):
        groups.setdefault(find(i), []).append(r)
    out = []
    for g in groups.values():
        ys = np.concatenate([np.full(x1 - x0, y) for y, x0, x1 in g])
        xs = np.concatenate([np.arange(x0, x1) for y, x0, x1 in g])
        edge = ys.min() == 0 or xs.min() == 0 or ys.max() == h - 1 or xs.max() == w - 1
        out.append((len(ys), ys, xs, edge))
    return sorted(out, key=lambda r: -r[0])


def silhouettes(img):
    """-> (filled outline of the biggest thing in the picture, that thing without its white insides, [white insides])."""
    rgb = np.asarray(img.convert('RGB'))
    ink = rgb.min(axis=2) < WHITE
    background = np.zeros_like(ink)
    for n, ys, xs, edge in _regions(~ink):
        if edge:
            background[ys, xs] = True
    things = _regions(~background)
    if not things:
        return None, None, []
    filled = np.zeros_like(ink)
    filled[things[0][1], things[0][2]] = True
    holes = [(n, xs.mean() + 0.5, ys.mean() + 0.5) for n, ys, xs, edge in _regions(~ink & filled) if not edge and n >= 40]
    return filled, filled & ink, holes


def raster(loops, box, step, size, ss=1):
    """Even-odd fill of closed loops (page points) on a grid starting at box, `step` points a pixel -> coverage 0..1."""
    w, h = size
    acc = np.zeros((h * ss, w * ss), dtype=bool)
    for pts in loops:
        im = Image.new('1', (w * ss, h * ss), 0)
        ImageDraw.Draw(im).polygon([((x - box[0]) / step * ss, (y - box[1]) / step * ss) for x, y in pts], fill=1)
        acc ^= np.asarray(im, dtype=bool)
    if ss == 1:
        return acc.astype(float)
    return acc.reshape(h, ss, w, ss).mean(axis=(1, 3))


# ---- fitting the picture to the die ----------------------------------------------------------------------------------
class Die:
    def __init__(self, loops):
        self.loops = loops                                           # [outer, hole, hole, ...] as point lists
        pts = np.array(loops[0])
        self.box = (pts[:, 0].min(), pts[:, 1].min(), pts[:, 0].max(), pts[:, 1].max())
        w, h = self.box[2] - self.box[0], self.box[3] - self.box[1]
        pad = 0.15 * max(w, h)
        self.step = (max(w, h) + 2 * pad) / 500
        self.grid = (self.box[0] - pad, self.box[1] - pad)
        size = (int((w + 2 * pad) / self.step) + 1, int((h + 2 * pad) / self.step) + 1)
        self.filled = raster(loops[:1], self.grid, self.step, size) > 0.5
        self.holed = raster(loops, self.grid, self.step, size) > 0.5
        ys, xs = np.nonzero(self.filled)
        p = np.stack([self.grid[0] + (xs + 0.5) * self.step, self.grid[1] + (ys + 0.5) * self.step], axis=1)
        self.centre, self.spread = p.mean(axis=0), np.cov(p.T)
        self.holes = []
        for l in loops[1:]:
            m = raster([l], self.grid, self.step, size) > 0.5
            ys, xs = np.nonzero(m)
            if len(ys):
                self.holes.append((m.sum() * self.step ** 2, np.array([self.grid[0] + (xs.mean() + 0.5) * self.step,
                                                                         self.grid[1] + (ys.mean() + 0.5) * self.step])))

    def look(self, mask, pts):
        """The die mask's value at page points (outside the grid is empty)."""
        ix = np.floor((pts[:, 0] - self.grid[0]) / self.step).astype(int)
        iy = np.floor((pts[:, 1] - self.grid[1]) / self.step).astype(int)
        ok = (ix >= 0) & (iy >= 0) & (ix < mask.shape[1]) & (iy < mask.shape[0])
        out = np.zeros(len(pts), dtype=bool)
        out[ok] = mask[iy[ok], ix[ok]]
        return out


def _root(m):
    v, q = np.linalg.eigh(m)
    return q @ np.diag(np.sqrt(np.maximum(v, 1e-12))) @ q.T


def _slant(a):
    s = np.linalg.svd(a, compute_uv=False)
    return s[0] / max(s[1], 1e-9)


class Picture:
    def __init__(self, filled, shown):
        self.filled, self.shown = filled, shown
        ys, xs = np.nonzero(filled)
        p = np.stack([xs + 0.5, ys + 0.5], axis=1)
        self.centre, self.spread = p.mean(axis=0), np.cov(p.T)
        k = max(1, int(max(filled.shape) / 240))
        gy, gx = np.mgrid[0:filled.shape[0]:k, 0:filled.shape[1]:k]
        self.pts = np.stack([gx.ravel() + 0.5, gy.ravel() + 0.5], axis=1)
        self.f = filled[gy.ravel(), gx.ravel()]
        self.s = shown[gy.ravel(), gx.ravel()]
        self.area = filled.sum()

    def overlap(self, die, a, t):
        """How well die point d -> picture point a d + t lines the two up: (outline overlap, overlap counting holes)."""
        d = (self.pts - t) @ np.linalg.inv(a).T
        out = []
        for dm, pm in ((die.filled, self.f), (die.holed, self.s)):
            inside = die.look(dm, d)
            both = (inside & pm).sum()
            # die area that falls off the picture counts against the fit too
            whole = abs(np.linalg.det(a)) * dm.sum() * die.step ** 2 / max(1, self.area / max(1, self.f.sum()))
            union = whole + pm.sum() - both
            out.append(both / max(union, 1e-9))
        return min(out[0], 1.0), min(out[1], 1.0)


def fit(die, pic, hole_centres):
    """-> dict(a, t, overlap, holes_matched, miss_px) or None."""
    up, down = _root(pic.spread), np.linalg.inv(_root(die.spread))
    tries = []
    for deg in range(0, 360):
        r = np.radians(deg)
        a = up @ np.array([[np.cos(r), -np.sin(r)], [np.sin(r), np.cos(r)]]) @ down
        if _slant(a) > MAX_SLANT:
            continue
        t = pic.centre - a @ die.centre
        f, h = pic.overlap(die, a, t)
        tries.append((f, h, a, t))
    if not tries:
        return None
    best_f = max(x[0] for x in tries)
    close = [x for x in tries if x[0] >= best_f - 0.015]
    best_h = max(x[1] for x in close)
    close = [x for x in close if x[1] >= best_h - 0.006]
    # a symmetrical part fits several ways round: take the one that keeps "up" on the die pointing up in the picture,
    # and among those the least stretched
    def upright(x):
        v = x[2] @ np.array([0.0, -1.0])
        return (round(float(np.arctan2(abs(v[0]), -v[1])), 1), _slant(x[2]))
    f, h, a, t = min(close, key=upright)

    # polish: small changes to all six numbers while the overlap improves
    p = np.concatenate([a.ravel(), t])
    unit = np.sqrt(abs(np.linalg.det(a)))
    span = max(die.box[2] - die.box[0], die.box[3] - die.box[1])
    score = f + h
    for scale in (0.02, 0.01, 0.005, 0.0025):
        for _ in range(3):
            moved = False
            for i in range(6):
                for sign in (1, -1):
                    q = p.copy()
                    q[i] += sign * scale * (unit if i < 4 else unit * span * 0.5)
                    ff, hh = pic.overlap(die, q[:4].reshape(2, 2), q[4:])
                    if ff + hh > score + 1e-5:
                        p, score, f, h, moved = q, ff + hh, ff, hh, True
            if not moved:
                break
    a, t = p[:4].reshape(2, 2), p[4:]

    # holes: pair each die hole with the white inside of the picture that lands on it, then solve for exact centres
    pairs = []
    reach = 0.04 * span * unit
    for area, c in die.holes:
        want = a @ c + t
        expect = area * abs(np.linalg.det(a))
        near = [(np.hypot(x - want[0], y - want[1]), x, y) for n, x, y in hole_centres if 0.4 < n / max(expect, 1) < 1.8]
        near = [q for q in near if q[0] <= reach]
        if near:
            d, x, y = min(near)
            pairs.append((c, np.array([x, y])))
    miss, matched = None, 0
    if len(pairs) >= 3:
        m = np.array([[c[0], c[1], 1] for c, _ in pairs])
        if np.linalg.matrix_rank(m - m.mean(axis=0), tol=0.02 * span) >= 2:
            sol = np.linalg.lstsq(m, np.array([q for _, q in pairs]), rcond=None)[0]
            a2, t2 = sol[:2].T, sol[2]
            f2, h2 = pic.overlap(die, a2, t2)
            res = np.linalg.norm(m @ sol - np.array([q for _, q in pairs]), axis=1)
            if f2 >= f - 0.015 and res.max() <= reach / 2:
                a, t, f, h, matched, miss = a2, t2, f2, h2, len(pairs), float(res.max())
    return {'a': a, 't': t, 'overlap': float(f), 'with_holes': float(h), 'matched': matched, 'miss': miss}


# ---- laying it flat --------------------------------------------------------------------------------------------------
def flatten(img, die, a, t, fit_scale, rim):
    """The picture in die-view coordinates, clipped to the cut lines -> (RGBA image, pixels per true inch)."""
    along = np.linalg.svd(a, compute_uv=False)[0] * 72 / fit_scale     # picture pixels per true inch, sharpest direction
    # a little finer than the source: much more only blurs it, and the tracer then averages it back down
    ppi = int(min(600, max(250, round(along * 1.25 / 50) * 50)))
    step = 72.0 / (ppi * fit_scale)                                    # die-view points per output pixel
    x0, y0, x1, y1 = die.box
    w, h = int(np.ceil((x1 - x0) / step)), int(np.ceil((y1 - y0) / step))
    m = a * step
    o = a @ np.array([x0, y0]) + t
    flat = img.convert('RGB').transform((w, h), Image.AFFINE, (m[0, 0], m[0, 1], o[0], m[1, 0], m[1, 1], o[1]),
                                        resample=Image.BICUBIC, fillcolor=(255, 255, 255))
    rgb = np.array(flat)
    cover = raster(die.loops, (x0, y0), step, (w, h), ss=4)
    if rim:
        inside = cover > 0.02
        good = _erode(cover > 0.98, max(2, int(round(RIM_IN * ppi))))
        out = rgb.copy()
        for _ in range(int(RIM_IN * ppi) * 6):
            todo = inside & ~good
            if not todo.any():
                break
            for pixels, ok in zip(_neighbours(out), _neighbours(good)):
                take = todo & ok & ~good
                out[take] = pixels[take]
                good = good | take
        rgb = out
    return Image.fromarray(np.dstack([rgb, (cover * 255).round().astype(np.uint8)]), 'RGBA'), ppi


def flat_colours(rgba, limit=10):
    """The flat colours of the art: the colours that cover whole areas (edge blends are left out) -> [(hex, share)]."""
    a = np.asarray(rgba)
    rgb, alpha = a[..., :3].astype(int), a[..., 3]
    even = alpha > 250
    for s in _neighbours(rgb):
        even &= np.abs(rgb - s).max(axis=2) <= 10
    px = rgb[even]
    if not len(px):
        return []
    keys, inverse, counts = np.unique(px // 8, axis=0, return_inverse=True, return_counts=True)
    sums = np.zeros((len(keys), 3))
    np.add.at(sums, inverse.ravel(), px)
    groups = []                                                       # [count, colour sum]
    for i in np.argsort(-counts):
        c = sums[i] / counts[i]
        for g in groups:
            if np.linalg.norm(c - g[1] / g[0]) < 48:
                g[0] += counts[i]; g[1] += sums[i]
                break
        else:
            groups.append([counts[i], sums[i].copy()])
    total = len(px)
    out = []
    for n, s in sorted(groups, key=lambda g: -g[0]):
        c = (s / n).round().astype(int)
        share = n / total
        if share < 0.0004 or (c.min() >= WHITE and share < 0.005):
            continue
        out.append(('#%02x%02x%02x' % tuple(c), round(float(share), 4)))
    return out[:limit]


def drop_edge_marks(rgba, ppi):
    """Paint out marks that lie wholly along the cut edge: the frame drawn round a picture on the drawing, and slivers left
    by fitting it to the die. A mark that reaches further in than EDGE_IN is art and is left whole. -> (image, pixels)"""
    a = np.array(rgba)
    rgb = a[..., :3].astype(int)
    inside = a[..., 3] > 8
    px = rgb[a[..., 3] > 250]
    if not len(px):
        return rgba, 0
    q = px // 16
    code = q[:, 0] * 256 + q[:, 1] * 16 + q[:, 2]
    ground = np.median(px[code == np.bincount(code).argmax()], axis=0)
    ink = (np.abs(rgb - ground).max(axis=2) > 24) & inside
    core = _erode(a[..., 3] > 200, max(2, int(round(EDGE_IN * ppi))))
    art = ink & core
    while True:                                            # everything joined to a mark further in is art too
        grown = art.copy()
        for near in _neighbours(art):
            grown |= near
        grown &= ink
        if (grown == art).all():
            break
        art = grown
    stray = ink & ~art
    if not stray.any():
        return rgba, 0
    a[..., :3][stray] = ground.round().astype(np.uint8)
    return Image.fromarray(a, 'RGBA'), int(stray.sum())


def keep_proportions(images, kx, ky):
    """The die view and the picture are not quite the same shape. Stretching the picture to fit turns its circles into
    ovals, so the art is put back to its own proportions about the middle (kx, ky: one of them below 1) and its background
    is carried out to the cut line. -> the images again, same size, same cut-out (alpha)."""
    out = []
    for img in images:
        if img is None:
            out.append(None)
            continue
        a = np.array(img)
        rgb, alpha = a[..., :3].copy(), a[..., 3]
        known = alpha > 250                                  # outside the cut line: borrow the nearest art first
        for _ in range(max(rgb.shape[:2])):
            if known.all():
                break
            for pixels, ok in zip(_neighbours(rgb), _neighbours(known)):
                take = ~known & ok
                rgb[take] = pixels[take]
                known = known | take
        h, w = alpha.shape
        nw, nh = max(1, int(round(w * kx))), max(1, int(round(h * ky)))
        small = np.asarray(Image.fromarray(rgb).resize((nw, nh), Image.LANCZOS))
        left, top = (w - nw) // 2, (h - nh) // 2
        full = np.pad(small, ((top, h - nh - top), (left, w - nw - left), (0, 0)), mode='edge')
        # what was carried out, and the old edge just inside it, is made one even background colour: otherwise the faint
        # line that was along the old edge now shows inside the part
        q = full.reshape(-1, 3) // 16
        code = q[:, 0].astype(int) * 256 + q[:, 1].astype(int) * 16 + q[:, 2]
        ground = np.median(full.reshape(-1, 3)[code == np.bincount(code).argmax()], axis=0)
        band = np.zeros((h, w), bool)
        reach = 10
        for pad, rows in ((top, True), (h - nh - top, False)):
            if pad:
                band[:pad + reach if rows else 0, :] = True
                if not rows:
                    band[h - pad - reach:, :] = True
        for pad, first in ((left, True), (w - nw - left, False)):
            if pad:
                if first:
                    band[:, :pad + reach] = True
                else:
                    band[:, w - pad - reach:] = True
        full = full.copy()
        full[band & (np.abs(full.astype(int) - ground).max(axis=2) <= 24)] = ground.round().astype(np.uint8)
        out.append(Image.fromarray(np.dstack([full, alpha]), 'RGBA'))
    return out


# ---- the whole job ---------------------------------------------------------------------------------------------------
def render(pdf, page, box, dpi):
    s = dpi / 72.0
    x, y = max(0, int(box[0] * s) - 3), max(0, int(box[1] * s) - 3)
    w, h = int((box[2] - box[0]) * s) + 7, int((box[3] - box[1]) * s) + 7
    with tempfile.TemporaryDirectory() as td:
        base = os.path.join(td, 'c')
        subprocess.run(['pdftoppm', '-png', '-r', str(dpi), '-f', str(page), '-l', str(page), '-singlefile',
                        '-x', str(x), '-y', str(y), '-W', str(w), '-H', str(h), pdf, base], check=True, capture_output=True)
        return Image.open(base + '.png').convert('RGB')


def best_view(views, loops, fit_scale):
    """views = [(PIL image, label)]. -> the best-fitting one laid flat, or None."""
    die = Die(loops)
    found = []
    for img, label in views:
        filled, shown, holes = silhouettes(img)
        if filled is None or filled.sum() < 2000:
            continue
        r = fit(die, Picture(filled, shown), holes)
        if not r or r['overlap'] < MIN_OVERLAP:
            continue
        found.append((r, img, label))
    if not found:
        return None
    r, img, label = max(found, key=lambda x: (round(x[0]['overlap'] + x[0]['with_holes'], 2), -_slant(x[0]['a'])))
    a = r['a']
    cos = abs(a[:, 0] @ a[:, 1]) / (np.linalg.norm(a[:, 0]) * np.linalg.norm(a[:, 1]))
    tilted = bool(_slant(a) > 1.3 or cos > 0.15)                       # slanted, not just a slightly different shape
    flat, ppi = flatten(img, die, a, r['t'], fit_scale, rim=tilted)
    sharp = np.linalg.svd(a, compute_uv=False) * 72 / fit_scale
    # where a point of the picture itself lands on the flat one, as SVG's matrix(a b c d e f): the lettering is read from the
    # untouched picture and moved across with this
    step = 72.0 / (ppi * fit_scale)
    inv = np.linalg.inv(a * step)
    shift = -inv @ (a @ np.array([die.box[0], die.box[1]]) + r['t'])
    to_flat = [float(v) for v in (inv[0, 0], inv[1, 0], inv[0, 1], inv[1, 1], shift[0], shift[1])]
    raw = flat
    flat, stray = drop_edge_marks(flat, ppi)
    # a flat picture a little off the die's shape keeps its own proportions; not when holes pinned it to the die
    squeeze = None
    stretch = float(_slant(a) - 1)
    if not tilted and not r['matched'] and KEEP_SHAPE[0] < stretch <= KEEP_SHAPE[1]:
        px, py = np.linalg.norm(a[:, 0]), np.linalg.norm(a[:, 1])      # picture pixels per die point, across and down
        kx, ky = min(1.0, px / py), min(1.0, py / px)
        flat, raw = keep_proportions([flat, raw if stray else None], kx, ky)
        raw = raw if stray else flat
        w, h = flat.size
        to_flat = [to_flat[0] * kx, to_flat[1] * ky, to_flat[2] * kx, to_flat[3] * ky,
                   to_flat[4] * kx + (1 - kx) * w / 2, to_flat[5] * ky + (1 - ky) * h / 2]
        squeeze = [round(float(kx), 5), round(float(ky), 5)]
    return {'squeeze': squeeze, 'source': img, 'to_flat': to_flat, 'raw': raw if stray else None, 'image': flat, 'ppi': ppi, 'box': die.box, 'tilted': tilted, 'stretch': round(stretch, 3), 'overlap': round(r['overlap'], 3),
            'holes_matched': r['matched'], 'miss_in': None if r['miss'] is None else round(r['miss'] / sharp[1], 4),
            'source_ppi': [int(round(sharp[0])), int(round(sharp[1]))], 'colors': flat_colours(flat), 'from': label}
