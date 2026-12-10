#!/usr/bin/env python3
"""
read-lettering: read the lettering in a picture of a part and say which font it is, with plain rules (no AI model).

  python3 tools/read-lettering.py read <picture.png> --out lettering.json --cache DIR [--fonts DIR ...]
  python3 tools/read-lettering.py erase <picture.png> --boxes boxes.json --out erased.png

How it reads: every font's letters are laid over every shape in the picture and the overlap is scored. Lines of one size
and colour share one font. Nothing is guessed quietly: a line is "sure" only when every letter has one clear answer;
otherwise it is "ask" (the artist must settle it) or "unread" (left as outlines unless the artist types it).
The same picture and the same font folder give the same answer on every computer.
Needs: python3 with numpy and pillow.
"""
import argparse, glob, hashlib, json, os, pickle, subprocess, sys
import numpy as np
from multiprocessing import Pool
from PIL import Image, ImageDraw, ImageFont

CAP, UP, DOWN, BIG = 40, 14, 16, 5
H = UP + CAP + DOWN
CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,:;()[]-'\"’/&%+#!?=<>*"
# used only when no font folder is given: different computers hold different fonts, so a shop folder is better
SYSTEM_FONTS = ['/System/Library/Fonts', '/System/Library/Fonts/Supplemental', '/Library/Fonts', os.path.expanduser('~/Library/Fonts'),
                '/usr/share/fonts', os.path.expanduser('~/.local/share/fonts'), os.path.expanduser('~/.fonts'), 'C:/Windows/Fonts']
ACCEPT_FIT, ACCEPT_WEAK, MIN_CAP = 0.76, 0.2, 15      # under 15 px, errors have slipped through unmarked in testing
SAME_SHAPE = 0.95                                     # two characters this alike print the same: not a doubt
# A mark this thin scores low for being a pixel out. With no other character close and the rest of its line fitting well,
# that is not a doubt.
THIN, THIN_FIT, LINE_FIT = ".,:;'’-Il", 0.60, 0.80
VERSION = 1
# Second pass: a mark may lean differently from its line (an upright "=" in italic lettering). It is set the other way
# only when that way fits the picture clearly better; a close call is shown to the artist.
LEAN_WIN, LEAN_DOUBT = 0.03, 0.015

# ---- fonts ------------------------------------------------------------------------------------------------------------
def font_files(dirs):
    out = []
    for d in dirs:
        if os.path.isfile(d): out.append(d)
        for root, subdirs, names in os.walk(d):
            subdirs.sort()
            out += [os.path.join(root, n) for n in sorted(names) if n.lower().rsplit('.', 1)[-1] in ('ttf', 'otf', 'ttc')]
    return list(dict.fromkeys(out))

def listed_fonts():
    """The files macOS itself lists as installed. Fonts added by a font manager or Adobe's Creative Cloud live outside the
    font folders, so only this finds them."""
    if sys.platform != 'darwin': return []
    try:
        got = subprocess.run(['system_profiler', 'SPFontsDataType', '-json'], capture_output=True, timeout=90, check=True)
        return sorted(f['path'] for f in json.loads(got.stdout)['SPFontsDataType']
                      if f.get('enabled') != 'no' and f.get('path', '').lower().rsplit('.', 1)[-1] in ('ttf', 'otf', 'ttc'))
    except Exception: return []                      # the folders above are still searched

def faces(files):
    seen = set()
    if True:
        for p in files:
            if p.lower().rsplit('.', 1)[-1] not in ('ttf', 'otf', 'ttc'): continue
            for i in range(64):
                try: f = ImageFont.truetype(p, 100, index=i)
                except Exception: break
                name = ' '.join(f.getname())
                if name not in seen and not name.startswith('.'):
                    seen.add(name); yield name, p, i
                if not p.lower().endswith('.ttc'): break

SLANT = 0.2126                                    # 12 degrees, the usual faked italic

def lean(im, base):
    return im.transform(im.size, Image.AFFINE, (1, SLANT, -SLANT * base, 0, 1, 0), resample=Image.BILINEAR)

def all_faces(files):
    got = list(faces(files))
    names = {n for n, _, _ in got}
    for n, path, index in got:
        yield n, path, index, False
        if any(w in n for w in ('Italic', 'Oblique')): continue
        stem = n.replace(' Regular', '')
        if not any(m.startswith(stem) and ('Italic' in m or 'Oblique' in m) for m in names - {n}) or n.endswith(' Regular') and stem + ' Italic' not in names:
            yield n + ' (slanted)', path, index, True

