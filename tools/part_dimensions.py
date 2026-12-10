"""Dimensions for the one-up proof, measured from the cut lines (plain geometry, no model).

Everything is measured from the lower-left corner of the part. Along the bottom and up the left side go the positions:
the part's own size, the centre of every round hole, the edges of every other cut-out. A size is only called out when the
positions do not already give it (hole diameters, corner radii), once per size.

All coordinates handed out are the drawing's page points (y down), like the cut lines; the proof scales them itself.
"""
import math
import re

SAME_IN = 0.0015          # two measurements this close are the same number
MOST_RADII = 4            # an outline with more different radii than this is free-form: they are not called out
MOST_POSITIONS = 30       # more than this along one side cannot be read, so only sizes are called out


def number(v):
    """3 places, no leading zero, as engineering drawings write it."""
    if abs(v) < 0.0005:
        return '0'
    return re.sub(r'^0\.', '.', '%.3f' % v)


def points(segs, steps=16):
    pts = [segs[0][1]]
    for s in segs:
        if s[0] == 'L':
            pts.append(s[2])
        else:
            pts.extend(on_curve(s, k / steps) for k in range(1, steps + 1))
    return pts


def on_curve(s, u):
    _, a, b, c, d = s
    v = 1 - u
    return tuple(v ** 3 * a[i] + 3 * v * v * u * b[i] + 3 * v * u * u * c[i] + u ** 3 * d[i] for i in (0, 1))


def box(pts):
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return (min(xs), min(ys), max(xs), max(ys))


def area(pts):
    return abs(sum(pts[i][0] * pts[i - 1][1] - pts[i - 1][0] * pts[i][1] for i in range(len(pts)))) / 2


def as_circle(pts, bb):
    w, h = bb[2] - bb[0], bb[3] - bb[1]
    if not w or not h or abs(w / h - 1) > 0.02:
        return None
    cx, cy, r = (bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2, (w + h) / 4
    if any(abs(math.hypot(x - cx, y - cy) - r) > max(0.15, 0.015 * r) for x, y in pts):
        return None
    return (cx, cy, r)


def as_rectangle(pts, bb):
    """-> the corner radius (0 for sharp corners) when the shape is a rectangle, else None."""
    x0, y0, x1, y1 = bb
    top = [x for x, y in pts if y - y0 < 0.05]
    if not top:
        return None
    r = max(0.0, min(top) - x0)
    hw, hh, cx, cy = (x1 - x0) / 2, (y1 - y0) / 2, (x0 + x1) / 2, (y0 + y1) / 2
    r = min(r, hw, hh)
    tol = max(0.25, 0.008 * min(hw, hh))
    for x, y in pts:
        qx, qy = abs(x - cx) - (hw - r), abs(y - cy) - (hh - r)
        off = math.hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - r
        if abs(off) > tol:
            return None
    return r if r > 0.25 else 0.0


def fitted_circle(pts):
    """Least-squares circle through points -> (cx, cy, r), None for points on a straight line."""
    mx, my = sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)
    q = [(x - mx, y - my) for x, y in pts]
    suu = sum(u * u for u, v in q); svv = sum(v * v for u, v in q); suv = sum(u * v for u, v in q)
    det = suu * svv - suv * suv
    if det < 1e-6 * max(1e-9, (suu + svv) ** 2):
        return None
    a = sum(u * (u * u + v * v) for u, v in q) / 2
    b = sum(v * (u * u + v * v) for u, v in q) / 2
    cu, cv = (a * svv - b * suv) / det, (b * suu - a * suv) / det
    return (cu + mx, cv + my, math.sqrt(cu * cu + cv * cv + (suu + svv) / len(pts)))


