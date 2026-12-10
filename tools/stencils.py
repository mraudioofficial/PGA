"""
stencils: take the 1-bit images a drawing shows through masks (one flat ink each) OUT of the art as they are, for the editor to
place as pictures. A finished production file keeps such bitmaps untouched: nothing is traced or redrawn.

  python3 stencils.py <art.svg> <art-out.svg> <stencils.json>      -> prints how many

Each entry: { color: "#rrggbb", bounds: [x0, y0, x1, y1] in the art's own coordinates, png: base64 }, the picture already
turned the way it is shown, transparent where the mask shows nothing. Plain rules, no model.
"""
import base64, importlib.util, io, json, os, re, sys
import xml.etree.ElementTree as ET
from PIL import Image, ImageChops

spec = importlib.util.spec_from_file_location('find_art', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'find-art.py'))
fa = importlib.util.module_from_spec(spec); spec.loader.exec_module(fa)
XL = '{http://www.w3.org/1999/xlink}href'


def tag(el):
    return el.tag.split('}')[-1]


def rgb_hex(v):
    m = re.match(r'rgb\(([\d.]+)%,\s*([\d.]+)%,\s*([\d.]+)%\)', v or '')
    return '#%02x%02x%02x' % tuple(round(float(x) * 2.55) for x in m.groups()) if m else None


def turned(im, m):
    """The picture as the matrix shows it (right angles only) and its box. -> (image, [x0,y0,x1,y1]) or None"""
    a, b, c, d, e, f = m
    w, h = im.size
    eps = 1e-6 * max(abs(a), abs(b), abs(c), abs(d))
    if abs(b) <= eps and abs(c) <= eps:
        if a < 0:
            im = im.transpose(Image.FLIP_LEFT_RIGHT)
        if d < 0:
            im = im.transpose(Image.FLIP_TOP_BOTTOM)
    elif abs(a) <= eps and abs(d) <= eps:
        im = im.transpose(Image.TRANSPOSE)           # u runs down, v runs across
        if c < 0:
            im = im.transpose(Image.FLIP_LEFT_RIGHT)
        if b < 0:
            im = im.transpose(Image.FLIP_TOP_BOTTOM)
    else:
        return None
    xs = [a * u + c * v + e for u in (0, w) for v in (0, h)]
    ys = [b * u + d * v + f for u in (0, w) for v in (0, h)]
    return im, [min(xs), min(ys), max(xs), max(ys)]


def convert(svg):
    root = ET.fromstring(svg.encode('utf-8'))
    ids = {e.get('id'): e for e in root.iter() if e.get('id')}
    found, drop = [], []

    def walk(parent, ctm):
        for el in list(parent):
            if tag(el) in ('defs', 'clipPath', 'mask', 'symbol', 'pattern'):
                continue
            here = fa._compose(ctm, fa._matrix(el.get('transform')))
            ref = re.match(r'url\(#([^)]+)\)', el.get('mask') or '')
            if ref and ref.group(1) in ids:
                use = next((u for u in ids[ref.group(1)].iter() if tag(u) == 'use'), None)
                rect = next((r for r in el.iter() if tag(r) == 'rect'), None)
                src = use is not None and ids.get((use.get(XL) or use.get('href') or '#')[1:])
                color = rect is not None and rgb_hex(rect.get('fill'))
                data = src is not None and src is not False and (src.get(XL) or src.get('href') or '')
                if color and data and data.startswith('data:image'):
                    stored = Image.open(io.BytesIO(base64.b64decode(data.split(',', 1)[1]))).convert('L')
                    out = turned(stored, fa._compose(here, fa._matrix(use.get('transform'))))
                    if out:
                        ink, box = out
                        solid = ink.point(lambda p: 255 if p >= 128 else 0)      # white pixels of the stored image are ink
                        found.append({'color': color, 'bounds': [round(v, 3) for v in box], 'ink': solid})
                        drop.append((parent, el))
                        continue
            walk(el, here)

    walk(root, (1, 0, 0, 1, 0, 0))
    # each picture loses what the pictures above it cover (the ones on the same box and grid): plates output by colour must not
    # carry an ink under another, whatever order the inks are stacked in
    above = {}
    for s in reversed(found):
        key = (tuple(s['bounds']), s['ink'].size)
        ink, cover = s.pop('ink'), above.get(key)
        above[key] = ink if cover is None else ImageChops.lighter(cover, ink)
        if cover is not None:
            ink = ImageChops.subtract(ink, cover)
        pic = Image.new('RGBA', ink.size, tuple(int(s['color'][i:i + 2], 16) for i in (1, 3, 5)) + (0,))
        pic.putalpha(ink)
        buf = io.BytesIO(); pic.save(buf, 'PNG', optimize=True)
        s['png'] = base64.b64encode(buf.getvalue()).decode()
    for parent, el in drop:
        parent.remove(el)
    if drop:                                         # the images and masks nothing shows any more
        for defs in [e for e in root.iter() if tag(e) == 'defs']:
            for child in list(defs):
                if tag(child) in ('mask', 'image'):
                    defs.remove(child)
    return (ET.tostring(root, encoding='unicode') if drop else svg), found


if __name__ == '__main__':
    ET.register_namespace('', 'http://www.w3.org/2000/svg')
    ET.register_namespace('xlink', 'http://www.w3.org/1999/xlink')
    out, found = convert(open(sys.argv[1], encoding='utf8').read())
    open(sys.argv[2], 'w', encoding='utf8').write(out)
    json.dump(found, open(sys.argv[3], 'w'))
    print(len(found))
