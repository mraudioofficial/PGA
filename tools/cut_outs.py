#!/usr/bin/env python3
"""
cut_outs: finds the areas an engineering drawing marks as die-cut windows by a fill pattern, takes them out of the art, and
writes their outlines as through-cut lines.

  python3 cut_outs.py <art.svg> <drawing-text.txt> <art-out.svg> <cuts-out.svg>   -> prints one line of JSON

The rule is the drawing's own legend: a note such as "DOT PATTERN INDICATES DIE-CUT" (also "HATCH PATTERN INDICATES THROUGH
CUT"). When the note is there, every shape filled with a pattern is a cut-out: the dots (and any lines through them) are not
ink, and nothing under them is printed. They come out of the art, and each outline goes to <cuts-out.svg> in the same
coordinates, in the through-cut colour, for the die-cut layer. With no such note nothing is touched.
Plain rules, no model.
"""
import copy, json, re, sys
import xml.etree.ElementTree as ET

SVGNS, XLNS = 'http://www.w3.org/2000/svg', 'http://www.w3.org/1999/xlink'
ET.register_namespace('', SVGNS)
ET.register_namespace('xlink', XLNS)
LEGEND = re.compile(r'(?:DOT|HATCH|HATCHED|DOTTED|CROSS[- ]?HATCH|LINE)?\s*PATTERN\s+INDICATES?\s+(?:A\s+)?(?:DIE|THROUGH|THRU)[- ]?CUT', re.I)
THROUGH = '#00aeef'
URL = re.compile(r'url\(\s*#([^)\s]+)\s*\)')


def tag(el):
    return el.tag.split('}')[-1]


def _rgb(v):
    m = re.match(r'rgb\(([\d.]+)%,\s*([\d.]+)%,\s*([\d.]+)%\)', v or '')
    return tuple(float(x) * 2.55 for x in m.groups()) if m else None


def _numbers(d):
    return [float(x) for x in re.findall(r'[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?', d or '')]


def marking_colour(root, windows):
    """The colour of the drawing's own marking: the thin line that leads from the note to a cut-out ends on the window's
    edge, and what it is drawn in is the colour of the dimensions and notes too. -> (r, g, b) or None"""
    import importlib.util, os
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location('find_art', os.path.join(here, 'find-art.py'))
    fa = importlib.util.module_from_spec(spec); spec.loader.exec_module(fa)
    boxes = []
    for d in windows:
        n = _numbers(d)
        xs, ys = n[0::2], n[1::2]
        if xs and ys:
            boxes.append((min(xs) - 4, min(ys) - 4, max(xs) + 4, max(ys) + 4))
    found = []

    def walk(parent, ctm):
        for el in parent:
            t = tag(el)
            if t in ('defs', 'clipPath', 'mask', 'symbol', 'pattern'):
                continue
            m = fa._compose(ctm, fa._matrix(el.get('transform')))
            if t == 'g':
                walk(el, m)
            elif t == 'path' and (el.get('fill') in (None, 'none')) and _rgb(el.get('stroke')) and float(el.get('stroke-width') or 1) <= 1:
                n = _numbers(el.get('d'))
                pts = [(n[i], n[i + 1]) for i in range(0, len(n) - 1, 2)]
                if len(pts) < 2:
                    continue
                ends = [pts[0], pts[-1]]
                for x, y in ends:
                    X, Y = m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]
                    if any(b[0] <= X <= b[2] and b[1] <= Y <= b[3] for b in boxes):
                        found.append(_rgb(el.get('stroke')))
                        break
    walk(root, (1, 0, 0, 1, 0, 0))
    return found[0] if found else None


def drop_marking_colour(root, windows):
    """Everything else drawn in that colour (the dimensions, the leader line and the note) is marking on the drawing, not
    art: taken out. -> how many things went"""
    col = marking_colour(root, windows)
    if not col:
        return 0
    near = lambda c: bool(c) and max(abs(x - y) for x, y in zip(c, col)) <= 12
    parent = {c: p for p in root.iter() for c in p}
    gone = 0
    for el in list(root.iter()):
        if el not in parent or tag(el) in ('defs', 'pattern', 'clipPath', 'mask', 'symbol'):
            continue
        up, inside = el, False
        while up in parent:
            up = parent[up]
            if tag(up) in ('defs', 'pattern', 'clipPath', 'mask', 'symbol'):
                inside = True
                break
        if inside or not (near(_rgb(el.get('fill'))) or near(_rgb(el.get('stroke')))):
            continue
        if tag(el) in ('path', 'g', 'use'):
            parent[el].remove(el)
            gone += 1
    return gone


