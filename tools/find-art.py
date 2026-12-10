#!/usr/bin/env python3
"""
find-art: finds just the artwork on an engineering drawing PDF, with plain rules (no AI model).

  python3 tools/find-art.py  <drawing.pdf | folder of PDFs>  [--out DIR] [--page N]

For every drawing it writes, into the output folder (default ./find-art-out):
  index.html            open this: one card per drawing, the proposed art box drawn on the page, confidence, size
  <name>.png            the page with the boxes drawn on it (green = proposed art, orange = other candidates)
  <name>.art.svg        the art alone, cropped out of the page as VECTOR (no pixels), true size in points
  boxes.json            the numbers: box in PDF points, size in inches, confidence, and why

How it decides (all deterministic):
  1. Render the page. Keep only BOLD ink: thin lines (dimension lines, borders, table rules) and small text disappear
     when you thin everything out by a few hundredths of an inch; artwork survives.
  2. Ignore the title-block zone along the bottom and the page margins (logos live there).
  3. Group the bold ink into clusters (things closer than ~0.25 in belong together). The biggest cluster is the art.
  4. If a pink/magenta cut line encloses that cluster, the art box snaps to the cut line.
  5. Confidence = how much bigger the best cluster is than the runner-up. Low confidence means "artist, please look".
Needs: poppler (pdftoppm, pdftocairo, pdfinfo), python3 with numpy and pillow.
"""
import argparse, html, json, os, re, subprocess, sys, tempfile
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

DPI = 100
THIN_IN = 0.07        # ink thinner than this is a line / small text, not art
GAP_IN = 0.25         # bold ink closer than this is one object
BOTTOM_ZONE = 0.84    # title block and its logos live below this fraction of page height
MARGIN_IN = 0.30      # sheet border zone


def sh(*args):
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout


def page_size_pt(pdf, page):
    out = sh('pdfinfo', '-f', str(page), '-l', str(page), pdf)
    m = re.search(r'Page\s+%d size:\s+([\d.]+) x ([\d.]+) pts' % page, out) or re.search(r'Page size:\s+([\d.]+) x ([\d.]+) pts', out)
    w, h = float(m.group(1)), float(m.group(2))
    r = re.search(r'Page\s+(?:%d\s+)?rot:\s+(\d+)' % page, out)
    return (h, w) if r and int(r.group(1)) % 180 == 90 else (w, h)      # as the page is shown (and as poppler draws it)


def components(grid):
    """4-connected components of a boolean grid -> label array (0 = none), count."""
    h, w = grid.shape
    lab = np.zeros((h, w), dtype=np.int32)
    n = 0
    for y in range(h):
        for x in range(w):
            if grid[y, x] and not lab[y, x]:
                n += 1
                stack = [(y, x)]
                lab[y, x] = n
                while stack:
                    cy, cx = stack.pop()
                    for ny, nx in ((cy + 1, cx), (cy - 1, cx), (cy, cx + 1), (cy, cx - 1)):
                        if 0 <= ny < h and 0 <= nx < w and grid[ny, nx] and not lab[ny, nx]:
                            lab[ny, nx] = n
                            stack.append((ny, nx))
    return lab, n


def opening(mask, k):
    im = Image.fromarray((mask * 255).astype(np.uint8))
    im = im.filter(ImageFilter.MinFilter(k)).filter(ImageFilter.MaxFilter(k))
    return np.asarray(im) > 127


# ---- true crop: keep only the objects that belong to the art box ------------------------------------------------
import xml.etree.ElementTree as ET
SVGNS, XLNS = 'http://www.w3.org/2000/svg', 'http://www.w3.org/1999/xlink'
_NUM = re.compile(r'[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?')


def _matrix(t):
    """An SVG transform attribute (matrix, translate, scale, rotate, in any order) -> (a, b, c, d, e, f)."""
    import math
    m = (1, 0, 0, 1, 0, 0)
    for fn, args in re.findall(r'(\w+)\s*\(([^)]*)\)', t or ''):
        a = [float(v) for v in _NUM.findall(args)]
        if fn == 'matrix' and len(a) == 6:
            c = tuple(a)
        elif fn == 'translate':
            c = (1, 0, 0, 1, a[0], a[1] if len(a) > 1 else 0)
        elif fn == 'scale':
            c = (a[0], 0, 0, a[1] if len(a) > 1 else a[0], 0, 0)
        elif fn == 'rotate':
            r = math.radians(a[0]); cs, sn = math.cos(r), math.sin(r)
            c = (cs, sn, -sn, cs, 0, 0)
            if len(a) == 3:
                c = _compose(_compose((1, 0, 0, 1, a[1], a[2]), c), (1, 0, 0, 1, -a[1], -a[2]))
        else:
            continue
        m = _compose(m, c)
    return m


