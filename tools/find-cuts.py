#!/usr/bin/env python3
"""
find-cuts: reads the cut lines straight out of an engineering drawing's vectors, with plain rules (no AI model, no tracing).

  python3 tools/find-cuts.py <drawing.pdf | folder> [--out DIR] [--sizes file.json] [--routing file.json]

It tries, in order, and says which one it used:
  1. legend   The drawing has a colour key ("KISS CUT", "THROUGH CUT", "PERFORATION CUT", "DIECUT OUTLINE", "CUT-LINE",
              or a note like "GREEN OUTLINE IS THE DIE-CUT LINE"). Every line drawn in that colour is that kind of cut.
  2. outline  No key: the closed outline whose size and shape match the quote's decal size (drawn as a line, joined from
              CAD segments, or the edge of a filled shape). What kind of cut it is comes from the routing.
  3. none     Nothing matched. The artist draws it (PGA leaves the part without a cut line).
Curves are the drawing's own curves, so nothing is traced from pixels.
Shop colours in the output: kiss = magenta, through = cyan. Perforation is kept separate. Unknown = grey.
With --art it also writes the artwork: <name>.art.svg (the drawing's own vectors inside the cut lines), or, when the
drawing shows the artwork as a separate picture, <name>.art.png: that picture laid flat on the cut lines (picture_art.py).
Needs: poppler (pdftoppm, pdftocairo, pdftotext, pdfimages), python3 with numpy and pillow.
"""
import argparse, html, importlib.util, json, math, os, re, subprocess, sys, tempfile
import xml.etree.ElementTree as ET

_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location('find_art', os.path.join(_here, 'find-art.py'))
fa = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(fa)
sys.path.insert(0, _here)
import picture_art
import part_dimensions

SHOP = {'kiss': '#ec008c', 'through': '#00aeef', 'perf': '#00a650', 'unknown': '#808080'}
LABELS = [  # (kind, pattern on one printed phrase)
    ('kiss', r'KISS[- ]?CUT([- ]?LINE)?'),
    ('through', r'(BACKING )?THR(OUGH|U)[- ]?CUT([- ]?LINE)?'),
    ('perf', r'PERF(ORATION)?([- ]?CUT)?([- ]?LINE)?'),
    ('die', r'DIE[- ]?CUT[- ]?(OUTLINE|LINE)'),
    ('through', r'CUT[- ]?LINE'),
]
HUES = {'GREEN': (80, 170), 'CYAN': (170, 215), 'BLUE': (195, 260), 'MAGENTA': (290, 345), 'PINK': (290, 350), 'RED': (-15, 15), 'ORANGE': (15, 45)}
TOK = re.compile(r'[MLCZ]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?')


def rgb(v):
    m = re.match(r'rgb\(([\d.]+)%,\s*([\d.]+)%,\s*([\d.]+)%\)', v or '')
    return tuple(float(x) for x in m.groups()) if m else None


def same_colour(a, b, tol=3.0):
    return bool(a and b) and max(abs(x - y) for x, y in zip(a, b)) <= tol


def subpaths(d, m):
    """pdftocairo path data -> [{'segs': [('L', p0, p1) | ('C', p0, c1, c2, p1)], 'closed': bool}] in page points."""
    def tp(x, y):
        return (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])
    t, i, out, cur, start, at, cmd = TOK.findall(d or ''), 0, [], None, None, None, None
    while i < len(t):
        if t[i] in 'MLCZ':
            cmd = t[i]; i += 1
        if cmd == 'Z':
            if cur and at != start:
                cur['segs'].append(('L', at, start))
            if cur:
                cur['closed'] = True; at = start
            cmd = None; continue
        if cmd == 'M':
            at = start = tp(float(t[i]), float(t[i + 1])); i += 2
            cur = {'segs': [], 'closed': False}; out.append(cur); cmd = 'L'
        elif cmd == 'L':
            p = tp(float(t[i]), float(t[i + 1])); i += 2
            cur['segs'].append(('L', at, p)); at = p
        elif cmd == 'C':
            p = [tp(float(t[i + k]), float(t[i + k + 1])) for k in (0, 2, 4)]; i += 6
            cur['segs'].append(('C', at, p[0], p[1], p[2])); at = p[2]
        else:
            i += 1
    out = [s for s in out if s['segs']]
    for s in out:
        if not s['closed'] and dist(s['segs'][0][1], s['segs'][-1][-1]) < 0.3:
            s['closed'] = True
    return out