def part_bounds(root, expected_in):
    """The art's true box. After the marking is out, one filled shape of the decal's size (the black body of a decal) with all the
    rest of the art inside it is the part: its box. -> [x0, y0, x1, y1] in points, or None"""
    if not expected_in:
        return None
    import importlib.util, os
    spec = importlib.util.spec_from_file_location('find_art', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'find-art.py'))
    fa = importlib.util.module_from_spec(spec); spec.loader.exec_module(fa)
    boxes = []

    def walk(parent, ctm):
        for el in parent:
            t = tag(el)
            if t in ('defs', 'clipPath', 'mask', 'symbol', 'pattern'):
                continue
            m = fa._compose(ctm, fa._matrix(el.get('transform')))
            if t == 'g':
                walk(el, m)
            elif t == 'path':
                pts = [(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]) for x, y in fa._path_points(el.get('d'))]
                if pts:
                    boxes.append((min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts), el.get('fill') not in (None, 'none'), el, parent))
            elif t == 'use':
                x, y = float(el.get('x', 0) or 0), float(el.get('y', 0) or 0)
                X, Y = m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]
                boxes.append((X, Y, X, Y, False, el, parent))
    walk(root, (1, 0, 0, 1, 0, 0))
    want = sorted(float(v) * 72 for v in expected_in)
    body = None
    for b in boxes:
        if not b[4]:
            continue
        dims = sorted((b[2] - b[0], b[3] - b[1]))
        if abs(dims[0] - want[0]) <= 0.02 * want[0] and abs(dims[1] - want[1]) <= 0.02 * want[1]:
            body = b
            break
    if not body:
        return None
    slack = 3.0
    # a mark lying wholly outside the decal's body (a sheet marker, a stray label) is not on the part: out of the art
    for b in boxes:
        if b[2] < body[0] - slack or b[0] > body[2] + slack or b[3] < body[1] - slack or b[1] > body[3] + slack:
            try:
                b[6].remove(b[5])
            except ValueError:
                pass
    return [round(v, 2) for v in body[:4]]


def convert(svg, text, expected_in=None):
    out = {'legend': False, 'count': 0}
    if not LEGEND.search(re.sub(r'\s+', ' ', text or '')):
        return svg, None, out
    out['legend'] = True
    root = ET.fromstring(svg.encode('utf-8'))
    patterns = {e.get('id') for e in root.iter() if tag(e) == 'pattern' and e.get('id')}
    parent = {c: p for p in root.iter() for c in p}
    hits = []
    for el in root.iter():
        if tag(el) != 'path':
            continue
        # not inside a definition (a clip, a pattern, a mask)
        up, ok = el, True
        while up in parent:
            up = parent[up]
            if tag(up) in ('defs', 'clipPath', 'pattern', 'mask', 'symbol'):
                ok = False
                break
        m = URL.search(el.get('fill') or '')
        if ok and m and m.group(1) in patterns:
            hits.append(el)
    if not hits:
        return svg, None, out
    cuts = copy.deepcopy(root)
    cparent = {c: p for p in cuts.iter() for c in p}
    keep_ids = set()
    chain = []
    # the same elements in the copy: walk both trees in step
    for a, b in zip(root.iter(), cuts.iter()):
        if a in hits:
            chain.append(b)
    for b in chain:
        n = b
        while n is not None:
            keep_ids.add(id(n))
            n = cparent.get(n)
    for p in list(cuts.iter()):
        for c in list(p):
            if id(c) in keep_ids or tag(c) in ('title', 'desc', 'metadata'):
                continue
            p.remove(c)
    clips = {e.get('id'): e for e in root.iter() if tag(e) == 'clipPath' and e.get('id')}
    for b in chain:
        # the pattern paints a plain box; the window's real outline is the clip it sits in (the most detailed one of a nest)
        best, n = '', b
        while n is not None:
            m = URL.search(n.get('clip-path') or '')
            if m and m.group(1) in clips:
                d = ' '.join(q.get('d') or '' for q in clips[m.group(1)].iter() if tag(q) == 'path')
                if len(d) > len(best):
                    best = d
            n = cparent.get(n)
        if best:
            b.set('d', best)
        b.set('fill', 'none')
        b.set('stroke', THROUGH)
        b.set('stroke-width', '0.5')
        for k in ('clip-path', 'mask', 'fill-rule', 'fill-opacity'):
            b.attrib.pop(k, None)
        n = cparent.get(b)
        while n is not None:
            for k in ('clip-path', 'mask'):
                n.attrib.pop(k, None)
            n = cparent.get(n)
    for el in hits:
        parent[el].remove(el)
    out['count'] = len(hits)
    out['marking'] = drop_marking_colour(root, [c.get('d') for c in chain])
    out['bounds'] = part_bounds(root, expected_in)       # may take stray marks outside the body out of the art too
    return ET.tostring(root, encoding='unicode'), ET.tostring(cuts, encoding='unicode'), out


if __name__ == '__main__':
    art, txt, art_out, cuts_out = sys.argv[1:5]
    size = [float(v) for v in sys.argv[5].lower().split('x')] if len(sys.argv) > 5 and sys.argv[5] else None
    svg = open(art, encoding='utf-8').read()
    text = open(txt, encoding='utf-8', errors='replace').read()
    a, c, info = convert(svg, text, size)
    open(art_out, 'w', encoding='utf-8').write(a)
    if c:
        open(cuts_out, 'w', encoding='utf-8').write(c)
    print(json.dumps(info))