def _compose(p, c):
    return (p[0] * c[0] + p[2] * c[1], p[1] * c[0] + p[3] * c[1], p[0] * c[2] + p[2] * c[3], p[1] * c[2] + p[3] * c[3],
            p[0] * c[4] + p[2] * c[5] + p[4], p[1] * c[4] + p[3] * c[5] + p[5])


def _bbox(points, m):
    xs, ys = [], []
    for x, y in points:
        xs.append(m[0] * x + m[2] * y + m[4]); ys.append(m[1] * x + m[3] * y + m[5])
    return (min(xs), min(ys), max(xs), max(ys)) if xs else None


def _path_points(d):
    n = [float(v) for v in _NUM.findall(d or '')]
    return list(zip(n[0::2], n[1::2]))


def _share_inside(bb, box):
    """How much of an element belongs to the art box (0..1). A line counts by its length; anything else by how much of IT is
    inside, or how much of the BOX it covers (a picture bigger than the art, like a placed photo, still belongs to it)."""
    x0, y0, x1, y1 = bb
    w, h = x1 - x0, y1 - y0
    ox = max(0.0, min(x1, box[2]) - max(x0, box[0])); oy = max(0.0, min(y1, box[3]) - max(y0, box[1]))
    if w < 0.05 and h < 0.05:
        return 1.0 if (box[0] <= x0 <= box[2] and box[1] <= y0 <= box[3]) else 0.0
    if w < 0.05:
        return (oy / h) if box[0] <= x0 <= box[2] else 0.0
    if h < 0.05:
        return (ox / w) if box[1] <= y0 <= box[3] else 0.0
    boxarea = max(1e-6, (box[2] - box[0]) * (box[3] - box[1]))
    return max((ox * oy) / (w * h), (ox * oy) / boxarea)


def crop_svg(svg_text, box, share=0.6):
    """Remove every drawn object that is mostly outside box=[x0,y0,x1,y1] (PDF points). Leader lines and dimension lines
    that run out of the art, the notes, and the border all go; the art, its text and its pictures stay."""
    ET.register_namespace('', SVGNS); ET.register_namespace('xlink', XLNS)
    root = ET.fromstring(svg_text.encode('utf-8'))
    ref = {}
    for el in root.iter():
        i = el.get('id')
        if not i:
            continue
        tag = el.tag.split('}')[-1]
        if tag == 'image':
            ref[i] = [(0, 0), (float(el.get('width', 0)), float(el.get('height', 0)))]
        elif tag == 'g':
            pts = [pt for p in el.iter('{%s}path' % SVGNS) for pt in _path_points(p.get('d'))]
            if pts:
                ref[i] = pts

    def keep(el, ctm):
        tag = el.tag.split('}')[-1]
        m = _compose(ctm, _matrix(el.get('transform')))
        if tag == 'path':
            bb = _bbox(_path_points(el.get('d')), m)
            return bb is None or _share_inside(bb, box) >= share
        if tag == 'image':
            bb = _bbox([(float(el.get('x', 0)), float(el.get('y', 0))), (float(el.get('x', 0)) + float(el.get('width', 0)), float(el.get('y', 0)) + float(el.get('height', 0)))], m)
            return bb is None or _share_inside(bb, box) >= share
        if tag == 'use':
            pts = ref.get((el.get('{%s}href' % XLNS) or el.get('href') or '').lstrip('#'))
            dx, dy = float(el.get('x', 0)), float(el.get('y', 0))
            if not pts:
                # a glyph whose shape is not known here (type): it stays only if where it is placed lies inside the art box. Kept
                # always, the notes and the title block stayed in and stretched the art's box over the whole sheet.
                bb = _bbox([(dx, dy)], m)
                return bb is None or (box[0] <= bb[0] <= box[2] and box[1] <= bb[1] <= box[3])
            bb = _bbox([(x + dx, y + dy) for x, y in pts], m)
            return bb is None or _share_inside(bb, box) >= share
        return True

    def walk(parent, ctm):
        for el in list(parent):
            tag = el.tag.split('}')[-1]
            if tag in ('defs', 'clipPath', 'mask', 'symbol', 'metadata', 'title', 'desc', 'style', 'linearGradient', 'radialGradient', 'pattern'):
                continue
            if tag == 'g':
                walk(el, _compose(ctm, _matrix(el.get('transform'))))
                if not any(c.tag.split('}')[-1] not in ('title', 'desc') for c in el):
                    parent.remove(el)
            elif not keep(el, ctm):
                parent.remove(el)
    walk(root, (1, 0, 0, 1, 0, 0))
    return ET.tostring(root, encoding='unicode')