def dist(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def flat(segs, steps=12):
    pts = [segs[0][1]]
    for s in segs:
        if s[0] == 'L':
            pts.append(s[2])
        else:
            _, a, b, c, d = s
            for k in range(1, steps + 1):
                u = k / steps; v = 1 - u
                pts.append((v ** 3 * a[0] + 3 * v * v * u * b[0] + 3 * v * u * u * c[0] + u ** 3 * d[0],
                            v ** 3 * a[1] + 3 * v * v * u * b[1] + 3 * v * u * u * c[1] + u ** 3 * d[1]))
    return pts


def bbox(pts):
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return (min(xs), min(ys), max(xs), max(ys))


def area(pts):
    return abs(sum(pts[i][0] * pts[i - 1][1] - pts[i - 1][0] * pts[i][1] for i in range(len(pts)))) / 2


def drawn_paths(svg_text):
    """Every path actually drawn on the page (not glyphs or clip shapes), with its colours."""
    root = ET.fromstring(svg_text.encode('utf-8'))
    out = []

    def walk(parent, ctm, inh):
        for el in parent:
            tag = el.tag.split('}')[-1]
            if tag in ('defs', 'clipPath', 'mask', 'symbol', 'metadata', 'pattern'):
                continue
            m = fa._compose(ctm, fa._matrix(el.get('transform')))
            st = {k: el.get(k, inh.get(k)) for k in ('fill', 'stroke')}
            if tag == 'g':
                walk(el, m, st)
            elif tag == 'path':
                subs = subpaths(el.get('d'), m)
                if not subs:
                    continue
                for s in subs:
                    s['pts'] = flat(s['segs']); s['bb'] = bbox(s['pts'])
                stroke = rgb(st['stroke'])
                fill = None if st['fill'] == 'none' else (rgb(st['fill']) or ((0.0, 0.0, 0.0) if st['fill'] is None else None))
                out.append({'stroke': stroke, 'fill': fill, 'subs': subs, 'i': len(out), 'bb': bbox([p for s in subs for p in s['pts']])})
    walk(root, (1, 0, 0, 1, 0, 0), {})
    return out


def phrases(pdf, page):
    """Printed text as phrases (words on one line that sit close together) with their boxes."""
    with tempfile.TemporaryDirectory() as td:
        f = os.path.join(td, 'w.html')
        subprocess.run(['pdftotext', '-bbox', '-f', str(page), '-l', str(page), pdf, f], check=True, capture_output=True)
        s = open(f, encoding='utf-8', errors='replace').read()
    words = [(float(a), float(b), float(c), float(d), html.unescape(w)) for a, b, c, d, w in
             re.findall(r'<word xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([^<]*)</word>', s)]
    words.sort(key=lambda w: (round((w[1] + w[3]) / 2 / 3), w[0]))
    out = []
    for x0, y0, x1, y1, w in words:
        h = y1 - y0
        for p in reversed(out[-12:]):
            if abs((p['bb'][1] + p['bb'][3]) / 2 - (y0 + y1) / 2) < 0.5 * h and -1 <= x0 - p['bb'][2] <= 0.9 * h:
                p['text'] += ' ' + w; p['words'].append((x0, y0, x1, y1, w)); p['bb'] = (p['bb'][0], min(p['bb'][1], y0), x1, max(p['bb'][3], y1)); break
        else:
            out.append({'text': w, 'bb': (x0, y0, x1, y1), 'words': [(x0, y0, x1, y1, w)]})
    return out


def swatch_left_of(paths, bb):
    """The small key square just left of a label."""
    cy, h, best = (bb[1] + bb[3]) / 2, bb[3] - bb[1], None
    for p in paths:
        x0, y0, x1, y1 = p['bb']; w, ht = x1 - x0, y1 - y0
        if not (5 <= w <= 45 and 5 <= ht <= 45 and 0.5 <= w / ht <= 2.0 and p['subs'][0]['closed']):
            continue
        gap = bb[0] - x1
        if -1 <= gap <= 60 and y0 - 0.4 * h <= cy <= y1 + 0.4 * h and (best is None or gap < best[0]):
            best = (gap, p)
    return best[1] if best else None


def hue(c):
    import colorsys
    h, s, v = colorsys.rgb_to_hsv(c[0] / 100, c[1] / 100, c[2] / 100)
    return h * 360, s, v


def is_key_square(p, text):
    """A colour-key or colour-information square: small, near square, with a label just to its right."""
    x0, y0, x1, y1 = p['bb']; w, h = x1 - x0, y1 - y0
    if not (5 <= w <= 45 and 5 <= h <= 45 and 0.7 <= w / h <= 1.4):
        return False
    return any(-1 <= t['bb'][0] - x1 <= 60 and y0 - 4 <= (t['bb'][1] + t['bb'][3]) / 2 <= y1 + 4 for t in text)


def is_revision_mark(bb, text):
    """A small balloon around a revision number, or the digits drawn inside it."""
    if max(bb[2] - bb[0], bb[3] - bb[1]) > 32:
        return False
    cx, cy = (bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2
    for t in text:
        if not re.fullmatch(r'0?\d', t['text'].strip()):
            continue
        a = t['bb']
        if (bb[0] <= (a[0] + a[2]) / 2 <= bb[2] and bb[1] <= (a[1] + a[3]) / 2 <= bb[3]) or (a[0] - 3 <= cx <= a[2] + 3 and a[1] - 3 <= cy <= a[3] + 3):
            return True
    return False


def key_labels(paths, text):
    """Every "KISS CUT"-style label that has a colour square beside it."""
    keys, taken = [], set()
    for ph in text:
        words = ph['words']
        for n in (4, 3, 2, 1):                      # longest first: "BACKING THROUGH CUT" before "THROUGH CUT"
            for i in range(len(words) - n + 1):
                if any((id(ph), k) in taken for k in range(i, i + n)):
                    continue
                t = ' '.join(w[4] for w in words[i:i + n]).upper().strip(' "\u201c\u201d.:,')
                for kind, pat in LABELS:
                    if re.fullmatch(pat, t):
                        bb = (words[i][0], min(w[1] for w in words[i:i + n]), words[i + n - 1][2], max(w[3] for w in words[i:i + n]))
                        sw = swatch_left_of(paths, bb)
                        if sw:
                            keys.append({'kind': kind, 'colour': sw['stroke'] or sw['fill'], 'label': t, 'swatch': sw['i']})
                            taken.update((id(ph), k) for k in range(i, i + n))
                        break
    return keys


def outer_subpaths(subs):
    """The outside edge(s) of a filled shape: pieces not sitting inside another piece of the same shape."""
    def inside(a, b):
        return a[0] >= b[0] - 0.2 and a[1] >= b[1] - 0.2 and a[2] <= b[2] + 0.2 and a[3] <= b[3] + 0.2
    return [s for i, s in enumerate(subs) if not any(j != i and inside(s['bb'], o['bb']) and area(o['pts']) > area(s['pts']) for j, o in enumerate(subs))]


def from_legend(paths, text):
    keys = key_labels(paths, text)
    whole = ' '.join(p['text'] for p in text).upper()
    for m in re.finditer(r'(%s) (?:OUTLINE|LINE) IS THE (DIE|KISS)[- ]?CUT' % '|'.join(HUES), whole):
        lo, hi = HUES[m.group(1)]
        found = {p['stroke'] for p in paths if p['stroke'] and hue(p['stroke'])[1] > 0.6 and hue(p['stroke'])[2] > 0.35
                 and (lo <= hue(p['stroke'])[0] <= hi or lo <= hue(p['stroke'])[0] - 360 <= hi)}
        keys.extend({'kind': 'kiss' if m.group(2) == 'KISS' else 'die', 'colour': c, 'label': m.group(0), 'swatch': -1} for c in found)
    swatches = {k['swatch'] for k in keys}
    lines = []

    def nearest(c):
        """Which key a drawn colour belongs to: the closest one, if close enough to be the same ink."""
        got = [(max(abs(x - y) for x, y in zip(c, k['colour'])), i) for i, k in enumerate(keys) if c and k['colour']]
        got = [g for g in got if g[0] <= 18]
        return keys[min(got)[1]] if got else None

    for p in paths:
        if p['i'] in swatches or is_key_square(p, text):
            continue
        # drawn as a line in the key colour, or as a shape filled with it (an expanded line, or the rim under the art)
        k, slack = nearest(p['stroke']), 1.5
        pieces = p['subs'] if k else []
        if not k:
            k, slack = nearest(p['fill']), 2.5          # the wider slack drops the inner edge of an expanded line
            pieces = sorted(p['subs'], key=lambda s: -area(s['pts'])) if k and hue(k['colour'])[1] > 0.5 else []
        for s in pieces:
            bb = s['bb']
            if max(bb[2] - bb[0], bb[3] - bb[1]) < 4 or is_revision_mark(bb, text):
                continue
            if any(l['kind'] == k['kind'] and max(abs(a - b) for a, b in zip(bb, l['bb'])) < slack for l in lines):
                continue
            lines.append({'kind': k['kind'], 'segs': s['segs'], 'closed': s['closed'] or bool(p['fill'] and not p['stroke']), 'bb': bb, 'from': k['label']})
    return lines, keys


def chain_loops(open_subs, tol=0.6):
    """Join separate CAD line and arc pieces into closed loops; dimension and leader lines dangle and fall away."""
    nodes = []
    grid = {}

    def node(p):
        gx, gy = int(p[0] / tol), int(p[1] / tol)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for n in grid.get((gx + dx, gy + dy), []):
                    if dist(nodes[n], p) <= tol:
                        return n
        nodes.append(p); grid.setdefault((gx, gy), []).append(len(nodes) - 1)
        return len(nodes) - 1
    edges, adj, seen = [], {}, set()
    for s in open_subs:
        a, b = node(s['segs'][0][1]), node(s['segs'][-1][-1])
        mid = s['pts'][len(s['pts']) // 2]
        key = (min(a, b), max(a, b), round(mid[0]), round(mid[1]))
        if a == b or key in seen:
            continue
        seen.add(key); edges.append((a, b, s['segs']))
        adj.setdefault(a, set()).add(len(edges) - 1); adj.setdefault(b, set()).add(len(edges) - 1)
    stack = [n for n in adj if len(adj[n]) == 1]
    while stack:
        n = stack.pop()
        if len(adj[n]) != 1:
            continue
        e = adj[n].pop(); a, b, _ = edges[e]; other = b if a == n else a
        adj[other].discard(e)
        if len(adj[other]) == 1:
            stack.append(other)
    used, loops = set(), []
    for start in adj:
        for first in list(adj[start]):
            if first in used:
                continue
            segs, n, e, visited = [], start, first, []
            while e is not None and e not in used:
                used.add(e); visited.append(e)
                a, b, s = edges[e]
                if a != n:
                    s = [(x[0],) + tuple(reversed(x[1:])) for x in reversed(s)]
                segs.extend(s); n = b if a == n else a
                if n == start:
                    pts = flat(segs)
                    loops.append({'segs': segs, 'pts': pts, 'bb': bbox(pts)}); break
                nxt = [k for k in adj[n] if k not in used]
                if len(nxt) > 1:      # a junction: carry on as straight as possible
                    came = (segs[-1][-1][0] - segs[-1][-2][0], segs[-1][-1][1] - segs[-1][-2][1])

                    def turn(k):
                        a2, b2, s2 = edges[k]
                        d = (s2[0][2][0] - s2[0][1][0], s2[0][2][1] - s2[0][1][1]) if a2 == n else (s2[-1][-2][0] - s2[-1][-1][0], s2[-1][-2][1] - s2[-1][-1][1])
                        return abs(math.atan2(came[0] * d[1] - came[1] * d[0], came[0] * d[0] + came[1] * d[1]))
                    nxt.sort(key=turn)
                e = nxt[0] if nxt else None
    return loops


def drawing_scale(text):
    """The title block's SCALE, e.g. 3/1 or 3:2: the ratio printed nearest the word SCALE."""
    labels = [{'bb': w[:4]} for t in text for w in t['words'] if w[4].upper().startswith('SCALE')]
    ratios = []
    for t in text:
        for m in re.finditer(r'\b(\d{1,2})\s*[:/]\s*(\d{1,2})\b(?![:/]\d)', t['text']):
            if int(m.group(2)) and int(m.group(1)):
                ratios.append((t['bb'], int(m.group(1)) / int(m.group(2))))
    best = None
    for l in labels:
        for bb, v in ratios:
            d = dist((l['bb'][0], l['bb'][1]), (bb[0], bb[1]))
            if d < 70 and (best is None or d < best[0]):
                best = (d, v)
    return best[1] if best else None


def dimensions(text):
    """Decimal numbers printed on the drawing (its dimensions), in inches."""
    out = set()
    for t in text:
        for w in t['words']:
            m = re.fullmatch(r'(\d{0,2}\.\d{1,4})["\u201d]?', w[4])
            if m and 0.1 <= float(m.group(1)) <= 60:
                out.add(float(m.group(1)))
    return sorted(out)


def from_outline(paths, text, size, page_wh):
    """The closed outline whose size matches the quote's decal size, or else two of the drawing's own dimensions."""
    scale = drawing_scale(text)
    cands, opens, holes = [], [], []
    for p in paths:
        outside = {id(s) for s in outer_subpaths(p['subs'])} if p['fill'] else None
        for s in p['subs']:
            how = 'filled shape edge' if p['fill'] else 'line'
            if outside is not None and id(s) not in outside:
                holes.append({**s, 'how': 'hole in a filled shape'}); continue
            if s['closed'] or p['fill']:                       # a fill closes itself
                cands.append({**s, 'how': how})
            elif p['stroke']:
                opens.append(s)
    cands.extend({**l, 'how': 'joined line'} for l in chain_loops(opens))
    shapes = []
    for c in cands:
        x0, y0, x1, y1 = c['bb']; w, h = x1 - x0, y1 - y0
        if min(w, h) < 12 or w > 0.9 * page_wh[0] or h > 0.78 * page_wh[1] or area(c['pts']) < 0.4 * w * h:
            continue
        if any(x0 <= (t['bb'][0] + t['bb'][2]) / 2 <= x1 and y0 <= (t['bb'][1] + t['bb'][3]) / 2 <= y1
               and re.search(r'^(SCALE|DWG|DRAWN|SHEET)', t['text'].upper().replace(' ', '')) for t in text):
            continue                                       # a title block, not a part
        shapes.append((c, w, h))

    def by_quote():
        if not size:
            return []
        long_in, short_in = max(size), min(size)
        out = []
        for c, w, h in shapes:
            shape_err = abs((max(w, h) / min(w, h)) / (long_in / short_in) - 1)
            k = max(w, h) / 72 / long_in                 # how many times true size it is drawn
            if shape_err > 0.04 or not 0.2 <= k <= 12:
                continue
            clean = min(abs(k / v - 1) for v in (0.25, 0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10) + ((scale,) if scale else ()))
            printed = all(any(abs(v / d - 1) < 0.005 for d in dimensions(text)) for v in (long_in, short_in))
            # An odd scale (a sheet plotted down to fit the paper) is fine when the shape agrees almost exactly AND either both
            # sizes are printed on the drawing, or no dimension on it can be read at all (CAD lettering drawn as lines).
            unread = not dimensions(text)
            if clean <= 0.06 or (shape_err < 0.01 and (printed or unread)):
                out.append({**c, 'scale': round(k, 3), 'err': shape_err + clean, 'matched': 'quote size',
                            'odd_scale': clean > 0.06 and not printed})
        return out

    def by_dimensions():
        # the title block's scale could not be read and no size was given: a full-size view is by far the usual case, so try 1:1
        # (both sides of the outline still have to agree with printed dimensions, so a wrong guess finds nothing rather than something false)
        sc = scale or (1 if not size else None)
        if not sc:
            return []
        dims, out = dimensions(text), []
        for c, w, h in shapes:
            ex = min((abs(w / 72 / sc / d - 1) for d in dims), default=9)
            ey = min((abs(h / 72 / sc / d - 1) for d in dims), default=9)
            if ex <= 0.015 and ey <= 0.015:
                near = lambda v: min(dims, key=lambda d: abs(v / 72 / sc / d - 1))
                out.append({**c, 'scale': sc, 'err': ex + ey, 'matched': 'drawing dimensions %g x %g%s' % (near(w), near(h), '' if scale else ' (scale not readable, taken as 1:1)')})
        return out

    good = by_quote() or by_dimensions()
    if not good:
        return [], 'no closed outline matches %s' % ('the %.3f x %.3f in decal or the drawing dimensions' % (max(size), min(size)) if size else 'the drawing dimensions (no quote size)')
    biggest = max(area(c['pts']) for c in good)
    top = [c for c in good if area(c['pts']) >= 0.9 * biggest]        # the main view, not the small 1:1 copy
    top.sort(key=lambda c: (c['how'] == 'filled shape edge', round(c['err'], 3), -area(c['pts'])))
    outer = top[0]
    lines = [{'kind': 'outline', 'segs': outer['segs'], 'closed': True, 'bb': outer['bb'], 'from': outer['how'], 'scale': outer['scale'], 'matched': outer['matched'],
              'odd_scale': outer.get('odd_scale', False)}]
    # inner cut-outs only when the drawing says there are some
    ob = outer['bb']
    inner = [c for c in cands + (holes if cutout_marks(text) else []) if area(c['pts']) <= 0.8 * area(outer['pts']) and min(c['bb'][2] - c['bb'][0], c['bb'][3] - c['bb'][1]) >= 6
             and ob[0] + 1 < c['bb'][0] and ob[1] + 1 < c['bb'][1] and c['bb'][2] < ob[2] - 1 and c['bb'][3] < ob[3] - 1]
    marks = cutout_marks(text)
    found = []
    if marks:                       # "C/O" printed inside a shape: that shape is cut out (the smallest one around the mark)
        for x, y in marks:
            around = [c for c in inner if c['bb'][0] <= x <= c['bb'][2] and c['bb'][1] <= y <= c['bb'][3]]
            if around:
                found.append(min(around, key=lambda c: area(c['pts'])))
    elif re.search(r'CUT[- ]?OUT', ' '.join(p['text'] for p in text).upper()):    # CAD drawing: the inner outlines
        found = [c for c in inner if c['how'] != 'filled shape edge' and area(c['pts']) >= 0.6 * (c['bb'][2] - c['bb'][0]) * (c['bb'][3] - c['bb'][1])]
    got = []
    for c in found:
        if any(max(abs(a - b) for a, b in zip(c['bb'], g)) < 2 for g in got):
            continue
        got.append(c['bb'])
        lines.append({'kind': 'cutout', 'segs': c['segs'], 'closed': True, 'bb': c['bb'], 'from': 'cut-out'})
    if marks and len(got) < len(marks):
        lines[0]['short'] = '%d of %d marked cut-outs found' % (len(got), len(marks))
    return lines, ''


def cutout_marks(text):
    """Where "C/O" is printed (large letters can come through as separate words: C, /, O)."""
    words = [w for t in text for w in t['words']]
    out = []
    for w in words:
        t, h = w[4].upper(), w[3] - w[1]
        if t in ('C/O', 'C/') or (t == 'C' and any(o[4].startswith('/') and 0 < o[0] - w[0] < 2.5 * h and abs(o[1] - w[1]) < 0.8 * h for o in words)):
            out.append(((w[0] + w[2]) / 2 if t == 'C/O' else w[2], (w[1] + w[3]) / 2))
    return out


def window_sizes(text):
    """Sizes of areas the drawing calls WINDOWS and says to keep clear: they are neither cut nor printed. A callout reads
    "4X / dia .182 / WINDOW" with no "CUT" in it, and a note says "do not ... cut out" or "keep clear"."""
    whole = re.sub(r'\s+', ' ', ' '.join(p['text'] for p in text).upper())
    if not re.search(r'KEEP CLEAR|DO NOT[^.]{0,60}CUT ?OUT', whole):
        return []
    words = [w for t in text for w in t['words']]
    out = []
    for w in words:
        if not w[4].upper().startswith('WINDOW'):
            continue
        h, cx = w[3] - w[1], (w[0] + w[2]) / 2
        if any('CUT' in o[4].upper() and abs((o[1] + o[3]) / 2 - (w[1] + w[3]) / 2) < 0.8 * h and abs(o[0] - w[0]) < 8 * h for o in words):
            continue
        for o in words:                       # a size printed in the same callout, up to three lines above
            m = re.search(r'(\d{0,2}\.\d{1,4})', o[4])
            if m and 0 < w[1] - o[1] < 3.6 * h and abs((o[0] + o[2]) / 2 - cx) < 3 * h:
                out.append(float(m.group(1)))
    return out


def clear_windows(lines, text):
    """-> (the cut lines without the keep-clear windows, those windows)."""
    sizes = window_sizes(text)
    if not sizes or not lines:
        return lines, []
    k = lines[0]['scale'] * 72

    def window(l):
        w, h = l['bb'][2] - l['bb'][0], l['bb'][3] - l['bb'][1]
        return l['kind'] == 'cutout' and abs(w / h - 1) < 0.05 and any(abs(w / k / d - 1) < 0.03 for d in sizes)
    return [l for l in lines if not window(l)], [l for l in lines if window(l)]


def placed_images(svg):
    """Every picture shown on the page -> [(box in page points, placement matrix, pixel width, pixel height)]."""
    root = ET.fromstring(svg.encode('utf-8'))
    sizes = {i.get('id'): (int(float(i.get('width', 0))), int(float(i.get('height', 0)))) for i in root.iter('{%s}image' % fa.SVGNS) if i.get('id')}
    out = []

    def walk(parent, ctm):
        for el in parent:
            tag = el.tag.split('}')[-1]
            if tag in ('defs', 'clipPath', 'mask', 'symbol', 'metadata', 'pattern'):
                continue
            m = fa._compose(ctm, fa._matrix(el.get('transform')))
            x, y = float(el.get('x', 0) or 0), float(el.get('y', 0) or 0)
            wh = None
            if tag == 'use':
                wh = sizes.get((el.get('{%s}href' % fa.XLNS) or el.get('href') or '').lstrip('#'))
            elif tag == 'image':
                wh = (int(float(el.get('width', 0))), int(float(el.get('height', 0))))
            if wh and wh[0] and wh[1]:
                out.append((fa._bbox([(x, y), (x + wh[0], y), (x, y + wh[1]), (x + wh[0], y + wh[1])], m), m, wh[0], wh[1]))
            walk(el, m)
    walk(root, (1, 0, 0, 1, 0, 0))
    return out


def stored_pictures(pdf, page, td):
    """The page's pictures exactly as stored (nothing the drawing draws over them), on white -> {(w, h): [image, ...]}."""
    from PIL import Image
    base = os.path.join(td, 'i')
    rows = [r.split() for r in fa.sh('pdfimages', '-list', '-f', str(page), '-l', str(page), pdf).split('\n')[2:] if r.strip()]
    fa.sh('pdfimages', '-png', '-f', str(page), '-l', str(page), pdf, base)
    out = {}
    for i, r in enumerate(rows):
        f = '%s-%03d.png' % (base, int(r[1]))
        if r[2] != 'image' or not os.path.exists(f):
            continue
        img = Image.open(f).convert('RGB')
        nxt = rows[i + 1] if i + 1 < len(rows) else None
        if nxt and nxt[2] == 'smask':
            m = '%s-%03d.png' % (base, int(nxt[1]))
            if os.path.exists(m):
                white = Image.new('RGB', img.size, 'white')
                img = Image.composite(img, white, Image.open(m).convert('L').resize(img.size))
        out.setdefault(img.size, []).append(img)
    return out


def as_placed(img, m):
    """Turn a stored picture the way the page shows it (quarter turns and mirrorings)."""
    from PIL import Image
    a, b, c, d = m[:4]
    if abs(b) > abs(a):                                       # a quarter turn: stored columns run down the page
        img = img.transpose(Image.Transpose.TRANSPOSE)
        a, d = c, b
    if a < 0:
        img = img.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    if d < 0:
        img = img.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
    return img


def title_block(text, page_wh):
    """Where the title block starts (its top left corner): logos in it are not artwork."""
    for t in text:
        if 'UNLESSOTHERWISE' in t['text'].upper().replace(' ', ''):
            return t['bb'][0] - 25, t['bb'][1] - 12
    return 0, fa.BOTTOM_ZONE * page_wh[1]


def art_from_picture(pdf, page, svg, text, lines, windows, page_wh):
    """The artwork as a placed picture of the part somewhere else on the sheet (flat or a tilted 3D view), laid onto the die
    outline -> what picture_art.best_view gives, or None. Not used when the die view itself already shows artwork."""
    bb = lines[0]['bb']
    die_area = (bb[2] - bb[0]) * (bb[3] - bb[1])
    size = lambda b: (b[2] - b[0]) * (b[3] - b[1])
    pictures = picture_boxes(svg)
    inside = lambda b: bb[0] - 2 <= (b[0] + b[2]) / 2 <= bb[2] + 2 and bb[1] - 2 <= (b[1] + b[3]) / 2 <= bb[3] + 2
    tx, ty = title_block(text, page_wh)
    in_title = lambda b: (b[0] + b[2]) / 2 >= tx and (b[1] + b[3]) / 2 >= ty
    apart = [b for b in pictures if not inside(b) and not in_title(b) and size(b) >= 0.3 * die_area]
    if not apart or any(inside(b) and size(b) >= 0.2 * die_area for b in pictures):
        return None
    # solid vector artwork inside the outline (not lines and small text) means the die view is also the art view
    view = picture_art.render(pdf, page, bb, fa.DPI)
    ink = picture_art.np.asarray(view.convert('L')) < 235
    k = int(round(fa.THIN_IN * fa.DPI)) | 1
    if fa.opening(ink, k).mean() > 0.03:
        return None
    loops = [flat(l['segs'], 40) for l in lines + windows]
    fit_scale = 1 / lines[0]['scale']
    placed = placed_images(svg)
    ppi = 300
    with tempfile.TemporaryDirectory() as td:
        stored = stored_pictures(pdf, page, td)
        views = []
        for b in apart[:6]:
            cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
            for box, m, w, h in placed:
                if box[0] <= cx <= box[2] and box[1] <= cy <= box[3] and size(box) < 4 * size(b):
                    views.extend((as_placed(i, m), 'picture') for i in stored.get((w, h), []))
                    ppi = min(600, max(150, int(round(max(w, h) * 72 / max(box[2] - box[0], box[3] - box[1])))))
        found = picture_art.best_view(views[:8], loops, fit_scale)
    # a picture stored in pieces: take it as the page shows it
    return found or picture_art.best_view([(picture_art.render(pdf, page, b, ppi), 'page') for b in apart[:6]], loops, fit_scale)


def drawing_notes(text, has_pictures):
    """Things the drawing says about its die that the artist (or a later lookup) needs."""
    whole = re.sub(r'\s+', ' ', ' '.join(p['text'] for p in text).upper())
    out = []
    m = re.search(r'DIE[- ]?CUT (?:DIMENSIONS? )?(?:IS|ARE) THE SAME AS ([\d-]+(?: ?& ?[\d-]+)?)', whole)
    if m:
        out.append('drawing says the die cut is the same as %s' % m.group(1))
    if re.search(r'KISS[- ]?CUT EACH IMAGE', whole):
        out.append('drawing says kiss cut each image')
    return out


def colour_lines(lines, routing):
    """Legend lines keep the drawing's kind. Outline lines take it from the routing; cut-outs are through cuts."""
    for l in lines:
        k = l['kind']
        if k == 'die':
            k = 'kiss' if routing == 'kiss' else 'through'
        elif k == 'outline':
            k = routing if routing in ('kiss', 'through') else 'unknown'
        elif k == 'cutout':
            k = 'through'
        l['cut'] = k
    return lines


def path_d(segs):
    out, at = [], None
    for s in segs:
        if at is None or dist(at, s[1]) > 0.05:
            out.append('M %.3f %.3f' % s[1])
        out.append(('L %.3f %.3f' % s[2]) if s[0] == 'L' else ('C %.3f %.3f %.3f %.3f %.3f %.3f' % (s[2] + s[3] + s[4])))
        at = s[-1]
    return ' '.join(out)


def dimension_linework(paths, text, bb, reach=72):
    """CAD dimensioning drawn across a part whose print is live lettering -> the boxes of the paths to leave out of the art.
    Only when EVERY line inside the outline is explained as dimensioning: it runs in line with one that leaves the part
    (an extension line, or the dashes of a centre line) or an arrowhead touches it. One line that is not explained and
    nothing is removed, because it may be print."""
    x0, y0, x1, y1 = bb
    if not any(x0 < (t['bb'][0] + t['bb'][2]) / 2 < x1 and y0 < (t['bb'][1] + t['bb'][3]) / 2 < y1 for t in text):
        return []                                  # no lettering inside: the lines may well be the art
    inside = lambda b: b[0] > x0 + 1 and b[1] > y0 + 1 and b[2] < x1 - 1 and b[3] < y1 - 1
    near = lambda b: b[2] > x0 - reach and b[0] < x1 + reach and b[3] > y0 - reach and b[1] < y1 + reach
    within = lambda b: b[0] >= x0 - 1 and b[1] >= y0 - 1 and b[2] <= x1 + 1 and b[3] <= y1 + 1

    def on_edge(b):                                # a side of the outline itself
        upright = b[2] - b[0] < 0.5 and min(abs(b[0] - x0), abs(b[0] - x1)) < 1
        level = b[3] - b[1] < 0.5 and min(abs(b[1] - y0), abs(b[1] - y1)) < 1
        return within(b) and (upright or level)

    def axis(p):                                   # ('h', y) or ('v', x) for a straight level or upright bare line
        b = p['bb']
        if p['fill'] or not p['stroke'] or any(g[0] != 'L' for s in p['subs'] for g in s['segs']):
            return None
        return ('h', b[1]) if b[3] - b[1] < 0.3 else ('v', b[0]) if b[2] - b[0] < 0.3 else None

    def is_arrow(p):
        w, h = p['bb'][2] - p['bb'][0], p['bb'][3] - p['bb'][1]
        return bool(p['fill']) and max(w, h) <= 12 and min(w, h) <= 5 and len(p['subs']) == 1 and len(p['subs'][0]['segs']) <= 4

    close = [p for p in paths if near(p['bb']) and not on_edge(p['bb'])]
    arrows = [p for p in close if is_arrow(p)]
    touched = lambda b: any(b[0] <= a['bb'][2] + 0.4 and b[2] >= a['bb'][0] - 0.4 and b[1] <= a['bb'][3] + 0.4 and b[3] >= a['bb'][1] - 0.4 for a in arrows)
    # a dimension line is known by leaving the part, or by an arrowhead on it; its other dashes run in line with that
    seeds = [axis(p) for p in close if axis(p) and (not inside(p['bb']) or touched(p['bb']))]
    in_line = lambda k: any(k[0] == s[0] and abs(k[1] - s[1]) < 0.3 for s in seeds)
    explained = lambda p: is_arrow(p) or bool(axis(p) and (in_line(axis(p)) or touched(p['bb'])))
    held = [p for p in paths if inside(p['bb'])]
    if not held or not all(explained(p) for p in held):
        return []
    # the same lines where they reach or run out through the outline
    crossing = [p for p in close if not inside(p['bb']) and p['bb'][2] > x0 and p['bb'][0] < x1
                and p['bb'][3] > y0 and p['bb'][1] < y1 and (axis(p) or is_arrow(p) or (not p['fill'] and touched(p['bb'])))
                and not (p['bb'][0] <= x0 and p['bb'][2] >= x1) and not (p['bb'][1] <= y0 and p['bb'][3] >= y1)]
    return [p['bb'] for p in held + crossing]


def art_without_cut_lines(svg, lines, keys, box, drop=()):
    """The art inside the cut lines, with the drawing's own cut lines taken out (they go back on in the shop's colours).
    A path goes only if ALL of it runs along a cut line and it is a bare line, or is in a colour-key colour.
    `drop`: boxes of other paths to leave out (dimension_linework)."""
    iso = fa.isolate(svg, box, exact=True)
    root = ET.fromstring(iso['art_svg'].encode('utf-8'))
    cell, grid = 3.0, {}
    for l in lines:
        pts = flat(l['segs'], 40)
        for a, b in zip(pts, pts[1:]):
            n = max(1, int(dist(a, b) / 1.0))
            for k in range(n + 1):
                x, y = a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n
                grid.setdefault((int(x / cell), int(y / cell)), []).append((x, y))

    def on_a_line(p, reach):
        gx, gy = int(p[0] / cell), int(p[1] / cell)
        return any(dist(p, q) <= reach for dx in (-1, 0, 1) for dy in (-1, 0, 1) for q in grid.get((gx + dx, gy + dy), []))
    colours = [k['colour'] for k in keys if k['colour']]
    removed = 0

    def walk(parent, ctm, inh):
        nonlocal removed
        for el in list(parent):
            tag = el.tag.split('}')[-1]
            if tag in ('defs', 'clipPath', 'mask', 'symbol', 'metadata', 'pattern'):
                continue
            m = fa._compose(ctm, fa._matrix(el.get('transform')))
            st = {k: el.get(k, inh.get(k)) for k in ('fill', 'stroke')}
            if tag == 'g':
                walk(el, m, st); continue
            if tag != 'path':
                continue
            if drop:
                own = subpaths(el.get('d'), m)
                here = bbox([q for s in own for q in flat(s['segs'])]) if own else None
                if here and any(max(abs(a - b) for a, b in zip(here, d)) < 0.2 for d in drop):
                    parent.remove(el); removed += 1
                    continue
            stroke, fill = rgb(st['stroke']), (None if st['fill'] == 'none' else rgb(st['fill']))
            bare = bool(stroke) and st['fill'] == 'none'
            keyed = any(c and max(abs(x - y) for x, y in zip(c, k)) <= 18 for c in (stroke, fill) for k in colours)
            if not (keyed or (bare and not colours)):
                continue
            subs = subpaths(el.get('d'), m)
            if subs and all(on_a_line(q, 2.5 if fill else 1.2) for s in subs for q in flat(s['segs'])):
                parent.remove(el); removed += 1
    walk(root, (1, 0, 0, 1, 0, 0), {})

    # shapes that actually show something (a "use" of an empty glyph, such as a space, shows nothing)
    inked = {g.get('id') for g in root.iter() if g.get('id') and any((c.get('d') or '').strip() or c.tag.split('}')[-1] == 'image' for c in g.iter())}

    def drawn(el):
        tag = el.tag.split('}')[-1]
        if tag in ('defs', 'clipPath', 'mask', 'symbol'):
            return 0
        if tag == 'use':
            return int((el.get('{%s}href' % fa.XLNS) or el.get('href') or '').lstrip('#') in inked)
        return (1 if tag in ('path', 'image') else 0) + sum(drawn(c) for c in el)
    return ET.tostring(root, encoding='unicode'), iso['art_bbox'], removed, drawn(root)


def moved(lines, k, dx, dy):
    """The same lines, scaled by k and shifted (to lay a die view's outline over the graphic view)."""
    f = lambda p: (p[0] * k + dx, p[1] * k + dy)
    out = []
    for l in lines:
        segs = [(g[0],) + tuple(f(p) for p in g[1:]) for g in l['segs']]
        out.append({**l, 'segs': segs, 'bb': bbox(flat(segs))})
    return out


def picture_boxes(svg):
    """Where placed pictures show on the page, trimmed to their visible ink."""
    root = ET.fromstring(svg.encode('utf-8'))
    fa.trim_pictures(root)
    sizes = {i.get('id'): (float(i.get('width', 0)), float(i.get('height', 0))) for i in root.iter('{%s}image' % fa.SVGNS) if i.get('id')}
    out = []

    def walk(parent, ctm):
        for el in parent:
            tag = el.tag.split('}')[-1]
            if tag in ('defs', 'clipPath', 'mask', 'symbol', 'metadata', 'pattern'):
                continue
            m = fa._compose(ctm, fa._matrix(el.get('transform')))
            x, y = float(el.get('x', 0) or 0), float(el.get('y', 0) or 0)
            wh = None
            if tag == 'use':
                wh = sizes.get((el.get('{%s}href' % fa.XLNS) or el.get('href') or '').lstrip('#'))
            elif tag == 'image':
                wh = (float(el.get('width', 0)), float(el.get('height', 0)))
            if wh:
                bb = fa._bbox([(x, y), (x + wh[0], y), (x, y + wh[1]), (x + wh[0], y + wh[1])], m)
                if bb and min(bb[2] - bb[0], bb[3] - bb[1]) > 12:
                    out.append(bb)
            walk(el, m)
    walk(root, (1, 0, 0, 1, 0, 0))
    return sorted(out, key=lambda b: -(b[2] - b[0]) * (b[3] - b[1]))


def art_for_lines(pdf, page, svg, lines, keys, size, drop=()):
    """-> (lines, art svg, art box, paths removed, note). Normally the art is what lies inside the cut lines. A drawing with a
    separate die view (outline and dimensions) and graphic view has nothing inside the outline: the art then comes from the
    graphic view and the cut lines are moved onto it."""
    bb = bbox([pt for l in lines for pt in (l['bb'][:2], l['bb'][2:])])
    grown = lambda b: (b[0] - 1.5, b[1] - 1.5, b[2] + 1.5, b[3] + 1.5)
    art, art_bb, removed, count = art_without_cut_lines(svg, lines, keys, grown(bb), drop)
    if drop and art_bb:                       # the box was measured with the dimension lines still in: keep it to the part
        g = grown(bb)
        art_bb = (max(art_bb[0], g[0]), max(art_bb[1], g[1]), min(art_bb[2], g[2]), min(art_bb[3], g[3]))
    pictured = any(bb[0] - 2 <= (b[0] + b[2]) / 2 <= bb[2] + 2 and bb[1] - 2 <= (b[1] + b[3]) / 2 <= bb[3] + 2
                   and (b[2] - b[0]) * (b[3] - b[1]) >= 0.2 * (bb[2] - bb[0]) * (bb[3] - bb[1]) for b in picture_boxes(svg))
    if keys or (art_bb and (pictured or count > len(lines) + 2)):
        return lines, art, art_bb, removed, ''
    from PIL import Image
    with tempfile.TemporaryDirectory() as td:
        base = os.path.join(td, 'p')
        fa.sh('pdftoppm', '-png', '-r', str(fa.DPI), '-f', str(page), '-l', str(page), '-singlefile', pdf, base)
        img = Image.open(base + '.png').convert('RGB')
    px = fa.page_size_pt(pdf, page)[0] / img.size[0]
    best, cands = fa.choose(img, size)[:2]
    w, h = bb[2] - bb[0], bb[3] - bb[1]
    for o in picture_boxes(svg) + [[v * px for v in c['box']] for c in ([best] if best else []) + cands]:
        ow, oh = o[2] - o[0], o[3] - o[1]
        apart = o[2] <= bb[0] or o[0] >= bb[2] or o[3] <= bb[1] or o[1] >= bb[3]
        if not apart or abs((ow / oh) / (w / h) - 1) > 0.06:
            continue
        k = ow / w if abs(ow / w - 1) > 0.06 else 1.0            # the same scale unless the views clearly differ
        over = moved(lines, k, (o[0] + o[2]) / 2 - k * (bb[0] + bb[2]) / 2, (o[1] + o[3]) / 2 - k * (bb[1] + bb[3]) / 2)
        nb = bbox([pt for l in over for pt in (l['bb'][:2], l['bb'][2:])])
        art, art_bb, removed, count = art_without_cut_lines(svg, over, keys, grown(nb))
        if art_bb and count:
            for l in over:
                if 'scale' in l:
                    l['scale'] = round(l['scale'] * k, 5)
            return over, art, art_bb, removed, 'the art comes from the drawing\'s other view with the die outline laid over it, check that it sits right'
    return lines, None, None, 0, 'no artwork inside the outline, and no second view that matches it'


SCORE_COLOUR = '#f7941d'


def score_segments(lines):
    """The score line: upright, a third of the part's width in from its left side, from edge to edge of the die outline and
    broken where it crosses a cut-out -> [(x, y0, y1), ...] in the lines' own coordinates."""
    loops = [flat(l['segs'], 40) for l in lines if l['closed']]
    if not loops:
        return []
    outer = max(loops, key=area)
    holes = [flat(l['segs'], 40) for l in lines if l['closed'] and l['kind'] == 'cutout']
    bb = bbox(outer)
    x = bb[0] + (bb[2] - bb[0]) / 3
    ys = []
    for loop in [outer] + holes:
        for a, b in zip(loop, loop[1:] + loop[:1]):
            if (a[0] <= x) != (b[0] <= x):
                ys.append(a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]))
    ys.sort()
    return [(x, y0, y1) for y0, y1 in zip(ys[0::2], ys[1::2]) if y1 - y0 > 0.5]


def process(pdf, outdir, page, size=None, routing='', want_art=False, art_image='', score=False):
    name = os.path.splitext(os.path.basename(pdf))[0]
    from PIL import Image, ImageDraw
    with tempfile.TemporaryDirectory() as td:
        svgp = os.path.join(td, 'p.svg')
        fa.sh('pdftocairo', '-svg', '-f', str(page), '-l', str(page), pdf, svgp)
        svg = open(svgp, encoding='utf-8').read()
        base = os.path.join(td, 'p')
        fa.sh('pdftoppm', '-png', '-r', '150', '-f', str(page), '-l', str(page), '-singlefile', pdf, base)
        img = Image.open(base + '.png').convert('RGB')
    pw, ph = fa.page_size_pt(pdf, page)
    paths, text = drawn_paths(svg), phrases(pdf, page)
    lines, keys = from_legend(paths, text)
    method, why = 'legend', ''
    if not lines:
        method = 'outline'
        lines, why = from_outline(paths, text, size, (pw, ph))
        if not lines:
            method = 'none'
    windows = []
    if method == 'outline':
        lines, windows = clear_windows(lines, text)
    colour_lines(lines, routing)
    notes = drawing_notes(text, '<image ' in svg)
    if windows:
        notes.append('%d window%s left uncut and unprinted, the drawing says keep clear' % (len(windows), '' if len(windows) == 1 else 's'))
    art = art_bb = pic = None
    if lines and art_image:                        # a picture file supplied as the art: lay it onto the cut lines
        img_in = Image.open(art_image)
        white = Image.new('RGBA', img_in.size, 'white')
        loops = [flat(l['segs'], 40) for l in lines + windows]
        pic = picture_art.best_view([(Image.alpha_composite(white, img_in.convert('RGBA')).convert('RGB'), 'file')], loops,
                                    1 / lines[0].get('scale', 1))
        if pic:
            notes.append('the supplied picture was laid onto the cut lines, at about %d to %d pixels per inch: trace it, then check edges, small details and colours'
                         % (pic['source_ppi'][1], pic['source_ppi'][0]))
        else:
            notes.append('the supplied picture\'s outline does not match the die, so it is not lined up')
    elif lines and want_art:
        used = keys if method == 'legend' else []
        if method == 'outline':
            pic = art_from_picture(pdf, page, svg, text, lines, windows, (pw, ph))
        if pic:
            notes.append('the art is the drawing\'s %s, at about %d to %d pixels per inch: trace it, then check edges, small details and colours'
                         % ('tilted 3D view laid flat' if pic['tilted'] else 'picture of the part', pic['source_ppi'][1], pic['source_ppi'][0]))
            if pic['squeeze']:
                notes.append('the picture is not quite the die\'s shape (%d%%): the art keeps its own proportions and its background is carried out to the cut line' % round(100 * pic['stretch']))
            elif not pic['tilted'] and pic['stretch'] > 0.02:
                notes.append('the picture is not quite the die\'s shape, it was stretched %d%% to fit' % round(100 * pic['stretch']))
        else:
            drop = dimension_linework(paths, text, bbox([pt for l in lines for pt in (l['bb'][:2], l['bb'][2:])])) if method == 'outline' else []
            lines, art, art_bb, taken, note = art_for_lines(pdf, page, svg, lines, used, size, drop)
            if note:
                notes.append(note)
            if drop and art:
                notes.append('dimension and centre lines drawn across the part were left out of the art, check nothing printed is missing')
    if method == 'outline' and lines[0].get('odd_scale'):
        notes.append('the drawing\'s dimensions cannot be read and it is plotted at %.3f times true size, so the size given was used: check it' % lines[0]['scale'])
    if method == 'outline' and lines[0]['matched'] != 'quote size':
        notes.append('outline matched the %s, not the quote size' % lines[0]['matched'])
    kinds = sorted({l['cut'] for l in lines})
    wanted = {'kiss': {'kiss'}, 'through': {'through'}, 'both': {'kiss', 'through'}}.get(routing)
    shown = set(kinds) & {'kiss', 'through'}
    if method == 'legend' and wanted and shown != wanted:
        notes.append('the routing says %s cut, the drawing key shows %s' % (' and '.join(sorted(wanted)), ' and '.join(sorted(shown)) or 'neither'))
    if method == 'outline' and routing not in ('kiss', 'through'):
        notes.append('routing does not give one cut type, so the line is grey')
    if method == 'outline' and lines[0].get('short'):
        notes.append(lines[0]['short'])
    if method == 'none':
        notes.append(why + ('; the drawing holds placed pictures, so the outline may not be vectors' if '<image ' in svg else ''))
    rec = {'name': name, 'method': method, 'routing': routing, 'kinds': kinds, 'notes': notes,
           'keys': [{'kind': k['kind'], 'label': k['label']} for k in keys],
           'lines': [{'cut': l['cut'], 'from': l['from'], 'closed': l['closed'], 'bbox': [round(v, 2) for v in l['bb']], 'd': path_d(l['segs'])} for l in lines]}
    if lines:
        bb = bbox([pt for l in lines for pt in (l['bb'][:2], l['bb'][2:])])
        w, h = bb[2] - bb[0], bb[3] - bb[1]
        # fit: multiply page points by this for true size. A matched outline carries its own; a keyed drawing uses its title
        # block's scale, else the quote's size when the shape agrees, else it is taken as drawn 1:1.
        scale = drawing_scale(text)
        if method == 'outline':
            fit, how = 1 / lines[0]['scale'], 'matched the %s' % lines[0]['matched']
        elif scale:
            fit, how = 1 / scale, 'title block scale'
        elif size and abs((max(w, h) / max(1e-6, min(w, h))) / (max(size) / min(size)) - 1) < 0.04:
            fit, how = max(size) * 72 / max(w, h), 'fitted to the quote size'
        else:
            fit, how = 1.0, 'taken as drawn 1:1'
        true = [round(w * fit / 72, 3), round(h * fit / 72, 3)]
        rec.update(cut_bbox=[round(v, 2) for v in bb], fit=round(fit, 6), fit_from=how, size_in=true)
        if size and max(abs(a / b - 1) for a, b in zip(sorted(true), sorted(size))) > 0.03:
            notes.append('the cut lines measure %.3f x %.3f in, the quote says %g x %g' % (true[0], true[1], size[0], size[1]))
        if pic:
            pic['image'].save(os.path.join(outdir, name + '.art.png'))
            if pic['raw'] is not None:                     # the picture as it was, before marks along the edge came off
                pic['raw'].save(os.path.join(outdir, name + '.art-raw.png'))
                rec['art_raw'] = name + '.art-raw.png'
                notes.append('thin marks along the cut edge were removed before tracing (the frame round the picture); the hidden "drawing picture" layer still has them')
            if not pic['tilted']:                          # lettering is only read from a flat view
                pic['source'].convert('RGB').save(os.path.join(outdir, name + '.art-source.png'))
                rec.update(art_source=name + '.art-source.png', art_to_flat=[round(v, 8) for v in pic['to_flat']], art_size_px=list(pic['image'].size))
            rec.update(art_png=name + '.art.png', art_bbox=[round(float(v), 2) for v in pic['box']],
                       picture={k: pic[k] for k in ('tilted', 'ppi', 'overlap', 'holes_matched', 'miss_in', 'source_ppi')},
                       art_squeeze=pic['squeeze'], art_colors=[c for c, _ in pic['colors']], art_color_shares=[v for _, v in pic['colors']])
        elif art and art_bb:
            with open(os.path.join(outdir, name + '.art.svg'), 'w', encoding='utf-8') as f:
                f.write(art)
            rec.update(art_svg=name + '.art.svg', art_bbox=[round(v, 2) for v in art_bb], lines_taken_out_of_art=taken)
    # the cut lines alone, in page coordinates, one group per kind
    groups = []
    for kind, label in (('through', 'Through cut'), ('kiss', 'Kiss cut'), ('perf', 'Perforation'), ('unknown', 'Cut type not stated')):
        ds = [l for l in rec['lines'] if l['cut'] == kind]
        if ds:
            dash = ' stroke-dasharray="4 2"' if kind == 'perf' else ''
            groups.append('<g id="%s" fill="none" stroke="%s" stroke-width="0.5"%s>%s</g>' % (label, SHOP[kind], dash, ''.join('<path fill="none" stroke="%s" stroke-width="0.5"%s d="%s%s"/>' % (SHOP[kind], dash, l['d'], ' Z' if l['closed'] else '') for l in ds)))
    with open(os.path.join(outdir, name + '.cuts.svg'), 'w', encoding='utf-8') as f:
        f.write('<svg xmlns="http://www.w3.org/2000/svg" width="%spt" height="%spt" viewBox="0 0 %s %s">%s</svg>' % (pw, ph, pw, ph, ''.join(groups)))
    rec['cuts_svg'] = name + '.cuts.svg'
    if lines:                                  # sizes and positions for the proof's own dimensions layer
        dims, said = part_dimensions.measure(lines, windows, rec['fit'], drawing_scale(text), text)
        notes.extend(said)
        if dims:
            rec['dims'] = dims
    segments = score_segments(lines) if score else []
    if segments:
        marks = ''.join('<path fill="none" stroke="%s" stroke-width="0.5" d="M %.3f %.3f L %.3f %.3f"/>' % (SCORE_COLOUR, x, y0, x, y1) for x, y0, y1 in segments)
        with open(os.path.join(outdir, name + '.score.svg'), 'w', encoding='utf-8') as f:
            f.write('<svg xmlns="http://www.w3.org/2000/svg" width="%spt" height="%spt" viewBox="0 0 %s %s"><g id="Score line">%s</g></svg>' % (pw, ph, pw, ph, marks))
        rec['score_svg'] = name + '.score.svg'
    # preview: the faded drawing with the lines on top
    s = img.size[0] / pw
    shot = Image.blend(img, Image.new('RGB', img.size, 'white'), 0.45)
    d = ImageDraw.Draw(shot)
    for l in lines:
        d.line([(x * s, y * s) for x, y in flat(l['segs'])], fill=SHOP[l['cut']], width=4, joint='curve')
    if lines:
        bb = bbox([p for l in lines for p in (l['bb'][:2], l['bb'][2:])])
        shot = shot.crop((max(0, int(bb[0] * s) - 30), max(0, int(bb[1] * s) - 30), min(img.size[0], int(bb[2] * s) + 30), min(img.size[1], int(bb[3] * s) + 30)))
    shot.save(os.path.join(outdir, name + '.cuts.png'))
    return rec


def main():
    ap = argparse.ArgumentParser(description='Read cut lines from engineering drawing PDFs (rules, no AI model).')
    ap.add_argument('src', help='a PDF or a folder of PDFs')
    ap.add_argument('--out', default='find-cuts-out')
    ap.add_argument('--page', type=int, default=1)
    ap.add_argument('--size', help='decal size in inches, e.g. 0.8x1.4 (one PDF)')
    ap.add_argument('--sizes', help='JSON {"100-0001": [0.8, 1.4], ...}: decal size per drawing (from the quote)')
    ap.add_argument('--cut', default='', choices=['', 'kiss', 'through', 'both'], help='what the routing says (one PDF)')
    ap.add_argument('--routing', help='JSON {"100-0001": "through", ...}: what each routing says')
    ap.add_argument('--art', action='store_true', help='also write <name>.art.svg: the art inside the cut lines, without them')
    ap.add_argument('--score', action='store_true', help='the routing scores: also write <name>.score.svg, a line a third in from the left')
    ap.add_argument('--art-image', default='', help='a picture file to use as the art instead (one PDF): written laid onto the cut lines')
    a = ap.parse_args()
    pdfs = [a.src] if os.path.isfile(a.src) else sorted(os.path.join(a.src, f) for f in os.listdir(a.src) if f.lower().endswith('.pdf'))
    os.makedirs(a.out, exist_ok=True)
    sizes = json.load(open(a.sizes)) if a.sizes else {}
    routing = json.load(open(a.routing)) if a.routing else {}
    recs = []
    for p in pdfs:
        nm = os.path.splitext(os.path.basename(p))[0]
        try:
            sz = [float(v) for v in a.size.lower().split('x')] if a.size else sizes.get(nm)
            r = process(p, a.out, a.page, sz, a.cut or routing.get(nm, ''), a.art, a.art_image, a.score)
        except Exception as e:  # keep going and report it
            r = {'name': nm, 'method': 'error', 'notes': [str(e)], 'kinds': [], 'lines': []}
        recs.append(r)
        print('%-12s %-8s %-24s %s' % (r['name'], r['method'], '+'.join(r['kinds']), '; '.join(r['notes'])))
    with open(os.path.join(a.out, 'cuts.json'), 'w') as f:
        json.dump(recs, f, indent=1)


if __name__ == '__main__':
    sys.exit(main())