def arcs(segs):
    """The circular arcs of an outline, whether CAD wrote them as curves or as many short straight pieces
    -> [(cx, cy, r, middle point)]."""
    pts = []
    for p in points(segs, 8):
        if not pts or math.dist(p, pts[-1]) > 0.05:
            pts.append(p)
    if len(pts) > 1 and math.dist(pts[0], pts[-1]) <= 0.05:
        pts.pop()
    n = len(pts)
    if n < 6:
        return []
    start = max(range(n), key=lambda i: math.dist(pts[i], pts[(i + 1) % n])) + 1      # after the longest straight side
    pts = pts[start % n:] + pts[:start % n]

    def fits(run):
        c = fitted_circle(run)
        if not c or c[2] > 2000 or c[2] < 1.5:
            return None
        tol = 0.04 + 0.003 * c[2]
        if any(abs(math.dist(p, c[:2]) - c[2]) > tol for p in run):
            return None
        steps = [math.dist(a, b) for a, b in zip(run, run[1:])]
        if max(steps) > 3.5 * sorted(steps)[len(steps) // 2] or max(steps) > 0.8 * c[2]:      # a straight side, not an arc
            return None
        return c
    out, i = [], 0
    while i + 5 <= n:
        c = fits(pts[i:i + 5])
        if not c:
            i += 1
            continue
        j = i + 5
        while j < n:
            more = fits(pts[i:j + 1])
            if not more:
                break
            c, j = more, j + 1
        run = pts[i:j]
        if sum(math.dist(a, b) for a, b in zip(run, run[1:])) / c[2] > math.radians(30):
            out.append((c[0], c[1], c[2], run[len(run) // 2]))
        i = j - 1
    return out


def printed_numbers(text):
    out = set()
    for t in text:
        for w in t['words']:
            for m in re.finditer(r'(?<![\d.])(\d{0,2}\.\d{1,4})(?![\d.])', w[4]):
                out.add(float(m.group(1)))
    return sorted(v for v in out if 0.02 <= v <= 60)


def true_scale(outer_bb, fit, title_scale, printed):
    """Inches per page point. The cut lines' own fit can come from a rounded quote size, so the drawing's title block
    scale, or its printed overall sizes, are preferred when they agree with it."""
    base = fit / 72
    if title_scale and abs(base * title_scale * 72 - 1) < 0.02:
        return 1 / title_scale / 72, ''
    factors = []
    for size in (outer_bb[2] - outer_bb[0], outer_bb[3] - outer_bb[1]):
        near = min(printed, key=lambda d: abs(d - size * base), default=None)
        if near is not None and abs(near / (size * base) - 1) < 0.01:
            factors.append(near / (size * base))
    if len(factors) == 2 and abs(factors[0] - factors[1]) < 0.002:
        return base * sum(factors) / 2, ''
    return base, 'the dimensions could not be checked against the drawing\'s scale, check the overall size'


def measure(lines, windows, fit, title_scale, text):
    """lines, windows: the cut finder's {'segs', 'bb', 'closed', 'kind', 'cut'} -> (dimensions, notes) or (None, notes)."""
    loops = []
    for l, is_window in [(l, False) for l in lines] + [(w, True) for w in windows]:
        if not l.get('closed'):
            continue
        pts = points(l['segs'])
        bb = box(pts)
        if any(max(abs(a - b) for a, b in zip(bb, o['bb'])) < 1 for o in loops):       # the same shape drawn twice
            continue
        loops.append({'pts': pts, 'bb': bb, 'segs': l['segs'], 'window': is_window, 'cut': l.get('cut', '')})
    if not loops:
        return None, ['no closed cut line, so no dimensions were added']
    outer = max(loops, key=lambda s: area(s['pts']))
    inner = [s for s in loops if s is not outer]
    x0, y0, x1, y1 = outer['bb']
    printed = printed_numbers(text)
    k, doubt = true_scale(outer['bb'], fit, title_scale, printed)
    notes = [doubt] if doubt else []
    sizes = []                                        # (what it is, inches): compared with the drawing's printed numbers

    xs, ys = [x0, x1], [y0, y1]
    groups = {}                                       # callout text -> the places it applies to
    windows_d = []
    sizes += [('width', (x1 - x0) * k), ('height', (y1 - y0) * k)]

    def said(v, slack=SAME_IN):
        """The drawing's own number when it agrees with ours, so the proof reads like the drawing."""
        near = min(printed, key=lambda d: abs(v - d), default=None)
        return number(near if near is not None and abs(v - near) <= slack else v)

    def call(label, at, count=1):
        g = groups.setdefault(label, {'n': 0, 'at': []})
        g['n'] += count
        g['at'].append(at)

    for s in inner:
        bb = s['bb']
        c = as_circle(s['pts'], bb)
        if c:
            cx, cy, r = c
            xs.append(cx); ys.append(cy)
            what = ' window' if s['window'] else ' cut out' if s['cut'] in ('through', 'unknown', '') else ''
            call('Ø%s%s' % (said(2 * r * k), what), (cx + r * 0.7071, cy - r * 0.7071))
            sizes.append(('diameter', 2 * r * k))
        else:
            xs += [bb[0], bb[2]]; ys += [bb[1], bb[3]]
            r = as_rectangle(s['pts'], bb)
            if r:
                call('R%s' % said(r * k), (bb[2] - r * 0.2929, bb[1] + r * 0.2929), 4)
                sizes.append(('corner radius', r * k))
        if s['window']:
            windows_d.append(' '.join(['M %.3f %.3f' % s['pts'][0]] + ['L %.3f %.3f' % p for p in s['pts'][1:]]) + ' Z')

    whole = as_circle(outer['pts'], outer['bb'])
    if whole:
        call('Ø%s' % said(2 * whole[2] * k), (whole[0] + whole[2] * 0.7071, whole[1] - whole[2] * 0.7071))
    else:
        radius = as_rectangle(outer['pts'], outer['bb'])
        if radius:
            call('R%s' % said(radius * k), (x1 - radius * 0.2929, y0 + radius * 0.2929), 4)
            sizes.append(('corner radius', radius * k))
        elif radius is None:
            found = [(said(r * k, 0.0025), r * k, mid) for cx, cy, r, mid in arcs(outer['segs'])]
            # a radius seen once and printed nowhere is as likely a curve of the shape as a corner: left out
            seen = [label for label, _, _ in found]
            found = [f for f in found if seen.count(f[0]) > 1 or any(abs(float(f[0]) - d) < 1e-6 for d in printed)]
            if len({label for label, _, _ in found}) > MOST_RADII:
                notes.append('the outline has many different radii, so they are not called out')
            else:
                for label, v, mid in found:
                    call('R%s' % label, mid)
                    if not any(abs(float(label) - d) < 1e-6 for d in printed):
                        sizes.append(('radius', v))

    def places(values, from_start):
        out = []
        for v in sorted(values, key=lambda p: from_start(p)):
            if not out or from_start(v) - from_start(out[-1]) > SAME_IN / k:
                out.append(v)
        return [[round(p, 3), number(from_start(p) * k)] for p in out]
    across = places(xs, lambda p: p - x0)
    up = places(ys, lambda p: y1 - p)
    if max(len(across), len(up)) > MOST_POSITIONS:
        across = places([x0, x1], lambda p: p - x0)
        up = places([y0, y1], lambda p: y1 - p)
        notes.append('too many cut-outs to dimension their positions, only sizes are shown')

    across[-1][1], up[-1][1] = said((x1 - x0) * k), said((y1 - y0) * k)

    calls = []
    for label, g in groups.items():
        at = max(g['at'], key=lambda p: (round(p[0]), -p[1]))          # the one nearest the labels, on the right
        calls.append({'at': [round(at[0], 3), round(at[1], 3)], 'text': ('%dX ' % g['n'] if g['n'] > 1 else '') + label})

    # where the drawing prints a size almost, but not exactly, like ours, the artist is told
    differ = []
    for what, v in sizes:
        if any(abs(v - d) <= SAME_IN for d in printed):
            continue
        near = min(printed, key=lambda d: abs(v - d), default=None)
        if near is not None and abs(v - near) <= max(0.006, 0.006 * v):
            line = '%s %s here, the drawing prints %s' % (what, number(v), number(near))
            if line not in differ:
                differ.append(line)
    if differ:
        notes.append('check the dimensions: %s' % '; '.join(differ))
    return {'box': [round(v, 3) for v in outer['bb']], 'x': across, 'y': up, 'calls': calls, 'windows': windows_d}, notes