def bank(face):
    name, path, index, slant = face
    try:
        probe = ImageFont.truetype(path, 1000, index=index)
        top = probe.getbbox('H', anchor='ls')[1]
        if top >= -200: return None
        f = ImageFont.truetype(path, 1000 * CAP * BIG / -top, index=index)
        missing = bytes(f.getmask('￿'))
        if not all(bytes(f.getmask(c)) not in (missing, b'') for c in 'AEHORTSa158'): return None
        rows, pad = [], 2 * CAP * BIG
        for ch in CHARS:
            bb = f.getbbox(ch, anchor='ls')
            if bb[2] <= bb[0] or bb[3] <= bb[1] or bytes(f.getmask(ch)) == missing: continue
            im = Image.new('L', (bb[2] - bb[0] + 2 * pad, H * BIG), 0)
            ImageDraw.Draw(im).text((pad - bb[0], (UP + CAP) * BIG), ch, font=f, fill=255, anchor='ls')
            if slant: im = lean(im, (UP + CAP) * BIG)
            box = im.getbbox()
            if not box: continue
            w = max(1, round((box[2] - box[0]) / BIG))
            if w > 90: continue
            a = np.asarray(im.crop((box[0], 0, box[2], H * BIG)).resize((w, H), Image.BOX))
            rows.append((ch, a, w, (box[1] / BIG - UP - CAP) / CAP, (box[3] / BIG - UP - CAP) / CAP,
                         (bb[0] + box[0] - pad) / (BIG * CAP), (box[2] - box[0]) / (BIG * CAP), f.getlength(ch) / (BIG * CAP)))
        W = max(r[2] for r in rows)
        stack = np.zeros((len(rows), H, W), np.uint8)
        for k, r in enumerate(rows): stack[k, :, :r[2]] = r[1]
        return name, {'slant': slant, 'path': path, 'index': index, 'chars': [r[0] for r in rows], 'img': stack,
                      'w': np.array([r[2] for r in rows]), 'top': np.array([r[3] for r in rows]), 'bot': np.array([r[4] for r in rows]),
                      'lsb': [r[5] for r in rows], 'wid': [r[6] for r in rows], 'adv': [r[7] for r in rows], 'space': f.getlength(' ') / (BIG * CAP)}
    except Exception:
        return None

def load_fonts(pool, dirs, cache):
    """The letter shapes of every font, built once and kept until the fonts change. Also writes fonts.json (name -> file)."""
    files = font_files(dirs)
    if not files:
        raise SystemExit('No fonts found in %s' % ', '.join(dirs))
    stamp = hashlib.sha1(repr((VERSION, CHARS, [(p, os.path.getsize(p), int(os.path.getmtime(p))) for p in files])).encode()).hexdigest()[:16]
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(cache, 'bank-%s.pkl' % stamp)
    if os.path.exists(path):
        with open(path, 'rb') as f:
            fonts = pickle.load(f)                       # written by this tool into PGA's own cache folder
    else:
        fonts = dict(r for r in pool.map(bank, list(all_faces(files)), chunksize=4) if r)
        with open(path + '.new', 'wb') as f:
            pickle.dump(fonts, f, protocol=4)
        os.replace(path + '.new', path)
    with open(os.path.join(cache, 'fonts.json'), 'w') as f:
        json.dump({n: {'path': F['path'], 'index': F['index'], 'slant': F['slant']} for n, F in sorted(fonts.items())}, f, indent=0)
    return fonts

# ---- the picture ------------------------------------------------------------------------------------------------------
def components(mask):
    """8-connected shapes from row runs."""
    parent = []
    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]; a = parent[a]
        return a
    prev, runs = [], []
    pad = np.zeros((mask.shape[0], mask.shape[1] + 2), np.int8); pad[:, 1:-1] = mask
    d = np.diff(pad, axis=1)
    for y in range(mask.shape[0]):
        starts = np.flatnonzero(d[y] == 1); ends = np.flatnonzero(d[y] == -1)
        cur, j = [], 0
        for a, b in zip(starts, ends):
            lab = len(parent); parent.append(lab)
            while j < len(prev) and prev[j][1] < a: j += 1
            k = j
            while k < len(prev) and prev[k][0] <= b:
                x, z = find(lab), find(prev[k][2])
                if x != z: parent[max(x, z)] = min(x, z)
                k += 1
            cur.append((a, b, lab)); runs.append((y, a, b, lab))
        prev = cur
    groups = {}
    for y, a, b, lab in runs: groups.setdefault(find(lab), []).append((y, a, b))
    out = []
    for g in groups.values():
        n = sum(b - a for _, a, b in g)
        pix = np.empty((n, 2), np.int32); k = 0
        for y, a, b in g:
            pix[k:k + b - a, 0] = y; pix[k:k + b - a, 1] = np.arange(a, b); k += b - a
        out.append(box(pix))
    return out

def box(pix):
    return {'x0': int(pix[:, 1].min()), 'x1': int(pix[:, 1].max()) + 1, 'y0': int(pix[:, 0].min()), 'y1': int(pix[:, 0].max()) + 1, 'pix': pix}

