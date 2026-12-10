#!/usr/bin/env python3
"""
tidy_clips: takes the clipping masks out of an art SVG that cut nothing, so the editor does not bring them in as masks.

  python3 tidy_clips.py in.svg out.svg      -> prints how many groups and clips went

Two plain rules:
  1. a group with nothing left in it (what a removed shape leaves behind) is deleted;
  2. a clip that is an upright rectangle, with everything under it lying inside that rectangle, is dropped (it clips nothing).
A clip that does cut something, or that holds anything whose extent is not known (a picture, type), is left alone.
"""
import importlib.util, os, re, sys
import xml.etree.ElementTree as ET

SVGNS, XLNS = 'http://www.w3.org/2000/svg', 'http://www.w3.org/1999/xlink'
ET.register_namespace('', SVGNS)
ET.register_namespace('xlink', XLNS)
_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location('find_art', os.path.join(_here, 'find-art.py'))
fa = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(fa)
URL = re.compile(r'url\(\s*#([^)\s]+)\s*\)')
SLACK = 0.5      # points: the smallest printable unit; a clip that trims less than this from the art is not worth a mask
DEFS = ('defs', 'clipPath', 'mask', 'symbol', 'pattern')


def tag(el):
    return el.tag.split('}')[-1]


def points(d):
    n = [float(x) for x in re.findall(r'[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?', d or '')]
    return list(zip(n[0::2], n[1::2]))


def upright_rect(d):
    if re.search(r'[AaQqSsTt]', d or '') or 'C' in (d or ''):
        return None
    p = points(d)
    if len(p) < 4 or len(set(p)) != 4:
        return None
    xs, ys = sorted({x for x, _ in p}), sorted({y for _, y in p})
    return (xs[0], ys[0], xs[-1], ys[-1]) if len(xs) == 2 and len(ys) == 2 else None


def extent(el, m):
    """bounding box of everything under el in el's parent's space, or None when something has no known extent"""
    t = tag(el)
    if t in DEFS or t in ('title', 'desc', 'metadata'):
        return []
    m = fa._compose(m, fa._matrix(el.get('transform')))
    if t == 'path':
        pts = points(el.get('d'))
        return [(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]) for x, y in pts]
    if t == 'g':
        out = []
        for c in el:
            e = extent(c, m)
            if e is None:
                return None
            out += e
        return out
    return None


def tidy(svg):
    root = ET.fromstring(svg.encode('utf-8'))
    removed = {'groups': 0, 'clips': 0}
    # 1. groups with nothing in them
    while True:
        parent = {c: p for p in root.iter() for c in p}
        empty = []
        for el in root.iter():
            if tag(el) != 'g' or el not in parent:
                continue
            up, inside = el, False
            while up in parent:
                up = parent[up]
                if tag(up) in DEFS:
                    inside = True
                    break
            if not inside and not [c for c in el if tag(c) not in ('title', 'desc')]:
                empty.append(el)
        if not empty:
            break
        for el in empty:
            parent[el].remove(el)
            removed['groups'] += 1
    # 2. upright rectangular clips that clip nothing
    clips = {e.get('id'): e for e in root.iter() if tag(e) == 'clipPath' and e.get('id')}
    for el in root.iter():
        m = URL.search(el.get('clip-path') or '')
        if not m or tag(el) != 'g' or m.group(1) not in clips:
            continue
        paths = [q for q in clips[m.group(1)].iter() if tag(q) != 'clipPath']
        if len(paths) != 1 or tag(paths[0]) != 'path' or paths[0].get('transform') or clips[m.group(1)].get('transform'):
            continue
        box = upright_rect(paths[0].get('d'))
        if not box:
            continue
        pts = []
        for c in el:
            e = extent(c, (1, 0, 0, 1, 0, 0))
            if e is None:
                pts = None
                break
            pts += e
        if not pts:
            continue
        inside = all(box[0] - SLACK <= x <= box[2] + SLACK and box[1] - SLACK <= y <= box[3] + SLACK for x, y in pts)
        if inside:
            del el.attrib['clip-path']
            removed['clips'] += 1
    return ET.tostring(root, encoding='unicode'), removed


if __name__ == '__main__':
    out, info = tidy(open(sys.argv[1], encoding='utf-8').read())
    open(sys.argv[2], 'w', encoding='utf-8').write(out)
    print(info)