def trim_pictures(root):
    """A placed picture usually carries a margin of blank pixels around the artwork. Crop each embedded raster to its visible
    ink (transparent or near-white pixels are margin) and move its placement to match, so the picture's size IS the art's size."""
    import base64, io
    from PIL import Image as PILImage
    imgs = {}
    for el in root.iter('{%s}image' % SVGNS):
        i, href = el.get('id'), el.get('{%s}href' % XLNS) or el.get('href') or ''
        m = re.match(r'data:image/[a-z]+;base64,(.*)', href, re.S)
        if not (i and m):
            continue
        try:
            im = PILImage.open(io.BytesIO(base64.b64decode(m.group(1))))
            rgba = im.convert('RGBA'); a = np.asarray(rgba).astype(int)
        except Exception:
            continue
        ink = (a[:, :, 3] > 24) & (a[:, :, :3].min(axis=2) < 235)
        if not ink.any():
            continue
        ys, xs = np.nonzero(ink)
        x0, y0, x1, y1 = int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1
        W, H = rgba.size
        if (x1 - x0) * (y1 - y0) >= 0.98 * W * H:
            continue
        buf = io.BytesIO(); rgba.crop((x0, y0, x1, y1)).save(buf, 'PNG')
        sx, sy = float(el.get('width', W)) / W, float(el.get('height', H)) / H      # image units per pixel
        el.set('{%s}href' % XLNS, 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode())
        el.set('width', '%g' % ((x1 - x0) * sx)); el.set('height', '%g' % ((y1 - y0) * sy))
        imgs[i] = (x0 * sx, y0 * sy)
    for el in root.iter('{%s}use' % SVGNS):
        ref = (el.get('{%s}href' % XLNS) or el.get('href') or '').lstrip('#')
        if ref in imgs:
            a_, b_, c_, d_, e_, f_ = _matrix(el.get('transform'))
            dx, dy = imgs[ref]
            el.set('transform', 'matrix(%g, %g, %g, %g, %g, %g)' % (a_, b_, c_, d_, e_ + a_ * dx + c_ * dy, f_ + b_ * dx + d_ * dy))


def _tiny_straight(d, bb=None):
    """Three or four straight-sided points no bigger than 10 pt: the shape of an arrowhead (and of some letters)."""
    if not d or re.search(r'[CcQqSsAa]', d):
        return False
    pts = _path_points(d)
    if not 3 <= len(pts) <= 4:
        return False
    bb = bb or _bbox(pts, (1, 0, 0, 1, 0, 0))
    return max(bb[2] - bb[0], bb[3] - bb[1]) <= 10


def _pointed(d):
    """A triangle, or a notched (concave) four-cornered dart: the two arrowhead shapes no letter stroke has."""
    pts = list(dict.fromkeys((round(x, 2), round(y, 2)) for x, y in _path_points(d)))   # a repeated closing point counts once
    if len(pts) == 3:
        return True
    if len(pts) != 4:
        return False
    turns = []
    for i in range(4):
        (ax, ay), (bx, by), (cx, cy) = pts[i], pts[(i + 1) % 4], pts[(i + 2) % 4]
        turns.append((bx - ax) * (cy - by) - (by - ay) * (cx - bx))
    return min(turns) < -0.05 and max(turns) > 0.05 and sum(t < 0 for t in turns) in (1, 3)