def shapes_of(rgb):
    q = (rgb // 16).reshape(-1, 3).astype(np.int32)
    code = q[:, 0] * 256 + q[:, 1] * 16 + q[:, 2]
    top = np.bincount(code).argmax()
    bg = np.median(rgb.reshape(-1, 3)[code == top], axis=0)
    dist = np.abs(rgb.astype(np.int16) - bg).max(axis=2).astype(np.float32)
    mask = dist > 70
    out = []
    h, w = mask.shape
    for c in components(mask):
        cw, ch = c['x1'] - c['x0'], c['y1'] - c['y0']
        if len(c['pix']) < 3 or cw > 0.6 * w and ch > 0.3 * h or cw > 0.8 * w or ch > 0.8 * h: continue
        v = dist[c['pix'][:, 0], c['pix'][:, 1]]
        c['peak'] = float(np.percentile(v, 90))
        solid = c['pix'][v > 0.8 * c['peak']]
        c['color'] = [int(x) for x in np.median(rgb[solid[:, 0], solid[:, 1]], axis=0)]
        out.append(c)
    return dist, bg, out

def lines_of(comps):
    """Shapes side by side, of like size and colour, become a line."""
    order = sorted(range(len(comps)), key=lambda i: comps[i]['x0'])
    parent = list(range(len(comps)))
    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]; a = parent[a]
        return a
    hs = [c['y1'] - c['y0'] for c in comps]
    for n, i in enumerate(order):
        a = comps[i]
        for j in order[n + 1:]:
            b = comps[j]
            big = max(hs[i], hs[j])
            if b['x0'] - a['x1'] > 1.3 * big:
                if b['x0'] - a['x1'] > 1.3 * 400: break
                continue
            over = min(a['y1'], b['y1']) - max(a['y0'], b['y0'])
            small = min(hs[i], hs[j])
            if over < 0.35 * small: continue
            if big > 2.2 * small and small > 0.45 * big: continue
            if small >= 0.45 * big and max(abs(x - y) for x, y in zip(a['color'], b['color'])) > 80: continue
            x, z = find(i), find(j)
            if x != z: parent[max(x, z)] = min(x, z)
    groups = {}
    for i, c in enumerate(comps): groups.setdefault(find(i), []).append(c)
    lines = list(groups.values())
    # marks stacked over or under a letter (dot of i, colon, =, the parts of %) belong to it
    loose = []
    for ln in lines:
        ln.sort(key=lambda c: (c['x0'], c['y0']))
        merged = []
        for c in ln:
            if merged:
                m = merged[-1]
                ox = min(m['x1'], c['x1']) - max(m['x0'], c['x0'])
                oy = min(m['y1'], c['y1']) - max(m['y0'], c['y0'])
                if ox > 0.5 * min(m['x1'] - m['x0'], c['x1'] - c['x0']) and oy < 0.3 * min(m['y1'] - m['y0'], c['y1'] - c['y0']):
                    j = box(np.vstack([m['pix'], c['pix']])); j['peak'] = m['peak']; j['color'] = m['color']; merged[-1] = j; continue
            merged.append(c)
        loose.append(merged)
    out = []
    for ln in loose:
        if len(ln) < 2: continue
        med = float(np.median([c['y1'] - c['y0'] for c in ln]))
        # specks left by resampling are not marks (a full stop is far bigger than this)
        ln = [c for c in ln if c['y1'] - c['y0'] < 1.9 * med and max(c['y1'] - c['y0'], c['x1'] - c['x0']) >= 0.12 * med]
        if not ln: continue
        # split where the colour changes; small marks do not decide a line's colour
        run, col = [ln[0]], ln[0]['color']
        for c in ln[1:]:
            if c['y1'] - c['y0'] > 0.45 * med:
                if max(abs(x - y) for x, y in zip(col, c['color'])) > 80:
                    out.append(run); run = []
                col = c['color']
            run.append(c)
        out.append(run)
    return [r for r in out if len(r) >= 2]

def baseline_caps(run):
    tallest = max(c['y1'] - c['y0'] for c in run)
    tall = [c for c in run if c['y1'] - c['y0'] > 0.6 * tallest]
    base = float(np.median([c['y1'] for c in tall]))
    rise = [base - c['y0'] for c in tall]
    caps = []
    for p in (50, 75, 95):
        v = float(np.percentile(rise, p))
        if v > 3 and all(abs(v - u) > 0.04 * v for u in caps): caps.append(v)
    return base, caps

def shape(dist, c, base, cap):
    m = np.zeros((c['y1'] - c['y0'] + 2, c['x1'] - c['x0'] + 2), bool)
    m[c['pix'][:, 0] - c['y0'] + 1, c['pix'][:, 1] - c['x0'] + 1] = True
    g = m.copy(); g[1:] |= m[:-1]; g[:-1] |= m[1:]; g[:, 1:] |= m[:, :-1]; g[:, :-1] |= m[:, 1:]
    g = g[1:-1, 1:-1]
    only = np.where(g, np.clip(dist[c['y0']:c['y1'], c['x0']:c['x1']] / c['peak'], 0, 1), 0)
    s = CAP / cap
    w = max(1, round(only.shape[1] * s)); h = max(1, round(only.shape[0] * s))
    small = np.asarray(Image.fromarray((only * 255).astype(np.uint8)).resize((w, h), Image.BILINEAR if s > 1 else Image.BOX), np.float32) / 255
    top = UP + CAP + round((c['y0'] - base) * s)
    canvas = np.zeros((H, w), np.float32)
    a, b = max(0, top), min(H, top + h)
    if b > a: canvas[a:b] = small[a - top:b - top]
    return {'img': canvas, 'w': w, 'top': (c['y0'] - base) / cap, 'bot': (c['y1'] - base) / cap}

