"""
mask_to_paths: turn the 1-bit images a drawing uses as masks into vector shapes, with plain rules (no AI model).

Some drawings hold a gradient as three 1-bit images, each shown through a mask in one flat ink colour:

    <g mask="url(#mask-0)"><rect fill="rgb(...)" /></g>      mask-0 -> <use href="#source-20" transform="matrix(...)"/>

The editor drops the mask and shows the ink as one flat rectangle. Here each such group is replaced by the image's ink
areas as filled paths in that same colour, placed with the mask's own matrix: white pixels of the stored image are ink
(the mask turns the image's brightness into transparency).

  python3 mask_to_paths.py in.svg out.svg
"""
import base64, io, re, sys
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

HALF = 2          # the stencils are about 2,700 ppi: half of that still holds every dot
TOL = 0.6         # corner-merging tolerance, in (halved) pixels


def _boundary_loops(ink):
    """Closed outlines of the ink areas as pixel-grid corner lists. Edges run clockwise round ink (y down), so holes run the other way."""
    h, w = ink.shape
    p = np.pad(ink, 1)
    # edges between a pixel and its neighbour, in padded corner coordinates -> shift back by 1
    up = p[1:-1, 1:-1] & ~p[:-2, 1:-1]         # ink with no ink above: top edge, runs right to left
    down = p[1:-1, 1:-1] & ~p[2:, 1:-1]        # bottom edge, runs right to left
    left = p[1:-1, 1:-1] & ~p[1:-1, :-2]       # left edge, runs bottom to top
    right = p[1:-1, 1:-1] & ~p[1:-1, 2:]       # right edge, runs top to bottom
    nxt = {}
    def add(ys, xs, dx0, dy0, dx1, dy1):
        for y, x in zip(ys.tolist(), xs.tolist()):
            a = (x + dx0, y + dy0)
            nxt.setdefault(a, []).append((x + dx1, y + dy1))
    ys, xs = np.nonzero(up);    add(ys, xs, 0, 0, 1, 0)        # (x,y) -> (x+1,y)
    ys, xs = np.nonzero(down);  add(ys, xs, 1, 1, 0, 1)        # (x+1,y+1) -> (x,y+1)
    ys, xs = np.nonzero(left);  add(ys, xs, 0, 1, 0, 0)        # (x,y+1) -> (x,y)
    ys, xs = np.nonzero(right); add(ys, xs, 1, 0, 1, 1)        # (x+1,y) -> (x+1,y+1)
    loops = []
    while nxt:
        start = next(iter(nxt))
        pts = [start]; cur = start; prev = None
        while True:
            outs = nxt.get(cur)
            if not outs:
                break
            if len(outs) == 1 or prev is None:
                to = outs.pop(0)
            else:                                        # two ways out: keep turning the same way so touching dots stay apart
                dx, dy = cur[0] - prev[0], cur[1] - prev[1]
                best = None
                for i, o in enumerate(outs):
                    cross = dx * (o[1] - cur[1]) - dy * (o[0] - cur[0])
                    if best is None or cross > best[0]:
                        best = (cross, i)
                to = outs.pop(best[1])
            if not outs:
                del nxt[cur]
            prev, cur = cur, to
            if cur == start:
                break
            pts.append(cur)
        if len(pts) >= 4:
            loops.append(pts)
    return loops