def isolate(svg_text, box, share=0.6, exact=False):
    """Split a drawing page into just THE PART: the art, and its die outline, with the engineer's annotation stripped.
    box = [x0, y0, x1, y1] in PDF points (the art box). Returns dict(art_svg, die_svg|None, art_bbox, die_bbox|None, removed={...}).
    Stripped by shape, not position: dimension/leader lines are straight two-point strokes, arrowheads are tiny filled
    triangles, dimension text sits outside the part. Art outlines (curves, many points) and art text inside the part stay.
    The die outline is the biggest closed stroke-only outline that encloses the rest of the art.
    exact=True means the box IS the part (it came from the cut lines). Then a straight line wholly inside it is art (CAD
    lettering is drawn that way); only lines that come in from outside, or end in an arrowhead, are leader lines."""
    import copy
    ET.register_namespace('', SVGNS); ET.register_namespace('xlink', XLNS)
    root = ET.fromstring(svg_text.encode('utf-8'))
    trim_pictures(root)
    ref = {}
    for el in root.iter():
        i = el.get('id')
        if not i:
            continue
        tag = el.tag.split('}')[-1]
        if tag == 'image':
            ref[i] = [(0, 0), (float(el.get('width', 0)), float(el.get('height', 0)))]
        elif tag == 'g':
            pts = [pt for p in el.iter('{%s}path' % SVGNS) for pt in _path_points(p.get('d'))]
            if pts:
                ref[i] = pts
    # A drawing often packs many dimension lines and arrowheads into ONE path object. Split every drawn path into one
    # path per sub-path (same style) so each piece can be judged on its own. Glyph outlines in <defs> are left alone.
    def spills(el, ctm):
        bb = _bbox(_path_points(el.get('d')), _compose(ctm, _matrix(el.get('transform'))))
        return bool(bb) and (bb[0] < box[0] - 3 or bb[1] < box[1] - 3 or bb[2] > box[2] + 3 or bb[3] > box[3] + 3)

    packed = []                                       # arrowheads taken out of joined paths

    def loose_arrowheads(parts):
        """Which pieces of a joined path are arrowheads standing on their own (not a hole inside another piece)."""
        boxes = [_bbox(_path_points(x), (1, 0, 0, 1, 0, 0)) for x in parts]
        inside = lambda a, b: a[0] >= b[0] and a[1] >= b[1] and a[2] <= b[2] and a[3] <= b[3]
        return {k for k, x in enumerate(parts) if boxes[k] and _tiny_straight(x) and _pointed(x)
                and not any(j != k and boxes[j] and inside(boxes[k], boxes[j]) for j in range(len(parts)))}

    def split(parent, ctm=(1, 0, 0, 1, 0, 0)):
        for el in list(parent):
            tag = el.tag.split('}')[-1]
            if tag in ('defs', 'clipPath', 'mask', 'symbol'):
                continue
            if tag == 'g':
                split(el, _compose(ctm, _matrix(el.get('transform'))))
            elif tag == 'path':
                d = el.get('d') or ''
                parts = [x for x in re.split(r'(?=[Mm])', d) if x.strip()]
                # A FILLED compound path inside the part is usually lettering or a logo, and its sub-paths are what cut the holes
                # in it, so it stays whole. It is split when it reaches outside the art box (a sheet frame drawn as one path),
                # or every piece is a tiny straight shape (a pack of arrowheads). Stroke-only paths have no holes to lose.
                outline_only = el.get('fill') == 'none' or (el.get('fill') is None and parent.get('fill') == 'none')
                joined = len(parts) > 1 and not (outline_only or spills(el, ctm) or all(_tiny_straight(x) for x in parts))
                if joined:
                    drop = set() if exact else loose_arrowheads(parts)
                    if drop:
                        packed.extend(drop)
                        el.set('d', ' '.join(x.strip() for k, x in enumerate(parts) if k not in drop) + ' ')
                if len(parts) > 1 and not joined:
                    at = list(parent).index(el)
                    parent.remove(el)
                    for k, part in enumerate(parts):
                        n = copy.deepcopy(el); n.set('d', part.strip() + ' ')
                        parent.insert(at + k, n)
    split(root)
    items = []

    def clean(v):
        return v not in (None, 'none', 'None', 'transparent')

    def collect(parent, ctm, inh):
        for el in list(parent):
            tag = el.tag.split('}')[-1]
            if tag in ('defs', 'clipPath', 'mask', 'symbol', 'metadata', 'title', 'desc', 'style', 'linearGradient', 'radialGradient', 'pattern'):
                continue
            m = _compose(ctm, _matrix(el.get('transform')))
            if tag == 'g':
                collect(el, m, {'fill': el.get('fill', inh['fill']), 'stroke': el.get('stroke', inh['stroke'])})
                continue
            it = {'el': el, 'tag': tag, 'bb': None, 'npts': 0, 'closed': False, 'filled': False, 'stroked': False, 'glyph': False}
            fill, stroke = el.get('fill', inh['fill']), el.get('stroke', inh['stroke'])
            it['filled'], it['stroked'] = clean(fill) if fill is not None else True, clean(stroke)
            if tag == 'path':
                pts = _path_points(el.get('d')); it['npts'] = len(pts); it['closed'] = bool(re.search(r'[Zz]', el.get('d') or ''))
                it['bb'] = _bbox(pts, m)
                it['ends'] = []
                if len(pts) == 2:
                    it['ends'] = [(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]) for x, y in pts]
            elif tag == 'image':
                x, y, w, h = (float(el.get(k, 0)) for k in ('x', 'y', 'width', 'height'))
                it['bb'] = _bbox([(x, y), (x + w, y + h)], m)
            elif tag == 'use':
                pts = ref.get((el.get('{%s}href' % XLNS) or el.get('href') or '').lstrip('#'))
                dx, dy = float(el.get('x', 0)), float(el.get('y', 0))
                # a glyph whose shape is not known here counts as a point where it is placed: outside the art box it goes (kept
                # always, the notes and the title block stayed in and stretched the art box over the whole sheet)
                it['bb'] = _bbox([(x + dx, y + dy) for x, y in pts], m) if pts else _bbox([(dx, dy)], m)
                it['glyph'] = bool(pts) and (el.get('{%s}href' % XLNS) or '').startswith('#glyph')
            else:
                continue
            it['i'] = len(items); el.set('data-i', str(it['i'])); items.append(it)
    collect(root, (1, 0, 0, 1, 0, 0), {'fill': None, 'stroke': None})

    boxarea = max(1e-6, (box[2] - box[0]) * (box[3] - box[1]))

    def area(it):
        return (it['bb'][2] - it['bb'][0]) * (it['bb'][3] - it['bb'][1]) if it['bb'] else 0
    # a frame or picture far bigger than the art box (the sheet border, a background) is not part of the part
    # and an outline that holds the whole art box with room to spare is the sheet's own border, not the art's die line (that one
    # fits the art box closely)
    def sheet_border(it):
        b = it['bb']
        slack = 25.0          # the art box may stick out of the border a little
        return area(it) > 1.5 * boxarea and b[0] <= box[0] + slack and b[1] <= box[1] + slack and b[2] >= box[2] - slack and b[3] >= box[3] - slack
    cand = [it for it in items if it['bb'] is None or (_share_inside(it['bb'], box) >= share and area(it) <= 4 * boxarea and not sheet_border(it))]
    removed = {'leader_lines': 0, 'arrowheads': 0, 'outside_text': 0}
    removed['arrowheads'] += len(packed)
    keep = []
    leader_ends = []
    straight = [it for it in items if it['tag'] == 'path' and it['stroked'] and not it['filled'] and it['npts'] == 2]
    leaders = {it['i'] for it in straight}
    lone = set()
    if exact:
        # an arrowhead stands alone; some CAD lettering is built from hundreds of tiny triangles packed side by side
        tiny = [it for it in items if it['tag'] == 'path' and it['filled'] and it['bb'] and _tiny_straight(it['el'].get('d'), it['bb'])]
        grid = {}
        for it in tiny:
            grid.setdefault((int(it['bb'][0] // 8), int(it['bb'][1] // 8)), []).append(it)
        touches = lambda a, b: a[0] <= b[2] + 0.6 and b[0] <= a[2] + 0.6 and a[1] <= b[3] + 0.6 and b[1] <= a[3] + 0.6
        for it in tiny:
            gx, gy = int(it['bb'][0] // 8), int(it['bb'][1] // 8)
            near = sum(o is not it and touches(it['bb'], o['bb']) for dx in (-2, -1, 0, 1, 2) for dy in (-2, -1, 0, 1, 2) for o in grid.get((gx + dx, gy + dy), []))
            if near < 2 and _pointed(it['el'].get('d')):
                lone.add(it['i'])
        close = lambda a, b, r: abs(a[0] - b[0]) <= r and abs(a[1] - b[1]) <= r
        out = lambda p: not (box[0] <= p[0] <= box[2] and box[1] <= p[1] <= box[3])
        heads = [it['bb'] for it in items if it['i'] in lone]
        at_head = lambda p: any(b[0] - 1 <= p[0] <= b[2] + 1 and b[1] - 1 <= p[1] <= b[3] + 1 for b in heads)
        leaders = {it['i'] for it in straight if any(out(p) or at_head(p) for p in it['ends'])}
        grew = True
        while grew:                      # the rest of a bent leader
            grew = False
            ends = [p for it in straight if it['i'] in leaders for p in it['ends']]
            for it in straight:
                if it['i'] not in leaders and any(out(q) and close(p, q, 0.3) for p in it['ends'] for q in ends):
                    leaders.add(it['i']); grew = True
    for it in cand:
        if it['i'] in leaders:
            removed['leader_lines'] += 1; leader_ends.extend(it['ends']); continue
        keep.append(it)

    # An arrowhead is a tiny straight-sided shape. A tiny TRIANGLE or a notched DART is one (no letter is either). A plain
    # four-cornered one also matches the letters l and i in outlined text, so it is removed only AT THE END of a leader or
    # dimension line.
    def at_a_leader(bb, reach=2.0):
        return any(bb[0] - reach <= x <= bb[2] + reach and bb[1] - reach <= y <= bb[3] + reach for x, y in leader_ends)

    for it in list(keep):
        d = it['el'].get('d')
        arrow = it['i'] in lone if exact else (it['tag'] == 'path' and (it['filled'] or it['stroked']) and it['bb'] and _tiny_straight(d, it['bb']) and (_pointed(d) or at_a_leader(it['bb'])))
        if arrow:
            removed['arrowheads'] += 1; keep.remove(it)

    def union(its):
        bbs = [i['bb'] for i in its if i['bb']]
        return (min(b[0] for b in bbs), min(b[1] for b in bbs), max(b[2] for b in bbs), max(b[3] for b in bbs)) if bbs else None

    shapes = [it for it in keep if not it['glyph'] and it['bb']]
    die = None
    for it in sorted([i for i in shapes if i['stroked'] and not i['filled'] and i['closed'] and i['npts'] >= 8], key=lambda i: -(i['bb'][2] - i['bb'][0]) * (i['bb'][3] - i['bb'][1])):
        others = [o for o in shapes if o is not it]
        u = union(others)
        t = 2.0
        if u and it['bb'][0] <= u[0] + t and it['bb'][1] <= u[1] + t and it['bb'][2] >= u[2] - t and it['bb'][3] >= u[3] - t:
            die = it; break
    body = [it for it in keep if it is not die]
    core = union([it for it in body if not it['glyph'] and it['bb']])
    art = []
    for it in body:
        if it['glyph'] and it['bb'] and core:
            cx, cy = (it['bb'][0] + it['bb'][2]) / 2, (it['bb'][1] + it['bb'][3]) / 2
            if not (core[0] - 1 <= cx <= core[2] + 1 and core[1] - 1 <= cy <= core[3] + 1):
                removed['outside_text'] += 1; continue
        art.append(it)

    def build(its):
        ids = {str(i['i']) for i in its}
        r = copy.deepcopy(root)

        def prune(parent):
            for el in list(parent):
                tag = el.tag.split('}')[-1]
                if tag in ('defs', 'clipPath', 'mask', 'symbol', 'metadata', 'title', 'desc', 'style', 'linearGradient', 'radialGradient', 'pattern'):
                    continue
                if tag == 'g':
                    prune(el)
                    if not any(c.tag.split('}')[-1] not in ('title', 'desc') for c in el):
                        parent.remove(el)
                elif el.get('data-i') is not None:
                    if el.get('data-i') not in ids:
                        parent.remove(el)
        prune(r)
        for el in r.iter():
            el.attrib.pop('data-i', None)
        bb = union(its)
        if bb:
            r.set('width', '%.2fpt' % (bb[2] - bb[0])); r.set('height', '%.2fpt' % (bb[3] - bb[1]))
            r.set('viewBox', '%.2f %.2f %.2f %.2f' % (bb[0], bb[1], bb[2] - bb[0], bb[3] - bb[1]))
        return ET.tostring(r, encoding='unicode'), bb
    art_svg, art_bb = build(art)
    die_svg, die_bb = build([die]) if die else (None, None)
    return {'art_svg': art_svg, 'art_bbox': art_bb, 'die_svg': die_svg, 'die_bbox': die_bb, 'removed': removed}


def find(img, thin_in=THIN_IN):
    """-> (candidates best-first [{box px, area}], H, W, snap) ; snap(box) returns (box, snapped_to_cut_line)."""
    a = np.asarray(img.convert('RGB')).astype(int)
    H, W = a.shape[:2]
    mn = a.min(2)
    ink = (255 - mn) > 40
    pink = (a[:, :, 0] > 170) & (a[:, :, 1] < 160) & (a[:, :, 2] > 110) & ((a[:, :, 0] - a[:, :, 1]) > 60)
    k = max(3, int(round(thin_in * DPI)) | 1)
    bold = opening(ink & ~pink, k)
    m = int(MARGIN_IN * DPI)
    bold[:m, :] = False; bold[-m:, :] = False; bold[:, :m] = False; bold[:, -m:] = False
    bold[int(BOTTOM_ZONE * H):, :] = False
    pl, pn = components(np.asarray(Image.fromarray((pink * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(5))) > 127)
    pboxes = []
    for i in range(1, pn + 1):
        ys, xs = np.nonzero(pl == i)
        if len(xs) >= 40:
            pboxes.append([int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1])

    def snap(box):
        bx0, by0, bx1, by1 = box
        bw, bh = bx1 - bx0, by1 - by0
        pad, pick = 0.15 * DPI, None
        for x0, y0, x1, y1 in pboxes:
            if x0 <= bx0 + pad and y0 <= by0 + pad and x1 >= bx1 - pad and y1 >= by1 - pad:
                area = (x1 - x0) * (y1 - y0)
                if area <= 3 * bw * bh and (pick is None or area < pick[0]):
                    pick = (area, [x0, y0, x1, y1])
        return (pick[1], True) if pick else (box, False)

    if not bold.any():
        return [], H, W, snap
    cell = 4
    gh, gw = H // cell, W // cell
    coarse = bold[:gh * cell, :gw * cell].reshape(gh, cell, gw, cell).any(axis=(1, 3))
    g = int(GAP_IN * DPI / cell)
    closed = np.asarray(Image.fromarray((coarse * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(2 * g + 1))) > 127
    lab, n = components(closed)
    cands = []
    for i in range(1, n + 1):
        cells = (lab == i) & coarse
        if not cells.any():
            continue
        ys, xs = np.nonzero(cells)
        cands.append({'box': [int(xs.min()) * cell, int(ys.min()) * cell, (int(xs.max()) + 1) * cell, (int(ys.max()) + 1) * cell],
                      'area': int(cells.sum()) * cell * cell})
    cands.sort(key=lambda c: -c['area'])
    return cands[:8], H, W, snap


def aspect_err(box, size):
    bw, bh = box[2] - box[0], box[3] - box[1]
    if bw <= 0 or bh <= 0:
        return 9.0
    ab, ag = max(bw, bh) / min(bw, bh), max(size) / min(size)
    return abs(ab - ag) / ag


def choose(img, size):
    """Best candidate. With an expected decal size [L, W] (inches, any scale), prefer the candidate whose shape matches,
    retrying with a finer thin-ink filter when none does. -> (chosen, all candidates, H, W, snap, matched_quote or None)"""
    last = None
    for thin in (THIN_IN, 0.04, 0.02) if size else (THIN_IN,):
        cands, H, W, snap = find(img, thin)
        if not cands:
            continue
        if not size:
            return cands[0], cands, H, W, snap, None
        top = cands[0]['area']
        good = []
        for c in cands:
            if c['area'] < 0.15 * top:
                continue
            box, _ = snap(c['box'])
            e = min(aspect_err(box, size), aspect_err(c['box'], size))
            if e < 0.2:
                good.append((e, -c['area'], c))
        if good:
            good.sort(key=lambda t: (t[0], t[1]))
            return good[0][2], cands, H, W, snap, True
        if last is None:
            last = (cands[0], cands, H, W, snap, False)   # nothing matched the expected shape: keep the first guess, flagged
    return last if last else (None, [], 0, 0, None, None)


def process(pdf, outdir, page, size=None):
    name = os.path.splitext(os.path.basename(pdf))[0]
    with tempfile.TemporaryDirectory() as td:
        base = os.path.join(td, 'p')
        sh('pdftoppm', '-png', '-r', str(DPI), '-f', str(page), '-l', str(page), '-singlefile', pdf, base)
        img = Image.open(base + '.png').convert('RGB')
        svgp = os.path.join(td, 'p.svg')
        sh('pdftocairo', '-svg', '-f', str(page), '-l', str(page), pdf, svgp)
        svg = open(svgp, encoding='utf-8').read()
    best, cands, H, W, snap, matched = choose(img, size)
    pw, ph = page_size_pt(pdf, page)
    s = pw / (W or img.size[0])     # px -> pt
    rec = {'name': name, 'pdf': os.path.abspath(pdf), 'page': page, 'page_pt': [pw, ph], 'found': best is not None}
    d = ImageDraw.Draw(img)
    if best is not None:
        box, snapped = snap(best['box'])
        others = [c for c in cands if c is not best]
        second = max([c['area'] for c in others], default=0)
        ratio = best['area'] / max(1, second)
        if size:
            conf = 'high' if matched else 'low'
        else:
            conf = 'high' if ratio >= 3 or snapped else ('medium' if ratio >= 1.6 else 'low')
        pad = 0.04 * DPI
        x0, y0, x1, y1 = box
        if not snapped:
            x0, y0, x1, y1 = max(0, x0 - pad), max(0, y0 - pad), min(W, x1 + pad), min(H, y1 + pad)
        box_pt = [round(x0 * s, 2), round(y0 * s, 2), round(x1 * s, 2), round(y1 * s, 2)]
        rec.update(box_pt=box_pt, size_in=[round((box_pt[2] - box_pt[0]) / 72, 3), round((box_pt[3] - box_pt[1]) / 72, 3)],
                   confidence=conf, snapped_to_cut_line=snapped, runner_up_ratio=round(ratio, 2), expected_size_in=size,
                   matches_expected_shape=matched, others=[[round(v * s, 2) for v in c['box']] for c in others[:3]])
        for c in others[:3]:
            d.rectangle(c['box'], outline=(255, 140, 0), width=2)
        d.rectangle([x0, y0, x1, y1], outline=(0, 170, 60) if matched is not False else (220, 30, 30), width=4)
        w_pt, h_pt = box_pt[2] - box_pt[0], box_pt[3] - box_pt[1]
        iso = isolate(svg, box_pt)
        with open(os.path.join(outdir, name + '.art.svg'), 'w', encoding='utf-8') as f:
            f.write(iso['art_svg'])
        rec['art_svg'] = name + '.art.svg'
        rec['art_bounds_pt'] = [round(v, 2) for v in iso['art_bbox']] if iso['art_bbox'] else None
        rec['stripped'] = iso['removed']
        if iso['die_svg']:
            with open(os.path.join(outdir, name + '.die.svg'), 'w', encoding='utf-8') as f:
                f.write(iso['die_svg'])
            rec['die_svg'] = name + '.die.svg'
            rec['die_bounds_pt'] = [round(v, 2) for v in iso['die_bbox']]
    img.save(os.path.join(outdir, name + '.png'), optimize=True)
    rec['overlay'] = name + '.png'
    return rec


def write_index(outdir, recs):
    cards = []
    for r in recs:
        if r['found']:
            meta = '%s confidence &middot; %.2f x %.2f in%s' % (r['confidence'], r['size_in'][0], r['size_in'][1], ' &middot; snapped to cut line' if r['snapped_to_cut_line'] else '')
            art = '<a href="%s">art only (vector svg)</a>' % html.escape(r['art_svg'])
        else:
            meta, art = 'NOTHING FOUND', ''
        cards.append('<div class="c %s"><div class="h"><b>%s</b><span>%s</span></div><a href="%s"><img src="%s" loading="lazy"></a><div class="f">%s</div></div>'
                     % (r.get('confidence', 'none'), html.escape(r['name']), meta, html.escape(r['overlay']), html.escape(r['overlay']), art))
    counts = {k: sum(1 for r in recs if r.get('confidence', 'none') == k) for k in ('high', 'medium', 'low', 'none')}
    page = '''<!doctype html><meta charset="utf-8"><title>find-art</title>
<style>body{font:14px system-ui;margin:16px;background:#f5f6f8;color:#1d2330}h1{font-size:18px;margin:0 0 4px}.sum{margin-bottom:12px;color:#555}
.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(420px,1fr));gap:12px}.c{background:#fff;border:1px solid #ddd;border-radius:8px;padding:8px;border-top:4px solid #15803d}
.c.medium{border-top-color:#b45309}.c.low,.c.none{border-top-color:#b91c1c}.h{display:flex;justify-content:space-between;gap:8px;margin-bottom:6px}.h span{color:#666;font-size:12px}
img{width:100%%;border:1px solid #eee}.f{margin-top:6px;font-size:12px}</style>
<h1>find-art: proposed artwork on each drawing</h1>
<div class="sum">%d drawings &middot; high %d &middot; medium %d &middot; low %d &middot; nothing found %d. Green box = proposed art. Orange = other candidates. Click a page to open it full size.</div>
<div class="g">%s</div>''' % (len(recs), counts['high'], counts['medium'], counts['low'], counts['none'], '\n'.join(cards))
    with open(os.path.join(outdir, 'index.html'), 'w', encoding='utf-8') as f:
        f.write(page)


def main():
    ap = argparse.ArgumentParser(description='Find the artwork on engineering drawing PDFs (rules, no AI model).')
    ap.add_argument('src', help='a PDF or a folder of PDFs')
    ap.add_argument('--out', default='find-art-out')
    ap.add_argument('--page', type=int, default=1)
    ap.add_argument('--size', help='expected decal size in inches, e.g. 2.0x1.38 (one PDF)')
    ap.add_argument('--sizes', help='JSON file {"100-0001": [4.307, 0.491], ...}: expected decal size per drawing (from the quote)')
    a = ap.parse_args()
    pdfs = [a.src] if os.path.isfile(a.src) else sorted(os.path.join(a.src, f) for f in os.listdir(a.src) if f.lower().endswith('.pdf'))
    os.makedirs(a.out, exist_ok=True)
    sizes = json.load(open(a.sizes)) if a.sizes else {}
    recs = []
    for p in pdfs:
        try:
            nm = os.path.splitext(os.path.basename(p))[0]
            sz = [float(v) for v in a.size.lower().split('x')] if a.size else sizes.get(nm)
            r = process(p, a.out, a.page, sz)
        except Exception as e:  # keep going; report it on the card
            r = {'name': os.path.basename(p), 'found': False, 'overlay': '', 'error': str(e)}
        recs.append(r)
        print('%-14s %s' % (r['name'], ('%s %.2fx%.2f in' % (r['confidence'], *r['size_in'])) if r.get('found') else 'NOTHING FOUND'))
    with open(os.path.join(a.out, 'boxes.json'), 'w') as f:
        json.dump(recs, f, indent=1)
    write_index(a.out, recs)
    print('\nOpen %s' % os.path.abspath(os.path.join(a.out, 'index.html')))


if __name__ == '__main__':
    sys.exit(main())