SHIFTS = [(dy, dx) for dy in (0, -1, 1, -2, 2) for dx in (0, -1, 1)]

def fit(sh, F, shifts=SHIFTS):
    """[(score, char)] best first."""
    idx = np.flatnonzero((np.abs(F['w'] - sh['w']) <= max(3, 0.22 * sh['w'])) & (np.abs(F['top'] - sh['top']) <= 0.15) & (np.abs(F['bot'] - sh['bot']) <= 0.15))
    if not len(idx): return []
    W = max(int(F['w'][idx].max()), sh['w']) + 2
    A = np.zeros((len(shifts), H + 4, W), np.float32)
    for k, (dy, dx) in enumerate(shifts):          # move the shape, not every letter
        A[k, 2 - dy:2 - dy + H, 1 - dx:1 - dx + sh['w']] = sh['img']
    B = np.zeros((len(idx), H + 4, W), np.float32)
    n = min(F['img'].shape[2], W - 2)
    B[:, 2:H + 2, 1:1 + n] = F['img'][idx, :, :n] / 255.0
    sa = float(sh['img'].sum()); sb = B.sum(axis=(1, 2))
    best = np.zeros(len(idx), np.float32)
    for k in range(len(shifts)):
        lo = np.minimum(B, A[k]).sum(axis=(1, 2))
        best = np.maximum(best, lo / np.maximum(sa + sb - lo, 1e-6))
    return sorted(((float(best[i]), F['chars'][j]) for i, j in enumerate(idx)), key=lambda s: (-s[0], s[1]))

# ---- workers ----------------------------------------------------------------------------------------------------------
G = {}
def init(fonts): G['fonts'] = fonts

def first_pass(args):
    name, samples = args
    F = G['fonts'][name]
    out = []
    for shapes in samples:
        s = [fit(x, F, [(0, 0), (-1, 0), (1, 0), (0, -1), (0, 1)]) for x in shapes]
        out.append(sum((r[0][0] if r else 0.0) for r in s) / len(s))
    return name, out

def piece(pix, like):
    c = box(pix); c['peak'] = like['peak']; c['color'] = like['color']; return c

def pieces(c):
    """How many separate parts a shape has."""
    m = np.zeros((c['y1'] - c['y0'], c['x1'] - c['x0']), bool)
    m[c['pix'][:, 0] - c['y0'], c['pix'][:, 1] - c['x0']] = True
    return len(components(m))

def match(dist, c, base, cap, F, depth=0):
    r = fit(shape(dist, c, base, cap), F)
    best = r[0][0] if r else 0.0
    width = c['x1'] - c['x0']
    if best >= 0.78 or depth >= 3 or width < 0.5 * cap: return [(c, r)]
    cols = np.bincount(c['pix'][:, 1] - c['x0'], minlength=width)
    cuts = sorted(range(int(0.2 * width), int(0.8 * width)), key=lambda x: (cols[x], abs(x - width / 2)))[:6]
    pick = None
    for x in cuts:
        left = c['pix'][:, 1] < c['x0'] + x
        if left.sum() < 6 or (~left).sum() < 6: continue
        got = [m for q in (piece(c['pix'][left], c), piece(c['pix'][~left], c)) for m in match(dist, q, base, cap, F, depth + 1)]
        worst = min((m[1][0][0] if m[1] else 0.0) for m in got)
        if worst > best + 0.06 and (pick is None or worst > pick[0]): pick = (worst, got)
    return pick[1] if pick else [(c, r)]

def score_run(args):
    """For each shortlisted font: (score, cap height) on the first letters of the run."""
    dist, run, shortlist = args
    base, caps = baseline_caps(run)
    table = {}
    for cap in caps:
        shapes = [shape(dist, c, base, cap) for c in run[:14]]
        for name in shortlist:
            s = [fit(x, G['fonts'][name], [(0, 0), (-1, 0), (1, 0), (0, -1), (0, 1)]) for x in shapes]
            score = sum((r[0][0] if r else 0.0) for r in s) / len(s)
            if name not in table or score > table[name][0] + 1e-9: table[name] = (score, cap)
    return table

def read_run(args):
    dist, run, name, cap = args
    base, _ = baseline_caps(run)
    return {'font': name, 'cap': cap, 'base': base, 'got': [m for c in run for m in match(dist, c, base, cap, G['fonts'][name])]}

LOOK = [set('Il|1'), set('O0o'), set("'’")]

def same_shape(F, a, b):
    """Do two characters of this font look alike enough that the printed result is the same either way?"""
    i, j = F['chars'].index(a), F['chars'].index(b)
    if abs(F['top'][i] - F['top'][j]) > 0.03 or abs(F['bot'][i] - F['bot'][j]) > 0.03: return False
    x, y = F['img'][i].astype(np.float32), F['img'][j].astype(np.float32)
    hi = np.maximum(x, y).sum()
    return bool(hi and np.minimum(x, y).sum() / hi >= SAME_SHAPE)