def _dp(p, tol):
    """Douglas-Peucker on an open chain (numpy points) -> indices kept."""
    keep = [0, len(p) - 1]
    stack = [(0, len(p) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        seg = p[j] - p[i]; L = float(np.hypot(seg[0], seg[1])) or 1.0
        rel = p[i + 1:j] - p[i]
        d = np.abs(seg[0] * rel[:, 1] - seg[1] * rel[:, 0]) / L
        k = int(np.argmax(d))
        if d[k] > tol:
            m = i + 1 + k
            keep.append(m); stack.append((i, m)); stack.append((m, j))
    return sorted(keep)


def _simplify(pts, tol=TOL):
    """Closed polygon: drop collinear corners, then Douglas-Peucker from the point farthest from the first."""
    a = np.array(pts, float)
    n = len(a)
    cross = lambda u, v: u[0] * v[1] - u[1] * v[0]
    a = a[[i for i in range(n) if cross(a[i] - a[i - 1], a[(i + 1) % n] - a[i]) != 0]]
    if len(a) < 4:
        return a
    f = int(np.argmax(np.hypot(*(a - a[0]).T)))
    first = a[:f + 1]
    second = np.vstack([a[f:], a[:1]])
    k1 = _dp(first, tol); k2 = _dp(second, tol)
    return np.vstack([first[k1][:-1], second[k2][:-1]])


# A dot screen (a halftone gradient) in the same image as solid shapes. An artist keeps them apart: the shapes are drawn clean
# and the dots are a screen of their own. The lone dots are lifted off by size. A dot that ran into a shape stays part of it as
# a bump no wider than a dot, so the shapes are then redrawn side by side (_redraw), which leaves the bumps out. Dots touching
# a shape are left out.
DOT_PX = 16       # (halved) pixels: nothing wider than this is a dot (about .8 pt at 2,700 ppi)
DOT_MIN = 500     # fewer lone shapes than this is not a screen (a bevel with a few dozen fade dots is traced as it is)
SMOOTH = 13       # (halved) pixels: the window the shapes beside a screen are evened out with


def split_dots(ink):
    """-> (the solid shapes without the dots, [(x, y, r)] of the dots to draw), or (ink, []) when there is no screen."""
    dots = []                                           # (x, y, r, polygon)
    for loop in _boundary_loops(ink):
        a = np.array(loop, float); x, y = a[:, 0], a[:, 1]
        cross = x * np.roll(y, -1) - np.roll(x, -1) * y
        area = 0.5 * cross.sum()
        if area <= 0 or max(np.ptp(x), np.ptp(y)) > DOT_PX:
            continue
        cx = ((x + np.roll(x, -1)) * cross).sum() / (6 * area); cy = ((y + np.roll(y, -1)) * cross).sum() / (6 * area)
        dots.append((float(cx), float(cy), float(np.sqrt(area / np.pi)), loop))
    if len(dots) < DOT_MIN:
        return ink, [], []
    h, w = ink.shape
    lone = Image.new('L', (w, h), 0); draw = ImageDraw.Draw(lone)
    for _, _, _, poly in dots:
        draw.polygon(poly, fill=255, outline=255)
    lone = lone.filter(ImageFilter.MaxFilter(3))
    solid = ink & ~(np.asarray(lone) > 0)
    # the same screen punched out of a shape (white dots inside it): filled in, and put back as round holes
    holes = []
    fill = Image.new('L', (w, h), 0); draw = ImageDraw.Draw(fill)
    for loop in _boundary_loops(solid):
        a = np.array(loop, float); x, y = a[:, 0], a[:, 1]
        area = 0.5 * (x * np.roll(y, -1) - np.roll(x, -1) * y).sum()
        if area < 0 and max(np.ptp(x), np.ptp(y)) <= DOT_PX:
            holes.append((float(x.mean()), float(y.mean()), float(np.sqrt(-area / np.pi))))
            draw.polygon(loop, fill=255, outline=255)
    solid = solid | (np.asarray(fill) > 0)
    # what is left of dots that ran into an edge, evened out (a corner this rounds is put back by _redraw)
    solid = np.asarray(Image.fromarray(solid.astype(np.uint8) * 255).filter(ImageFilter.MedianFilter(SMOOTH))) > 0
    # a dot that touches a shape would put the bump back: it is hidden behind the shape, so it is not drawn
    near = np.asarray(Image.fromarray(solid.astype(np.uint8) * 255).filter(ImageFilter.MaxFilter(5))) > 0
    keep = []
    for x, y, r, _ in dots:
        x0, x1, y0, y1 = max(0, int(x - r)), min(w, int(x + r) + 1), max(0, int(y - r)), min(h, int(y + r) + 1)
        yy, xx = np.mgrid[y0:y1, x0:x1]
        if not (near[y0:y1, x0:x1] & ((xx - x) ** 2 + (yy - y) ** 2 <= r * r)).any():
            keep.append((x, y, r))
    return solid, keep, holes


# A straight-sided shape beside a screen, redrawn the way an artist would: each long side is the line through most of its
# points (a half dot sticking out of it is left out of the fit), and each corner is where two sides cross.
LONG_SIDE = 24      # (halved) pixels: a side this long is fitted; shorter ones (curves) keep their traced points


def _fit(pts):
    """-> (a point on the line, its direction) through most of the points."""
    n = len(pts)
    core = pts[n // 10: n - n // 10] if n > 20 else pts
    use = core
    for tol in (3.0, 1.5, 1.0):
        c = np.median(use, axis=0)
        u = np.linalg.svd(use - use.mean(axis=0), full_matrices=False)[2][0]
        d = (core - c) @ np.array([-u[1], u[0]])
        d -= np.median(d)
        near = core[np.abs(d) <= tol]
        if len(near) < max(6, len(core) // 3):
            break
        use = near
    return use.mean(axis=0), np.linalg.svd(use - use.mean(axis=0), full_matrices=False)[2][0]


def _redraw(loop):
    a = np.array(loop, float)
    rough = _simplify(loop, 3.0)
    if len(rough) < 3:
        return rough
    at = {(x, y): i for i, (x, y) in enumerate(a.tolist())}
    idx = sorted({at[(x, y)] for x, y in rough.tolist() if (x, y) in at})
    # a scalloped edge (dots run into it) turns one way, then the other, in short steps: it is one straight side
    def turns(ix):
        out = []
        for k in range(len(ix)):
            u, v = a[ix[k]] - a[ix[k - 1]], a[ix[(k + 1) % len(ix)]] - a[ix[k]]
            out.append((np.degrees(np.arctan2(u[0] * v[1] - u[1] * v[0], u @ v)), np.hypot(*u), np.hypot(*v)))
        return out
    if len(idx) > 6:
        t = turns(idx); m = len(idx)
        zig = [t[k][0] * t[k - 1][0] < 0 and t[k][0] * t[(k + 1) % m][0] < 0 and abs(t[k][0]) < 100 and max(t[k][1], t[k][2]) < 2.5 * DOT_PX for k in range(m)]
        kept = [idx[k] for k in range(m) if not zig[k]]
        if len(kept) >= 4:
            idx = kept
    # a run of sides that each turn gently the same way is a curve: it is followed closely, never fitted with straight sides
    n = len(idx)
    def turn(k):
        p0, p1, p2 = a[idx[k - 1]], a[idx[k]], a[idx[(k + 1) % n]]
        u, v = p1 - p0, p2 - p1
        return np.degrees(np.arctan2(u[0] * v[1] - u[1] * v[0], u @ v))
    T = [turn(k) for k in range(n)]
    gentle = lambda k: 4 <= abs(T[k % n]) <= 40
    curved = [False] * n                                                                       # side k: idx[k] -> idx[k+1]
    for k in range(n):
        trio = (k, k + 1, k + 2)
        if all(gentle(i) for i in trio) and len({T[i % n] > 0 for i in trio}) == 1:
            curved[k % n] = curved[(k + 1) % n] = True
    arc = {idx[k] for k in range(n) if curved[k]}
    sides = []                                          # [start index, end index, (point, direction) or None]
    for k, i in enumerate(idx):
        j = idx[(k + 1) % len(idx)]
        pts = a[i:j + 1] if j > i else np.vstack([a[i:], a[:j + 1]])
        long = np.hypot(*(a[j] - a[i])) >= LONG_SIDE
        line = _fit(pts) if long and i not in arc else None
        if line is not None:
            # a bend that was not caught above: most points of a straight side (dots or not) lie on its line, a curve's do not
            off = np.abs((pts - line[0]) @ np.array([-line[1][1], line[1][0]]))
            if np.percentile(off, 60) > 1.3:
                line = None; arc.add(i)
        sides.append([i, j, line])
    # sides that are one line (the same direction, no step between them) are one side
    merged = True
    while merged and len(sides) > 3:
        merged = False
        for k in range(len(sides)):
            s, t = sides[k], sides[(k + 1) % len(sides)]
            if s[2] is None and t[2] is None:
                continue
            line = s[2] or t[2]
            c, u = line
            normal = np.array([-u[1], u[0]])
            other = t if s[2] else s
            i, j = other[0], other[1]
            pts = a[i:j + 1] if j > i else np.vstack([a[i:], a[:j + 1]])
            off = np.abs((pts - c) @ normal)
            if np.percentile(off, 80) > 2.0 or off.max() > 9.0:
                continue
            i, j = s[0], t[1]
            pts = a[i:j + 1] if j > i else np.vstack([a[i:], a[:j + 1]])
            sides[k] = [i, j, _fit(pts)]
            del sides[(k + 1) % len(sides)]
            merged = True
            break
    # short stubs between two long sides, together no longer than two dots, are a half dot: the long sides meet without them
    first = next((k for k, t in enumerate(sides) if t[2]), None)
    if first is not None:
        sides = sides[first:] + sides[:first]
        kept, run = [], []
        for t in sides + [sides[0]]:
            if not t[2]:
                run.append(t)
                continue
            if run and kept:
                i, j = run[0][0], run[-1][1]
                pts = a[i:j + 1] if j > i else np.vstack([a[i:], a[:j + 1]])
                off = np.minimum(*[np.abs((pts - c) @ np.array([-u[1], u[0]])) for c, u in (kept[-1][2], t[2])])
                if off.max() > 0.55 * DOT_PX or sum(np.hypot(*(a[e] - a[b])) for b, e, _ in run) > 3 * DOT_PX:
                    kept += run                          # a real side or curve: it leaves both lines further than a dot stands
            run = []
            kept.append(t)
        if len(kept) - 1 >= 3:
            sides = kept[:-1]
    out = []
    for k, s in enumerate(sides):
        prev = sides[k - 1]
        corner = a[s[0]]
        if s[2] and prev[2]:
            (c1, u1), (c2, u2) = prev[2], s[2]
            cross = u1[0] * u2[1] - u1[1] * u2[0]
            if abs(cross) > 0.1:
                t = ((c2 - c1)[0] * u2[1] - (c2 - c1)[1] * u2[0]) / cross
                x = c1 + t * u1
                if np.hypot(*(x - corner)) <= 2.5 * DOT_PX:
                    corner = x
        elif s[2] or prev[2]:                            # a long side meets a curve: the curve's end, put onto the line
            c, u = s[2] or prev[2]
            corner = c + np.dot(corner - c, u) * u
        out.append(corner)
        if s[0] in arc:                                  # the curve's own points, to within a pixel
            i, j = s[0], s[1]
            pts = a[i:j + 1] if j > i else np.vstack([a[i:], a[:j + 1]])
            out.extend(pts[k] for k in _dp(pts, 1.0)[1:-1])
    return np.array(out)


def stencil_path(png_bytes):
    im = Image.open(io.BytesIO(png_bytes)).convert('L')
    w, h = im.size
    small = im.resize((w // HALF, h // HALF), Image.BOX)
    ink = np.asarray(small) >= 128
    ink, dots, holes = split_dots(ink)
    d = []
    for loop in _boundary_loops(ink):
        large = dots and max(np.ptp(np.array(loop)[:, 0]), np.ptp(np.array(loop)[:, 1])) > 3 * DOT_PX      # two dots touching are not a bevel
        poly = _redraw(loop) if large else _simplify(loop)
        if len(poly) < 3:
            continue
        d.append('M ' + ' L '.join(f'{x * HALF:g} {y * HALF:g}' for x, y in poly) + ' Z')
    for x, y, r in holes:                                # round holes, well inside their shape
        ix, iy, R = int(x), int(y), int(r) + 3
        if R <= ix < ink.shape[1] - R and R <= iy < ink.shape[0] - R and ink[iy - R, ix] and ink[iy + R, ix] and ink[iy, ix - R] and ink[iy, ix + R]:
            cx, cy, rr = x * HALF, y * HALF, r * HALF
            d.append(f'M {cx - rr:.1f} {cy:.1f} a {rr:.2f} {rr:.2f} 0 1 0 {2 * rr:.2f} 0 a {rr:.2f} {rr:.2f} 0 1 0 {-2 * rr:.2f} 0 Z')
    return ' '.join(d), [(x * HALF, y * HALF, r * HALF) for x, y, r in dots]


def convert(svg):
    """-> (svg with each masked image replaced by vector ink areas, number replaced)"""
    sources = {m.group(1): base64.b64decode(m.group(2)) for m in
               re.finditer(r'<image id="(source-\d+)"[^>]*xlink:href="data:image/png;base64,([^"]+)"', svg)}
    masks = {}
    for m in re.finditer(r'<mask id="(mask-\d+)"[^>]*>(.*?)</mask>', svg, re.S):
        u = re.search(r'<use xlink:href="#(source-\d+)"[^>]*transform="matrix\(([^)]*)\)"', m.group(2), re.S)
        if u and u.group(1) in sources:
            masks[m.group(1)] = (u.group(1), u.group(2))
    count = 0
    def swap(m):
        nonlocal count
        name, body = m.group(1), m.group(2)
        if name not in masks:
            return m.group(0)
        src, matrix = masks[name]
        fill = re.search(r'<rect[^>]*fill="([^"]+)"', body)
        if not fill:
            return m.group(0)
        count += 1
        d, dots = stencil_path(sources[src])
        screen = ''.join(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{r:.2f}" />' for x, y, r in dots)
        if screen:                                       # the screen is a group of its own, under the shapes
            screen = f'<g id="dot-screen-{count}" transform="matrix({matrix})">{screen}</g>'
        return (f'<g fill="{fill.group(1)}" fill-opacity="1" fill-rule="evenodd" data-from-mask="{name}">'
                f'{screen}<path d="{d}" transform="matrix({matrix})" /></g>')
    out = re.sub(r'<g mask="url\(#(mask-\d+)\)">(.*?)</g>', swap, svg, flags=re.S)
    # the now unused masks and their images are dropped so the editor does not load them
    for name, (src, _) in masks.items():
        out = re.sub(rf'<mask id="{name}"[^>]*>.*?</mask>', '', out, flags=re.S)
    for src in set(s for s, _ in masks.values()):
        out = re.sub(rf'<image id="{src}"[^>]*/>', '', out, flags=re.S)
        out = re.sub(rf'<image id="{src}".*?</image>', '', out, flags=re.S)
    return out, count


if __name__ == '__main__':
    text = open(sys.argv[1], encoding='utf8').read()
    out, n = convert(text)
    open(sys.argv[2], 'w', encoding='utf8').write(out)
    print(n)