def other_lean(name, fonts):
    """The same face leaning the other way: upright <-> its faked slant, or a face <-> its own italic. None when there is none."""
    if name.endswith(' (slanted)'):
        return name[:-len(' (slanted)')] if name[:-len(' (slanted)')] in fonts else None
    if name + ' (slanted)' in fonts: return name + ' (slanted)'
    for word in ('Bold Italic', 'Italic', 'Bold Oblique', 'Oblique'):
        if name.endswith(' ' + word) or name == word:
            plain = name[:-len(word)].rstrip() or None
            for cand in ([plain, plain + ' Regular'] if plain else []) + ([name[:-len(word)] + 'Bold'] if word.startswith('Bold') else []):
                if cand and cand in fonts and cand != name: return cand
            return None
    for word in ('Bold Italic', 'Italic', 'Bold Oblique', 'Oblique'):
        base = name[:-len(' Regular')] if name.endswith(' Regular') else name
        if word.startswith('Bold') and not base.endswith(' Bold'): continue
        stem = base[:-len(' Bold')] if word.startswith('Bold') else base
        cand = stem + ' ' + word
        if cand in fonts: return cand
    return None

def lean_scores(dist, c, base, cap, ch, F, G2):
    """How well this one mark fits as the line's own lean (F) and as the other lean (G2)."""
    sh = shape(dist, c, base, cap)
    got = []
    for font in (F, G2):
        r = fit(sh, font)
        got.append(next((a for a, b in r if b == ch), 0.0))
    return got

def read(res, F, mid):
    """Spaces and look-alikes by plain rules; every letter the artist should look at gets a reason."""
    letters = res['letters']
    for l in letters: l['space'] = False
    line_fit = float(np.median([l['score'] for l in letters]))
    for a, b in zip(letters, letters[1:]):
        if b['extra'] is None: continue
        b['space'] = bool(b['extra'] - mid > 0.35)
        if abs(b['extra'] - mid - 0.35) < 0.12: b['flag'] = 'space or no space before this'
    words, w = [], []
    for l in letters:
        if l['space'] and w: words.append(w); w = []
        w.append(l)
    words.append(w)
    for w in words:
        sure = [l['ch'] for l in w if not l['near']]
        caps = sum(x.isupper() for x in sure); low = sum(x.islower() for x in sure); dig = sum(x.isdigit() for x in sure)
        for n, l in enumerate(w):
            tie = [l['ch']] + l['near']
            group = next((g for g in LOOK if len(g & set(tie)) > 1), None)
            if group:
                if "'" in group:
                    l['ch'] = '’'
                else:
                    lower_ok = n > 0 and low >= caps
                    want = str.isdigit if dig > max(caps, low) else str.islower if lower_ok else str.isupper
                    pick = [x for x in tie if x in group and want(x)]
                    if pick: l['ch'] = pick[0]
            others = [x for x in tie if x != l['ch'] and not same_shape(F, l['ch'], x)]
            if others: l['flag'] = 'could be %s' % ' or '.join([l['ch']] + others)
            thin = l['ch'] in THIN and not others and l['score'] >= THIN_FIT and line_fit >= LINE_FIT
            if l['score'] < 0.70 and not thin: l['flag'] = 'poor fit'
            if l.get('lean_doubt') and not l['flag'] and not l.get('lean'): l['flag'] = 'leaning like the line, or upright'

def one_pass(rgb, fonts, pool):
    jobs = []
    for turn in (0, 1, 3):                                  # as is; turned for words that run up; turned for words that run down
        view = np.rot90(rgb, -turn) if turn else rgb
        view = np.ascontiguousarray(view)
        dist, bg, comps = shapes_of(view)
        if len(comps) > 1500: continue
        for run in lines_of(comps):
            base, caps = baseline_caps(run)
            if not caps or max(caps) < 7: continue
            jobs.append({'turn': turn, 'dist': dist, 'run': run, 'base': base, 'cap': caps[-1], 'bg': bg})
    if not jobs: return []
    # shortlist: the best fonts for any run, so that a label with two fonts keeps both
    samples = [[shape(j['dist'], c, j['base'], j['cap']) for c in j['run'][:5]] for j in jobs]
    table = pool.map(first_pass, [(n, samples) for n in sorted(fonts)], chunksize=6)
    names = [t[0] for t in table]; M = np.array([t[1] for t in table])
    short = set()
    weight = np.array([min(len(j['run']), 20) for j in jobs])
    for k in range(M.shape[1]): short.update(names[i] for i in np.argsort(-M[:, k], kind='stable')[:4])
    short.update(names[i] for i in np.argsort(-(M * weight).sum(1), kind='stable')[:12])
    short = sorted(short)
    tables = pool.map(score_run, [(j['dist'], j['run'], short) for j in jobs], chunksize=1)
    own = [max(sorted(t), key=lambda n: t[n][0]) if t else None for t in tables]
    # lines of the same size and colour are set in one font, as an artist would set them
    order = sorted((i for i in range(len(jobs)) if own[i] and tables[i][own[i]][0] >= 0.6), key=lambda i: -tables[i][own[i]][0] * min(len(jobs[i]['run']), 12))
    groups = []
    for i in order:
        cap, col = tables[i][own[i]][1], jobs[i]['run'][0]['color']
        g = next((g for g in groups if abs(g['cap'] - cap) <= 0.1 * g['cap'] and max(abs(x - y) for x, y in zip(g['col'], col)) < 60), None)
        if g: g['members'].append(i)
        else: groups.append({'cap': cap, 'col': col, 'members': [i]})
    pick = {}
    for g in groups:
        total = {n: sum(tables[i][n][0] * min(len(jobs[i]['run']), 20) for i in g['members']) for n in short}
        shared = max(short, key=lambda n: total[n])
        for i in g['members']:
            pick[i] = shared if tables[i][shared][0] >= tables[i][own[i]][0] - 0.04 else own[i]
    todo = sorted(pick)
    done = dict(zip(todo, pool.map(read_run, [(jobs[i]['dist'], jobs[i]['run'], pick[i], tables[i][pick[i]][1]) for i in todo], chunksize=1)))
    solved = [done.get(i) for i in range(len(jobs))]
    lines = []
    for j, r in zip(jobs, solved):
        if not r: continue
        F = fonts[r['font']]
        info = {c: (F['lsb'][k], F['wid'][k], F['adv'][k]) for k, c in enumerate(F['chars'])}
        letters = []
        for c, rank in r['got']:
            # an exclamation mark is two pieces, so a mark in one piece is never one
            if any(x[1] == '!' for x in rank[:6]) and pieces(c) == 1:
                rank = [x for x in rank if x[1] != '!']
            ch, score = (rank[0][1], rank[0][0]) if rank else ('?', 0.0)
            near = [x[1] for x in rank[1:] if score - x[0] < 0.02 and x[1] != ch]
            alt = other_lean(r['font'], fonts)
            mine, theirs = lean_scores(j['dist'], c, r['base'], r['cap'], ch, F, fonts[alt]) if alt and rank else (0.0, 0.0)
            letters.append({'ch': ch, 'score': round(score, 4), 'near': near, 'flag': '', 'space': False, 'extra': None,
                            'lean': alt if alt and theirs - mine >= LEAN_WIN and theirs >= 0.7 else None, 'lean_doubt': bool(alt and LEAN_DOUBT <= theirs - mine < LEAN_WIN and theirs >= 0.7),
                            'x0': c['x0'], 'x1': c['x1'], 'y0': c['y0'], 'y1': c['y1']})
        for a, b in zip(letters, letters[1:]):
            gap = (b['x0'] - a['x1']) / r['cap']
            ta, tb = info.get(a['ch']), info.get(b['ch'])
            usual = (ta[2] - ta[0] - ta[1]) + tb[0] if ta and tb else 0.15
            b['extra'] = (gap - usual) / F['space']
        fitness = float(np.mean([l['score'] for l in letters]))
        weak = sum(l['score'] < 0.65 for l in letters) / len(letters)
        if all(l['ch'] in 'Il|1-=' for l in letters): continue                 # bars alone are not lettering
        why = 'letters too small' if r['cap'] < MIN_CAP else 'does not fit any font well' if fitness < ACCEPT_FIT or weak > ACCEPT_WEAK else ''
        pixels = np.vstack([c['pix'] for c in j['run']])
        h, w = j['dist'].shape
        y, x = pixels[:, 0], pixels[:, 1]
        # back to the picture as it stands, to see which reading owns each pixel
        if j['turn'] == 1: ox, oy = y, w - 1 - x
        elif j['turn'] == 3: ox, oy = h - 1 - y, x
        else: ox, oy = x, y
        lines.append({'turn': j['turn'], 'font': r['font'], 'cap': r['cap'], 'base': r['base'], 'letters': letters, 'fit': round(fitness, 4),
                      'why': why, 'color': max(j['run'], key=lambda c: len(c['pix']))['color'], 'own': set(zip(oy.tolist(), ox.tolist())),
                      'candidates': [[n, round(float(v[0]), 3)] for n, v in sorted(tables[jobs.index(j)].items(), key=lambda t: (-t[1][0], t[0]))[:4]]})
    # one reading per spot: the best fitting, longest line wins
    lines.sort(key=lambda l: (bool(l['why']), -(l['fit'] ** 4) * len(l['own']), l['turn']))
    taken, keep = set(), []
    for l in lines:
        if len(l['own'] & taken) > 0.3 * len(l['own']): continue
        taken |= l['own']; keep.append(l)
    return keep

def solve(path, fonts, pool):
    rgb = np.array(Image.open(path).convert('RGB'))
    bg = shapes_of(rgb)[1]
    view, keep = rgb.copy(), []
    for round_ in range(2):                       # read, set aside what was read well, read the rest again
        found = one_pass(view, fonts, pool)
        good = [l for l in found if not l['why']]
        if round_ == 1: keep += found; break
        keep += good
        for l in good:
            for y, x in l['own']:
                view[max(0, y - 1):y + 2, max(0, x - 1):x + 2] = bg
    mids = [l['extra'] for r in keep if not r['why'] for l in r['letters'] if l['extra'] is not None]
    mid = float(np.median(mids)) if mids else 0.0
    for r in keep:
        read(r, fonts[r['font']], mid)
        r['text'] = ''.join((' ' if l['space'] else '') + l['ch'] for l in r['letters'])
    read_px = set()
    for r in keep:
        if not r['why']: read_px |= r['own']
    seen = {}
    for r in keep:
        r['unread'] = 0
        if r['why']: continue
        t = r['turn']
        if t not in seen:
            v = np.ascontiguousarray(np.rot90(rgb, -t) if t else rgb)
            seen[t] = (shapes_of(v)[2], v.shape[0], v.shape[1])
        comps, h, w = seen[t]
        cap, base = r['cap'], r['base']
        left, right = r['letters'][0]['x0'] - cap, r['letters'][-1]['x1'] + 1.2 * cap
        for c in comps:
            if max(c['y1'] - c['y0'], c['x1'] - c['x0']) < 0.12 * cap: continue
            if c['x1'] < left or c['x0'] > right or c['y0'] < base - 1.25 * cap or c['y1'] > base + 0.45 * cap: continue
            y, x = c['pix'][:, 0], c['pix'][:, 1]
            ox, oy = (y, w - 1 - x) if t == 1 else (h - 1 - y, x) if t == 3 else (x, y)
            px = set(zip(oy.tolist(), ox.tolist()))
            if len(px & read_px) < 0.5 * len(px): r['unread'] += 1
    # rows of marks that nothing read at all: the artist is asked about these too, never silently traced
    owned = set()
    for r in keep: owned |= r['own']
    for r in keep: r.pop('own')
    # what to offer for a row the artist types: the fonts read with confidence on this picture, then the common faces
    used = [r['font'] for r in keep if not r['why']]
    spare = sorted(set(used), key=lambda n: (-used.count(n), n)) + [n for n in ('Arial Bold', 'Arial Regular', 'Arial Narrow Bold', 'Helvetica Bold') if n in fonts]
    spare = list(dict.fromkeys(spare or sorted(fonts)[:1]))[:5]
    for r in keep:
        if r['why']: r['candidates'] += [[n, 0.0] for n in spare if n not in [c[0] for c in r['candidates']]]
    dist, _, comps = shapes_of(rgb)
    boxes = [(r['turn'], back(r['turn'], rgb.shape[1], rgb.shape[0], [min(l['x0'] for l in r['letters']), min(l['y0'] for l in r['letters']),
              max(l['x1'] for l in r['letters']), max(l['y1'] for l in r['letters'])])) for r in keep]
    inside = lambda c: any(b[0] - 1 <= (c['x0'] + c['x1']) / 2 <= b[2] + 1 and b[1] - 1 <= (c['y0'] + c['y1']) / 2 <= b[3] + 1 for _, b in boxes)
    left = [c for c in comps if not inside(c) and sum((y, x) in owned for y, x in c['pix'][:4].tolist()) == 0 and c['y1'] - c['y0'] <= 0.2 * rgb.shape[0]]
    for run in lines_of(left):
        high = float(np.median([c['y1'] - c['y0'] for c in run]))
        width = max(c['x1'] for c in run) - min(c['x0'] for c in run)
        if len(run) < 4 or high < 4 or width < 3 * high: continue
        base, caps = baseline_caps(run)
        if not caps: continue
        letters = [{'ch': '?', 'space': False, 'flag': '', 'score': 0.0, 'x0': c['x0'], 'x1': c['x1'], 'y0': c['y0'], 'y1': c['y1']} for c in run]
        keep.append({'turn': 0, 'font': spare[0], 'cap': max(caps), 'base': base, 'letters': letters, 'fit': 0.0, 'why': 'not read at all', 'text': '',
                     'color': max(run, key=lambda c: len(c['pix']))['color'], 'candidates': [[n, 0.0] for n in spare], 'unread': 0})
    keep.sort(key=lambda r: (r['turn'], r['base'], r['letters'][0]['x0']))
    return {'lines': keep, 'bg': [int(v) for v in bg]}

# ---- the answer -------------------------------------------------------------------------------------------------------
def back(turn, W, H0, box):
    """A box in the turned view -> the same box in the picture as it stands."""
    x0, y0, x1, y1 = box
    if turn == 1: return [y0, H0 - x1, y1, H0 - x0]
    if turn == 3: return [W - y1, x0, W - y0, x1]
    return [x0, y0, x1, y1]

def answer(res, W, H0):
    out = []
    for r in res['lines']:
        L = r['letters']
        if r['why'] and r['why'] != 'not read at all' and not (len(L) >= 3 and r['fit'] >= 0.6 and r['cap'] >= 8):
            continue                                      # shapes that are not lettering stay outlines, unasked
        words = []
        for l in L:
            if l['space'] or not words: words.append([])
            words[-1].append(l)
        reasons = []
        if r['why']: reasons.append(r['why'])
        else:
            for l in L:
                if l['flag']: reasons.append('"%s": %s' % (l['ch'], l['flag']))
            if r.get('unread'): reasons.append('something next to this line was not read')
        out.append({
            'id': len(out) + 1, 'status': 'unread' if r['why'] else 'ask' if reasons else 'sure', 'reasons': reasons[:6],
            'text': r['text'], 'turn': r['turn'], 'font': r['font'], 'fit': r['fit'], 'candidates': r['candidates'],
            'cap': round(float(r['cap']), 2), 'base': round(float(r['base']), 2), 'color': '#%02x%02x%02x' % tuple(r['color']),
            'words': [{'text': '' if r['why'] == 'not read at all' else ''.join(l['ch'] for l in w), 'x0': w[0]['x0'], 'x1': max(l['x1'] for l in w)} for w in words],
            'doubts': [i for i, l in enumerate(L) if l['flag']],
            # the second pass: marks set the other way from the line because the picture shows them so (font name, or null)
            'leans': [l.get('lean') for l in L], 'leanText': r['text'].replace(' ', ''), 'leanFont': r['font'],
            'beside': bool(r.get('unread')),               # a mark next to the line that nobody read
            'box': back(r['turn'], W, H0, [min(l['x0'] for l in L), min(l['y0'] for l in L), max(l['x1'] for l in L), max(l['y1'] for l in L)]),
            'letters': [back(r['turn'], W, H0, [l['x0'], l['y0'], l['x1'], l['y1']]) for l in L],
        })
    return {'size': [W, H0], 'background': '#%02x%02x%02x' % tuple(res['bg']), 'lines': out}

def erase(picture, boxes, out):
    """Paint the replaced lettering out of the picture, so it is not traced under the new lettering.
    boxes = [{"box": [x0, y0, x1, y1], "color": "#rrggbb"}]. Says whether anything is left to trace."""
    im = np.array(Image.open(picture).convert('RGBA'))
    h, w = im.shape[:2]
    rgb = im[..., :3].astype(np.int16)
    done = rgb.copy()
    for b in boxes:
        x0, y0 = max(0, int(b['box'][0]) - 6), max(0, int(b['box'][1]) - 6)
        x1, y1 = min(w, int(np.ceil(b['box'][2])) + 7), min(h, int(np.ceil(b['box'][3])) + 7)
        if x1 - x0 < 2 or y1 - y0 < 2: continue
        X0, Y0, X1, Y1 = max(0, x0 - 4), max(0, y0 - 4), min(w, x1 + 4), min(h, y1 + 4)
        around = np.ones((Y1 - Y0, X1 - X0), bool); around[y0 - Y0:y1 - Y0, x0 - X0:x1 - X0] = False
        ring = rgb[Y0:Y1, X0:X1][around]
        if not len(ring): continue
        ground = np.median(ring, axis=0)                  # the colour the lettering sits on
        ink = np.array([int(b['color'][i:i + 2], 16) for i in (1, 3, 5)], np.float32)
        span = ink - ground
        if float(span @ span) < 400: continue
        part = rgb[y0:y1, x0:x1].astype(np.float32)
        # how far each pixel is from the ground towards the ink; other colours (a dot beside the word) are left alone
        t = ((part - ground) @ span) / float(span @ span)
        off = np.linalg.norm(part - ground - t[..., None] * span, axis=2)
        letter = (t > 0.08) & (off < 60)
        for _ in range(3):                                # and the soft rim round each letter, or it traces as a grey ink
            grown = letter.copy()
            grown[1:] |= letter[:-1]; grown[:-1] |= letter[1:]; grown[:, 1:] |= letter[:, :-1]; grown[:, :-1] |= letter[:, 1:]
            letter = grown
        done[y0:y1, x0:x1][letter & (off < 60)] = ground
    im[..., :3] = done.clip(0, 255).astype(np.uint8)
    Image.fromarray(im).save(out)
    solid = im[..., 3] > 200
    px = done[solid]
    if not len(px): return {'empty': True}
    # nothing to trace when all that is left is white (white is the material, it is not traced)
    return {'empty': bool((px.min(axis=1) >= 245).mean() > 0.999)}

def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest='cmd', required=True)
    r = sub.add_parser('read'); r.add_argument('picture'); r.add_argument('--out', required=True); r.add_argument('--cache', required=True); r.add_argument('--fonts', action='append', default=[])
    e = sub.add_parser('erase'); e.add_argument('picture'); e.add_argument('--boxes', required=True); e.add_argument('--out', required=True)
    args = ap.parse_args()
    if args.cmd == 'erase':
        with open(args.boxes) as f:
            print(json.dumps(erase(args.picture, json.load(f), args.out)))
        return
    dirs = args.fonts or [d for d in SYSTEM_FONTS if os.path.isdir(d)] + listed_fonts()
    with Pool() as p0:
        fonts = load_fonts(p0, dirs, args.cache)
    with Image.open(args.picture) as im:
        W, H0 = im.size
        if W * H0 > 20e6: raise SystemExit('The picture is too large to read lettering from.')
    with Pool(initializer=init, initargs=(fonts,)) as pool:
        res = solve(args.picture, fonts, pool)
    with open(args.out, 'w') as f:
        json.dump(answer(res, W, H0), f, indent=1, sort_keys=True)

if __name__ == '__main__':
    main()
