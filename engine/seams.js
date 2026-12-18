// Closing the seams where two colours nearly meet. Run once, right after the clean-up, on a freshly traced art layer.
//
// The order, the way an artist does it, one small change after another:
//   1 snap edge to edge: where the edge of one colour runs beside another colour's edge without touching, its points are moved
//     onto the other edge;
//   2 underlap and knock out: what is still apart is grown a little toward the neighbour, and the neighbour is cut out of it;
//   3 take out the fragments those steps left behind;
//   4 a last light clean-up: far fewer points, as long as it opens no seam.
// Every step is measured (gaps of 0.1 pt or more, in runs of 3 points or more) before and after, and is undone if it left more.
// Whatever is still open at the end is listed so the artist can look at it. Plain geometry and PGA's own Pathfinder,
// Offset Path and Simplify; no model.
import { nodeOf, pathsUnder, layerNamed, childrenOf, rgbOf, setRings, record, keepArt, dropKept } from './tidy.js';
import { samples, shapeOf } from './tidyShapes.js';
import { refitDots } from './straighten.js';

const R = 0.6;              // how near two different colours' edges must be to count as a seam (points)
const SAME = 0.01;          // closer than this they are the same edge (PGA drops anything thinner)
const STEP = 0.5;           // spacing of the points an edge is checked at (points)

// ---- small geometry -------------------------------------------------------------------------------------------------
const hex = (c) => '#' + rgbOf(c).map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0')).join('');
const lum = (h) => { const v = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)); return 0.299 * v[0] + 0.587 * v[1] + 0.114 * v[2]; };
const polyOf = (ring, step = STEP) => {
  const pts = samples(ring, 24), out = [];
  if (pts.length < 2) return pts;
  const n = pts.length;
  for (let i = 0; i < n; i += 1) {
    const a = pts[i], b = pts[(i + 1) % n], len = Math.hypot(b[0] - a[0], b[1] - a[1]), k = Math.max(1, Math.round(len / step));
    for (let j = 0; j < k; j += 1) out.push([a[0] + ((b[0] - a[0]) * j) / k, a[1] + ((b[1] - a[1]) * j) / k]);
  }
  return out;
};
const areaOf = (pts) => Math.abs(pts.reduce((s, p, i) => { const q = pts[(i + 1) % pts.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2);
// A grid of an outline's points AND its line segments, so a distance is to the line itself and not to the nearest sample.
class Grid {
  constructor(cell = 1) { this.cell = cell; this.m = new Map(); this.s = new Map(); }
  key(x, y) { return `${Math.floor(x / this.cell)},${Math.floor(y / this.cell)}`; }
  add(p) { const k = this.key(p[0], p[1]); (this.m.get(k) || this.m.set(k, []).get(k)).push(p); }
  addSeg(a, b, tag) {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.max(1, Math.ceil(len / (this.cell / 2))), seg = [a, b, tag], seen = new Set();
    for (let i = 0; i <= n; i += 1) {
      const x = a[0] + ((b[0] - a[0]) * i) / n, y = a[1] + ((b[1] - a[1]) * i) / n;
      for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) {            // a segment also belongs to the cells beside it
        const k = this.key(x + dx * this.cell * 0.01, y + dy * this.cell * 0.01);
        if (!seen.has(k)) { seen.add(k); (this.s.get(k) || this.s.set(k, []).get(k)).push(seg); }
      }
    }
  }
  near(p, r) {
    let best = Infinity, at = null, dir = null, tag;
    const cx = Math.floor(p[0] / this.cell), cy = Math.floor(p[1] / this.cell), w = Math.ceil(r / this.cell);
    for (let dx = -w; dx <= w; dx += 1) for (let dy = -w; dy <= w; dy += 1) {
      const k = `${cx + dx},${cy + dy}`;
      for (const q of this.m.get(k) || []) { const d = Math.hypot(p[0] - q[0], p[1] - q[1]); if (d < best) { best = d; at = q; } }
      for (const [a, b, sg] of this.s.get(k) || []) {
        const ex = b[0] - a[0], ey = b[1] - a[1], l2 = ex * ex + ey * ey;
        const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / l2)) : 0;
        const q = [a[0] + t * ex, a[1] + t * ey], d = Math.hypot(p[0] - q[0], p[1] - q[1]);
        if (d < best) { best = d; at = q; tag = sg; dir = l2 ? [ex / Math.sqrt(l2), ey / Math.sqrt(l2)] : null; }
      }
    }
    return { d: best, q: at, dir, tag };
  }
}
const inside = (polys, p) => {
  let c = 0;
  for (const poly of polys) {
    const bb = poly.bbox;
    if (bb && (p[0] < bb[0] || p[0] > bb[2] || p[1] < bb[1] || p[1] > bb[3])) continue;     // far from this outline: not inside it
    let ins = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i += 1) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) ins = !ins;
    }
    if (ins) c += 1;
  }
  return c % 2 === 1;
};
const maxOf = (list) => { let m = 0; for (const x of list) if (x > m) m = x; return m; };
const pct = (list, q) => (list.length ? [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))] : 0);

// colour -> { polys: [ring polylines], grid }
const byColour = (paths, step = STEP) => {
  const g = {};
  for (const p of paths) {
    const h = hex(p.colour);
    const e = g[h] || (g[h] = { polys: [], grid: new Grid(1), anchors: 0 });
    for (const ring of p.rings) {
      const poly = polyOf(ring, step);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < poly.length; i += 1) { const q = poly[i]; e.grid.addSeg(q, poly[(i + 1) % poly.length]); if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1]; }
      poly.bbox = [x0, y0, x1, y1];
      e.polys.push(poly); e.anchors += ring.anchors.length;
    }
  }
  return g;
};


const run = (v) => (id, params) => v.execute(id, params || {});
const artPaths = async (v) => { const art = await layerNamed(v, 'art'); return art ? pathsUnder(await nodeOf(v, art.id)) : []; };


// The colours are never set by number (this document is CMYK, the trace's fills are RGB, and a number would be converted):
// a shape is painted like an original of its colour with the Eyedropper (appearance.copyFrom), which copies it exactly.
let SOURCES = {};                                   // colour -> an original path of that colour, kept for the length of the stage
const paintLike = async (v, ids, h) => {
  const src = SOURCES[h];
  if (!src) { await run(v)('paint.setFill', { ids, color: h }); return ids; }
  const out = [];
  for (const id of ids) {
    await run(v)('select.set', { ids: [id] });
    const r = await run(v)('appearance.copyFrom', { source: src });
    out.push(...((r && r.ids) || [id]));
  }
  await run(v)('select.none', {});
  return out;
};
// the art gets these shapes: in place when there are as many as there are paths now, else as new paths
const putShapes = async (v, shapes) => {
  const now = await artPaths(v);
  if (now.length === shapes.length) { for (let i = 0; i < now.length; i += 1) await setRings(v, now[i].id, shapes[i].rings); return; }
  // rebuilt shapes keep the art's stacking: a colour that was lower in the stack stays lower (traced art can stack colours, so
  // a grey painted over black would hide it)
  const rank = new Map();
  now.forEach((p, i) => { const h = hex(p.colour); if (!rank.has(h)) rank.set(h, i); });
  shapes = shapes.map((s, i) => ({ s, i })).sort((a, b) => ((rank.has(hex(a.s.colour)) ? rank.get(hex(a.s.colour)) : 1e9) - (rank.has(hex(b.s.colour)) ? rank.get(hex(b.s.colour)) : 1e9)) || a.i - b.i).map((x) => x.s);
  if (now.length) await run(v)('edit.clear', { ids: now.map((p) => p.id) });
  const art = await layerNamed(v, 'art');
  await run(v)('layer.setCurrent', { id: art.id });
  for (const s of shapes) {
    const p = await run(v)('path.create', { anchors: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
    await setRings(v, p.id, s.rings);
    await paintLike(v, [p.id], hex(s.colour));
  }
};
// a copy of the art as it stands, in a layer of its own; put back, it is exactly as it was (fills and all)
const stash = async (v) => {
  const art = await layerNamed(v, 'art');
  const ids = childrenOf(await nodeOf(v, art.id)).map((c) => c.id);
  const tmp = await run(v)('layer.new', { name: 'seams temp' });
  if (ids.length) await run(v)('layer.move', { ids, target: tmp.id, place: 'inside', copy: true });
  await run(v)('layer.setCurrent', { id: art.id });
  return tmp.id;
};
const unstash = async (v, tmp, putBack) => {
  if (putBack) {
    const art = await layerNamed(v, 'art');
    const old = childrenOf(await nodeOf(v, art.id)).map((c) => c.id);
    if (old.length) await run(v)('edit.clear', { ids: old });
    const kids = childrenOf(await nodeOf(v, tmp)).map((c) => c.id);
    await run(v)('layer.setCurrent', { id: art.id });
    if (kids.length) await run(v)('layer.move', { ids: kids, target: art.id, place: 'inside', copy: true });
  }
  await run(v)('layer.delete', { id: tmp });
};

// ---- who keeps its outline --------------------------------------------------------------------------------------------
// R1: the darker ink keeps it. R2: the cleaner outline (fewer points for its length) keeps it, which is what an exact shape is.
const keeper = (rule, a, b, g) => {
  if (rule === 'clean') {
    const dens = (h) => g[h].anchors / Math.max(1, g[h].polys.reduce((n, p) => n + p.length, 0) * STEP);
    const da = dens(a), db = dens(b);
    if (Math.abs(da - db) > 1e-9) return da < db ? a : b;
  }
  return lum(a) <= lum(b) ? a : b;
};
const seamPairs = (paths) => {
  const g = byColour(paths), colours = Object.keys(g), out = [];
  for (let i = 0; i < colours.length; i += 1) for (let j = i + 1; j < colours.length; j += 1) {
    const a = colours[i], b = colours[j];
    let gaps = 0, near = 0;
    for (const p of g[a].polys.flat()) { const { d } = g[b].grid.near(p, R); if (d <= R) { near += 1; if (d > SAME && !inside(g[b].polys, p)) gaps += 1; } }
    if (near > 0) out.push({ a, b, gaps, near });
  }
  return { g, pairs: out };
};


// Douglas-Peucker on a closed ring of points (tol in points); keeps the ring's two far ends as fixed points

const simplifyClosed = (pts, tol) => {
  if (pts.length < 8) return pts;
  let far = 0, best = -1;
  for (let i = 1; i < pts.length; i += 1) { const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]); if (d > best) { best = d; far = i; } }
  const part = (a, b) => {                 // indices of the points kept between a and b (inclusive of a)
    if (b - a < 2) return [a];
    const [x1, y1] = pts[a], [x2, y2] = pts[b % pts.length], len = Math.hypot(x2 - x1, y2 - y1) || 1e-9;
    let m = -1, md = -1;
    for (let i = a + 1; i < b; i += 1) {
      const [x, y] = pts[i % pts.length], d = Math.abs((x2 - x1) * (y1 - y) - (x1 - x) * (y2 - y1)) / len;
      if (d > md) { md = d; m = i; }
    }
    return md > tol ? [...part(a, m), ...part(m, b)] : [a];
  };
  const keep = [...part(0, far), ...part(far, pts.length)];
  return keep.map((i) => pts[i % pts.length]);
};

const colourShape = async (v, paths, h) => {          // one object holding every path of this colour
  const run1 = run(v);
  const mine = paths.filter((p) => hex(p.colour) === h);
  const dups = [];
  for (const p of mine) dups.push((await run1('edit.duplicate', { ids: [p.id] })).ids[0]);
  if (dups.length === 1) return dups[0];
  await run1('select.set', { ids: dups });
  return (await run1('object.pathfinder.unite', {})).ids[0];
};
const op = async (v, name, ids) => { await run(v)('select.set', { ids }); return (await run(v)(`object.pathfinder.${name}`, {})).ids[0]; };
const grow = async (v, id, d) => { await run(v)('select.set', { ids: [id] }); return (await run(v)('object.path.offsetPath', { offset: d, joins: 'miter' })).ids[0]; };

// a grown copy of a shape; the offset command leaves the copy it grew from behind, so that is cleared (strays stay in the art)
const grownCopy = async (v, id, d) => {
  const copy = (await run(v)('edit.duplicate', { ids: [id] })).ids[0];
  const g = await grow(v, copy, d);
  await run(v)('edit.clear', { ids: [copy] });
  return g;
};

// V3: the lighter shape is grown a little toward the darker one where they nearly meet, then the darker is cut out of it
const knockOut = async (v, { rule = 'dark', reach = 0.5, tidy = false, maxArea = Infinity }) => {
  const paths = await artPaths(v), { g, pairs } = seamPairs(paths);
  const made = new Map(), notes = [];
  const areas = areaOfShapes(paths.map((p) => ({ colour: p.colour, rings: p.rings })));
  for (const { a, b, gaps } of pairs) {
    if (!gaps) continue;
    const keep = keeper(rule, a, b, g), cut = keep === a ? b : a;
    if (areas[cut] && Math.abs(areas[cut].area) > maxArea) continue;        // a colour this big (the grey ground) is too heavy to grow and cut
    try {
      const A = made.get(cut) || await colourShape(v, paths, cut);
      const B = await colourShape(v, paths, keep);
      const ga = await grownCopy(v, A, reach), gb = await grownCopy(v, B, reach);
      const zone = await op(v, 'intersect', [ga, gb]);
      const united = await op(v, 'unite', [(await run(v)('edit.duplicate', { ids: [A] })).ids[0], zone]);
      await run(v)('select.set', { ids: [B] }); await run(v)('object.arrange.bringToFront', {});
      const next = await op(v, 'minusFront', [united, B]);
      // an empty result (nothing left of this colour) never replaces the colour
      if (!pathsUnder(await nodeOf(v, next)).some((q) => q.rings.length && q.rings.some((r) => r.anchors.length > 2))) { notes.push(`${cut}/${keep}: nothing left`); try { await run(v)('edit.clear', { ids: [next] }); } catch { /* gone */ } await run(v)('edit.clear', { ids: [A] }).catch(() => {}); continue; }
      made.set(cut, next);
      await run(v)('edit.clear', { ids: [A] });
    } catch (e) { notes.push(`${cut}/${keep}: ${e.message.slice(0, 80)}`); }
  }
  if (tidy) {                                            // V4: take off the small bumps the growing leaves at the ends of a seam
    for (const [h, id] of [...made]) {
      try { const o = await grow(v, id, -0.25); const back = await grow(v, o, 0.25); await run(v)('edit.clear', { ids: [id, o] }); made.set(h, back); } catch (e) { notes.push(`tidy ${h}: ${e.message.slice(0, 60)}`); }
    }
  }
  for (const [h, id] of made) {
    await run(v)('edit.clear', { ids: paths.filter((p) => hex(p.colour) === h).map((p) => p.id) });
    await paintLike(v, [id], h);
  }
  return { notes, changed: made.size };
};

// V1: where the lighter edge runs close to the darker one without touching, its points are moved onto the darker edge
const snap = async (v, { rule = 'dark' }) => {
  const paths = await artPaths(v), { g, pairs } = seamPairs(paths);
  const shapes = paths.map((p) => ({ colour: p.colour, rings: p.rings, h: hex(p.colour) }));
  let moved = 0;
  for (const { a, b, gaps } of pairs) {
    if (!gaps) continue;
    const keep = keeper(rule, a, b, g), cut = keep === a ? b : a;
    const fine = new Grid(0.25);
    for (const poly of byColour(paths, 0.1)[keep].polys) for (const q of poly) fine.add(q);
    for (const s of shapes) if (s.h === cut) s.rings = s.rings.map((ring) => {
      const poly = polyOf(ring, 0.5);
      let hit = false;
      const out = poly.map((p) => {
        const { d, q } = fine.near(p, R);
        if (d > SAME && d <= R && !inside(g[keep].polys, p)) { hit = true; moved += 1; return q; }
        return p;
      });
      if (!hit) return ring;
      return { closed: true, anchors: simplifyClosed(out, 0.003).map((p) => ({ p })) };
    });
  }
  await putShapes(v, shapes);
  return { notes: [], changed: moved };
};

// V2: where two traced outlines were the same edge, that edge is smoothed once and both shapes are drawn on that one line

const bbox = (pts) => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const q of pts) { if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1]; } return [x0, y0, x1, y1]; };

const shapesOf = (paths) => {
  const out = [];
  paths.forEach((p, pi) => {
    const polys = p.rings.map((r) => polyOf(r, STEP));
    polys.forEach((q) => { q.bbox = bbox(q); });
    const area = polys.map((q) => areaOf(q));
    const depth = polys.map((q, i) => polys.reduce((n, o, j) => n + (j !== i && inside([o], q[0]) ? 1 : 0), 0));
    const outers = polys.map((_, i) => i).filter((i) => depth[i] % 2 === 0);
    for (const o of outers) {
      const holes = polys.map((_, i) => i).filter((i) => depth[i] === depth[o] + 1 && inside([polys[o]], polys[i][0]));
      const ring = p.rings[o];
      let exact = false;
      try { const spec = shapeOf(ring); exact = !!spec && !holes.length; } catch { exact = false; }
      const idx = [o, ...holes];
      out.push({ pi, idx, h: hex(p.colour), polys: idx.map((i) => polys[i]), area: area[o], exact, anchors: idx.reduce((n, i) => n + p.rings[i].anchors.length, 0) });
    }
  });
  return out;
};

export const gapPoints = (paths, minRun = 3) => {
  const g = byColour(paths), colours = Object.keys(g), out = [];
  for (const a of colours) g[a].polys.forEach((poly, ri) => {
    const found = new Map();                                       // partner colour -> [{ i, entry }]
    for (let i = 0; i < poly.length; i += 1) {
      const p = poly[i], before = poly[(i + poly.length - 1) % poly.length], after = poly[(i + 1) % poly.length];
      let tx = after[0] - before[0], ty = after[1] - before[1]; const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
      for (const b of colours) {
        if (b === a) continue;
        const { d, dir } = g[b].grid.near(p, R);
        if (d > R || d <= SAME || (dir && Math.abs(dir[0] * tx + dir[1] * ty) < 0.9)) continue;
        // [x, y, gap, the colour it belongs to, which of its outlines, where along it, the colour it nearly meets]
        if (!inside(g[b].polys, p)) (found.get(b) || found.set(b, []).get(b)).push({ i, e: [+p[0].toFixed(3), +p[1].toFixed(3), +d.toFixed(3), a, ri, i, b] });
      }
    }
    // keep only runs of minRun or more neighbouring points: a lone point at the end of an edge is not a seam
    for (const list of found.values()) {
      let run = [];
      const flush = () => { if (run.length >= minRun) for (const r of run) out.push(r.e); run = []; };
      for (const item of list) { if (run.length && item.i - run[run.length - 1].i > 2) flush(); run.push(item); }
      flush();
    }
  });
  return out;
};
// the art in the scratch document as it stands: outlines (as points) and colours, plus the open seams

// ---- straighten edges that are meant to be straight ---------------------------------------------------------------------
// A run of anchors whose line (curve handles included) stays within TOL of the straight line between its two ends is made one
// straight segment. A bow to one side bigger than FLAT is an arc, not a wobble, and is left alone: the run must be nearly
// perfectly straight, or wobble to both sides of its line.
export const TUNE = { tipEnd: 2, tipReach: 7, tipAngle: 75, tol: 0.6, flat: 0.05, follow: false, irregular: true, align: true, alignDeg: 3, alignMin: 6, alignCorner: 10, smoothPre: 0, arcRatio: 0.3, arcRatioLong: 0.6 };   // follow: the neighbouring colour's points along a straightened run move onto its line
const MIN_RUN = 3;
const cubic = (a, c1, c2, b, t) => { const u = 1 - t; return [u * u * u * a[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * b[0], u * u * u * a[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * b[1]]; };
const turning = (an, i) => {                       // how sharply the outline turns at anchor i (radians)
  const n = an.length, a = an[i], prev = an[(i + n - 1) % n], next = an[(i + 1) % n];
  const vin = [a.p[0] - (a.in ? a.in[0] : prev.p[0]), a.p[1] - (a.in ? a.in[1] : prev.p[1])], vout = [(a.out ? a.out[0] : next.p[0]) - a.p[0], (a.out ? a.out[1] : next.p[1]) - a.p[1]];
  const l1 = Math.hypot(...vin), l2 = Math.hypot(...vout);
  if (!l1 || !l2) return 0;
  return Math.acos(Math.max(-1, Math.min(1, (vin[0] * vout[0] + vin[1] * vout[1]) / (l1 * l2))));
};
// does a stretch of points follow one circle much more closely (max distance) than its chord? -> it is an arc, not a wobble
const fitsArc = (P, lineMax, L = 0) => {
  const n = P.length; let sx = 0, sy = 0; P.forEach((p) => { sx += p[0]; sy += p[1]; });
  const mx = sx / n, my = sy / n; let suu = 0, suv = 0, svv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  P.forEach((p) => { const u = p[0] - mx, v = p[1] - my; suu += u * u; suv += u * v; svv += v * v; suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u; });
  const det = suu * svv - suv * suv; if (Math.abs(det) < 1e-9) return false;
  const uc = ((suuu + suvv) * svv - (svvv + svuu) * suv) / (2 * det), vc = ((svvv + svuu) * suu - (suuu + suvv) * suv) / (2 * det);
  const cx = mx + uc, cy = my + vc, r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  if (!(r < 2000)) return false;
  let worst = 0; P.forEach((p) => { worst = Math.max(worst, Math.abs(Math.hypot(p[0] - cx, p[1] - cy) - r)); });
  return worst <= (L >= 25 ? TUNE.arcRatioLong : TUNE.arcRatio) * lineMax;
};
// Per edge, better or left alone: a straightened run is kept only when it adds no new kink where it joins its neighbours.
// A joint that was smooth (under 3 degrees) must stay smooth; a joint may not turn more than 8 degrees sharper than it was
// (that is a clipped corner or a hook). A real corner of 25 degrees or more may move a little but stays a corner.
const vecAng = (u, v) => { const l1 = Math.hypot(u[0], u[1]), l2 = Math.hypot(v[0], v[1]); if (!l1 || !l2) return 0; return Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (l1 * l2)))) * 180 / Math.PI; };
const keepsJoints = (an, i, j, n) => {
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const chord = sub(an[j].p, an[i].p);
  if (i > 0) {                                                     // the joint where the run starts
    const inc = sub(an[i].p, an[i].in || an[i - 1].p), oldOut = sub(an[i].out || an[i + 1].p, an[i].p);
    const was = vecAng(inc, oldOut), now = vecAng(inc, chord);
    if (was < 3 && now >= 3 && now < 25) return false;
    if (now > was + 8 && was < 25) return false;
  }
  if (j < n) {                                                     // and where it ends
    const out = sub(an[j + 1] ? an[j + 1].p : an[0].p, an[j].p), oldIn = sub(an[j].p, an[j].in || an[j - 1].p);
    const was = vecAng(oldIn, out), now = vecAng(chord, out);
    if (was < 3 && now >= 3 && now < 25) return false;
    if (now > was + 8 && was < 25) return false;
  }
  return true;
};
const straightRing = (ring, skip, counter, metas, colour) => {
  if (!ring.closed || ring.anchors.length < 5) return { ring, runs: 0, removed: 0 };
  const n = ring.anchors.length;
  let start = 0, best = -1;
  for (let i = 0; i < n; i += 1) { const t = turning(ring.anchors, i); if (t > best) { best = t; start = i; } }
  const an = [...ring.anchors.slice(start), ...ring.anchors.slice(0, start)].map((a) => ({ p: a.p, in: a.in, out: a.out }));
  an.push({ p: an[0].p, in: an[0].in, out: an[0].out });          // the ring closes on its first anchor
  const okRun = (i, j) => {
    const [x1, y1] = an[i].p, [x2, y2] = an[j].p, L = Math.hypot(x2 - x1, y2 - y1);
    if (L < MIN_RUN) return false;
    let pos = 0, neg = 0;
    const pts = [];
    const note = (q) => { pts.push(q); const d = ((x2 - x1) * (y1 - q[1]) - (x1 - q[0]) * (y2 - y1)) / L; if (d > pos) pos = d; if (-d > neg) neg = -d; const along = ((q[0] - x1) * (x2 - x1) + (q[1] - y1) * (y2 - y1)) / L; return along > -0.3 && along < L + 0.3; };
    for (let k = i; k < j; k += 1) {
      const a = an[k], b = an[k + 1];
      for (let t = 0; t <= 1.0001; t += 0.125) if (!note(cubic(a.p, a.out || a.p, b.in || b.p, b.p, Math.min(1, t)))) return false;
    }
    const m = Math.max(pos, neg);
    if (m > TUNE.tol) return false;
    if (m <= TUNE.flat || Math.min(pos, neg) >= 0.4 * m) return true;
    // a one-sided bow: a true arc fits a circle far better than it fits a line; a wobbly line does not
    return TUNE.irregular && L >= 8 && !fitsArc(pts, m, L);
  };
  const out = [an[0]];
  let runs = 0, removed = 0, i = 0;
  while (i < n) {
    let jBest = -1;
    for (let j = i + 1; j <= n && j <= i + 120; j += 1) { if (okRun(i, j)) jBest = j; else break; }   // a run ends at the first anchor that spoils it
    // two or more segments, or ONE curved segment that is really a straight edge with a slight bow
    let take = jBest > i + 1 || (jBest === i + 1 && !!(an[i].out || an[jBest].in));
    if (take) take = keepsJoints(an, i, jBest, n);                  // per edge: better than the traced one, or left as traced
    if (take) {
      const number = counter.n; counter.n += 1;
      const xs = an.slice(i, jBest + 1).map((q) => q.p[0]), ys = an.slice(i, jBest + 1).map((q) => q.p[1]);
      const meta = { number, colour, taken: !skip.has(number), line: [an[i].p, an[jBest].p], box: [Math.min(...xs) - 0.8, Math.min(...ys) - 0.8, Math.max(...xs) + 0.8, Math.max(...ys) + 0.8] };
      metas.push(meta);
      if (skip.has(number)) take = false;
    }
    if (take) {
      const a = out[out.length - 1];
      a.out = undefined;                                              // this anchor now leaves straight
      if (jBest < n) out.push({ p: an[jBest].p, in: undefined, out: an[jBest].out });
      else { out[0] = { p: out[0].p, in: undefined, out: out[0].out }; }  // the run reaches the start: it arrives straight
      runs += 1; removed += jBest - i - 1; i = jBest;
    } else { if (i + 1 < n) out.push(an[i + 1]); i += 1; }
  }
  return { ring: { closed: true, anchors: out.map((a) => ({ p: a.p, in: a.in, out: a.out })) }, runs, removed };
};
// ---- one slant for the art -----------------------------------------------------------------------------------------------
// Italic lettering and slanted bars lean at one angle; bars and stems are level or upright. After the edges are straightened,
// the long straight edges are measured: the angle most of them lean at (not level, not upright) is the art's slant. An edge within
// alignDeg of the slant, or of level or upright, is turned about its middle onto it exactly; the corners where two such edges
// meet move to where the new lines cross. Rounded corners (curved anchors) are not touched.
const angleOf = (a, b) => { let d = Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI; d %= 180; if (d < 0) d += 180; return d; };
const angDiff = (a, b) => { let d = Math.abs(a - b) % 180; return d > 90 ? 180 - d : d; };
const alignAngles = (shapes) => {
  const segs = [];
  for (const sh of shapes) for (const ring of sh.rings) {
    const an = ring.anchors, n = an.length; if (!ring.closed || n < 3) continue;
    for (let i = 0; i < n; i += 1) {
      const a = an[i], b = an[(i + 1) % n];
      if (a.out || b.in) continue;                                             // a curve: not a straight edge
      const L = Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1]); if (L < TUNE.alignMin) continue;
      const before = an[(i + n - 1) % n], after = an[(i + 2) % n];
      const jointTurn = (p, q, r) => { const t1 = angleOf(p, q), t2 = angleOf(q, r); return angDiff(t1, t2); };
      const cornerA = (!a.in && !before.out) ? jointTurn(before.p, a.p, b.p) : 90;      // curved arrival: a rounded corner, left alone
      const cornerB = (!b.out && !after.in) ? jointTurn(a.p, b.p, after.p) : 90;
      if (cornerA < TUNE.alignCorner || cornerB < TUNE.alignCorner) continue;               // a smooth joint: part of one curve
      segs.push({ ring, i, j: (i + 1) % n, L, ang: angleOf(a.p, b.p) });
    }
  }
  // the slant: the leaning angle (not within 4 degrees of level or upright) with the most edge length within 1.5 degrees
  let slant = null, best = 0;
  for (const c of segs) {
    if (angDiff(c.ang, 0) < 4 || angDiff(c.ang, 90) < 4) continue;
    const total = segs.reduce((t, d) => (angDiff(d.ang, c.ang) <= 1.5 ? t + d.L : t), 0);
    if (total > best) { best = total; slant = c.ang; }
  }
  const targets = new Map();                                                  // seg -> target angle
  for (const c of segs) {
    let t = null;
    if (angDiff(c.ang, 0) <= TUNE.alignDeg / 1.5) t = 0;
    else if (angDiff(c.ang, 90) <= TUNE.alignDeg / 1.5) t = 90;
    else if (slant != null && angDiff(c.ang, slant) <= TUNE.alignDeg) t = slant;
    if (t != null && angDiff(c.ang, t) > 1e-6) targets.set(c, t);
  }
  if (!targets.size) return { turned: 0, slant };
  // each turned edge: the line through its middle at the target angle
  const lineOf = new Map();
  for (const [c, t] of targets) {
    const a = c.ring.anchors[c.i].p, b = c.ring.anchors[c.j].p, r = t * Math.PI / 180;
    lineOf.set(c, { m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], u: [Math.cos(r), Math.sin(r)] });
  }
  const meet = (l1, l2) => {                                                  // where two lines cross, or null when nearly parallel
    const det = l1.u[0] * -l2.u[1] + l1.u[1] * l2.u[0]; if (Math.abs(det) < 0.15) return null;
    const dx = l2.m[0] - l1.m[0], dy = l2.m[1] - l1.m[1], s = (dx * -l2.u[1] + dy * l2.u[0]) / det;
    return [l1.m[0] + l1.u[0] * s, l1.m[1] + l1.u[1] * s];
  };
  const onto = (l, p) => { const k = (p[0] - l.m[0]) * l.u[0] + (p[1] - l.m[1]) * l.u[1]; return [l.m[0] + l.u[0] * k, l.m[1] + l.u[1] * k]; };
  const moves = new Map();                                                    // ring -> anchor index -> new point
  const put = (ring, k, q) => { if (!moves.has(ring)) moves.set(ring, new Map()); moves.get(ring).set(k, q); };
  for (const [c, l] of lineOf) {
    for (const k of [c.i, c.j]) {
      const other = [...lineOf].find(([d]) => d !== c && d.ring === c.ring && (d.i === k || d.j === k));
      const q = other ? (meet(l, other[1]) || onto(l, c.ring.anchors[k].p)) : onto(l, c.ring.anchors[k].p);
      const old = c.ring.anchors[k].p;
      if (Math.hypot(q[0] - old[0], q[1] - old[1]) <= 3) put(c.ring, k, q);  // a corner never travels far
    }
  }
  let moved = 0;
  for (const [ring, m] of moves) for (const [k, q] of m) {
    const a = ring.anchors[k], dx = q[0] - a.p[0], dy = q[1] - a.p[1];
    a.p = q; if (a.in) a.in = [a.in[0] + dx, a.in[1] + dy]; if (a.out) a.out = [a.out[0] + dx, a.out[1] + dy]; moved += 1;
  }
  return { turned: targets.size, slant };
};
// ---- the border follows the die line ------------------------------------------------------------------------------------------
// When the outer edge of a shape (a border round the part) runs along the die line for nearly all of its length, the die line
// is its exact shape: the traced outer edge is replaced by it. The border's inner edge, when it keeps one distance from the die
// line all the way round, becomes the die line pulled in by that distance. Anything that does not clearly follow the die line
// is left as it was traced.
const toDie = (pt, die) => {
  let best = Infinity;
  for (let i = 0; i < die.length; i += 1) {
    const a = die[i], b = die[(i + 1) % die.length], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / l2)) : 0;
    const d = Math.hypot(pt[0] - a[0] - t * dx, pt[1] - a[1] - t * dy);
    if (d < best) best = d;
  }
  return best;
};
const nearOnDie = (pt, die) => {
  let best = Infinity, at = pt;
  for (let i = 0; i < die.length; i += 1) {
    const a = die[i], b = die[(i + 1) % die.length], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / l2)) : 0;
    const q = [a[0] + t * dx, a[1] + t * dy], d = Math.hypot(pt[0] - q[0], pt[1] - q[1]);
    if (d < best) { best = d; at = q; }
  }
  return at;
};
const insideDie = (pt, die) => {
  let c = false;
  for (let i = 0, j = die.length - 1; i < die.length; j = i, i += 1) {
    const a = die[i], b = die[j];
    if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
};
const ringArea = (r) => { const q = polyOf(r, 1); let a = 0; for (let i = 0; i < q.length; i += 1) { const u = q[i], w = q[(i + 1) % q.length]; a += u[0] * w[1] - w[0] * u[1]; } return Math.abs(a / 2); };
const dieBorder = async (v, die) => {
  if (!die || die.length < 8) return { info: { outer: 0, inner: 0 } };
  const dieRing = { closed: true, anchors: simplifyClosed(die, 0.01).map((q) => ({ p: q })) };
  const paths = await artPaths(v);
  const offsetCache = new Map();
  const offsetRing = async (m) => {                                     // the die line pulled in by m
    const key = Math.round(m * 10);
    if (offsetCache.has(key)) return offsetCache.get(key);
    const base = await run(v)('path.create', { anchors: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
    await setRings(v, base.id, [dieRing]);
    let best = null;
    for (const sign of [-1, 1]) {
      await run(v)('select.set', { ids: [base.id] });
      const made = await run(v)('object.path.offsetPath', { offset: sign * key / 10, joins: 'round' });
      const ids = made.ids || [];
      for (const id of ids) {
        const got = pathsUnder(await nodeOf(v, id))[0];
        if (got && got.rings[0] && (!best || ringArea(got.rings[0]) < best.area)) best = { area: ringArea(got.rings[0]), ring: got.rings[0] };
      }
      if (ids.length) await run(v)('edit.clear', { ids });
    }
    await run(v)('edit.clear', { ids: [base.id] });
    offsetCache.set(key, best && best.ring);
    return best && best.ring;
  };
  const shapes = paths.map((p) => ({ colour: p.colour, rings: p.rings.map((r) => r) }));
  let outer = 0, inner = 0;
  for (let pi = 0; pi < paths.length; pi += 1) {
    const rings = shapes[pi].rings;
    const dist = rings.map((r) => (r.closed && r.anchors.length >= 8 ? polyOf(r, 0.5).map((q) => toDie(q, die)) : null));
    let k = rings.findIndex((r, i) => dist[i] && dist[i].filter((d) => d <= 1.2).length >= 0.85 * dist[i].length && Math.max(...dist[i]) <= 3);
    if (k < 0) continue;
    rings[k] = dieRing; outer += 1;
    for (let j = 0; j < rings.length; j += 1) {                          // the border's inner edge: one distance all the way round
      if (j === k || !dist[j]) continue;
      const d = [...dist[j]].sort((a, b) => a - b), m = d[Math.floor(d.length / 2)];
      if (m < 0.8 || m > 14 || d.filter((x) => Math.abs(x - m) <= 0.7).length < 0.8 * d.length) continue;
      const ring = await offsetRing(m);
      if (ring) { rings[j] = ring; inner += 1; }
    }
  }
  if (!outer) return { info: { outer: 0, inner: 0 } };
  // nothing else sticks out past the die line: a point just outside it (up to 3 pt) is pulled back onto it
  let pulled = 0;
  for (const sh of shapes) for (const ring of sh.rings) {
    if (ring === dieRing || !ring.closed) continue;
    for (const a of ring.anchors) {
      if (insideDie(a.p, die)) continue;
      if (toDie(a.p, die) > 3) continue;
      const q = nearOnDie(a.p, die), dx = q[0] - a.p[0], dy = q[1] - a.p[1];
      a.p = q; if (a.in) a.in = [a.in[0] + dx, a.in[1] + dy]; if (a.out) a.out = [a.out[0] + dx, a.out[1] + dy]; pulled += 1;
    }
  }
  await putShapes(v, shapes);
  return { info: { outer, inner, pulled } };
};

// the other colour's edge along a straightened run is the same edge: its points within FOLLOW_R of the new line move onto it
const FOLLOW_R = 0.6;
const follow = (shapes, metas) => {
  const same = (a, b) => hex(a) === hex(b);
  for (const m of metas) {
    if (!m.taken) continue;
    const [[x1, y1], [x2, y2]] = m.line, L = Math.hypot(x2 - x1, y2 - y1);
    if (L < 1e-6) continue;
    const ux = (x2 - x1) / L, uy = (y2 - y1) / L;
    for (const sh of shapes) {
      if (same(sh.colour, m.colour) || lum(hex(sh.colour)) <= lum(hex(m.colour))) continue;     // the darker colour is the master: only lighter neighbours follow
      for (const ring of sh.rings) {
        // the neighbour's anchors that lie along the new line (in a row) become one straight stretch on it, like the run itself
        const inZone = ring.anchors.map((a) => { const rx = a.p[0] - x1, ry = a.p[1] - y1, along = rx * ux + ry * uy, off = -rx * uy + ry * ux; return along >= -0.2 && along <= L + 0.2 && Math.abs(off) <= FOLLOW_R; });
        let k = 0; const drop = new Set();
        while (k < ring.anchors.length) {
          if (!inZone[k]) { k += 1; continue; }
          let e = k; while (e + 1 < ring.anchors.length && inZone[e + 1]) e += 1;
          if (e > k) {
            for (let q = k; q <= e; q += 1) { const a = ring.anchors[q], off = -(a.p[0] - x1) * uy + (a.p[1] - y1) * ux; a.p = [a.p[0] + uy * off, a.p[1] - ux * off]; if (q > k) a.in = undefined; if (q < e) a.out = undefined; }
            for (let q = k + 1; q < e; q += 1) drop.add(q);     // anchors strictly inside lie on the line: not needed
          }
          k = e + 1;
        }
        if (drop.size) ring.anchors = ring.anchors.filter((_, q) => !drop.has(q));
      }
    }
  }
};
// ---- blunt tips. A traced point often ends in a short flat cut (a pixel or two of the picture) between two long straight edges.
// Where those two edges, carried on, meet in a point close by, the point is where the art ends: the flat end becomes that point.
// Only a real tip (the edges meet at tipAngle degrees or less, within tipReach of the flat end); a square end never qualifies.
const TIP_HOLD = 0.15;     // pt: how far sharpening a tip may move the edges that lead into it
const curveOf = (a, b) => {
  const c1 = a.out || a.p, c2 = b.in || b.p;
  return Array.from({ length: 25 }, (_, k) => { const t = k / 24, u = 1 - t; return [0, 1].map((d) => u * u * u * a.p[d] + 3 * u * u * t * c1[d] + 3 * u * t * t * c2[d] + t * t * t * b.p[d]); });
};
const offLine = (q, line) => {              // how far a point is from a polyline
  let best = Infinity;
  for (let i = 1; i < line.length; i += 1) {
    const [ax, ay] = line[i - 1], dx = line[i][0] - ax, dy = line[i][1] - ay, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((q[0] - ax) * dx + (q[1] - ay) * dy) / L)) : 0;
    best = Math.min(best, Math.hypot(q[0] - ax - t * dx, q[1] - ay - t * dy));
  }
  return best;
};
const sharpenRing = (ring) => {
  if (!ring.closed || ring.anchors.length < 4) return { ring, n: 0 };
  let an = ring.anchors.map((a) => ({ p: a.p, in: a.in, out: a.out })), n = 0, again = true;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]), cross = (u, w) => u[0] * w[1] - u[1] * w[0];
  while (again && an.length >= 4) {
    again = false;
    for (let i = 0; i < an.length; i += 1) {
      const N = an.length, a0 = an[(i + N - 1) % N], a = an[i], b = an[(i + 1) % N], b2 = an[(i + 2) % N];
      const e = dist(a.p, b.p);
      if ((a.out && dist(a.out, a.p) > e) || (b.in && dist(b.in, b.p) > e)) continue;          // the flat end is flat (a curve handle no longer than the end itself)
      if (e > TUNE.tipEnd || e < 0.02 || dist(a0.p, a.p) < 3 || dist(b.p, b2.p) < 3) continue;
      // the two edges' directions where they reach the flat end (a curved edge gives its tangent there)
      const from = a.in || a0.p, to = b.out || b2.p;
      const d1 = [a.p[0] - from[0], a.p[1] - from[1]], d2 = [to[0] - b.p[0], to[1] - b.p[1]], den = cross(d1, d2);
      if (!Math.hypot(...d1) || !Math.hypot(...d2)) continue;
      if (Math.abs(den) < 1e-6) continue;
      const w = [b.p[0] - a.p[0], b.p[1] - a.p[1]], s = cross(w, d2) / den, t = cross(w, d1) / den;
      if (s < 0 || t > 0) continue;                                                            // the edges meet beyond the flat end
      const X = [a.p[0] + s * d1[0], a.p[1] + s * d1[1]];
      if (dist(a.p, X) > TUNE.tipReach || dist(b.p, X) > TUNE.tipReach) continue;
      if (vecAng([-d1[0], -d1[1]], d2) > TUNE.tipAngle) continue;
      // only the tip may change: the edges on either side must stay where they are (within TIP_HOLD), or the art pulls away from the colour
      // beside it (a white wedge). The new point takes the curve handles of those edges, moved with it, left in place, or none.
      const moved = (h, q) => (h ? [h[0] + X[0] - q[0], h[1] + X[1] - q[1]] : undefined);
      const was = [...curveOf(a0, a), ...curveOf(b, b2)];
      const tip = [{ p: X, in: moved(a.in, a.p), out: moved(b.out, b.p) }, { p: X, in: a.in, out: b.out }, { p: X }]
        .find((t) => { const now = [...curveOf(a0, t), ...curveOf(t, b2)]; return was.every((q) => offLine(q, now) <= TIP_HOLD); });
      if (!tip) continue;
      const at = (i + 1) % N === 0 ? N - 1 : i;                                                // the pair a, b
      if ((i + 1) % N === 0) { an.splice(N - 1, 1); an.splice(0, 1, tip); } else an.splice(at, 2, tip);
      n += 1; again = true; break;
    }
  }
  return { ring: { closed: true, anchors: an.map((q) => ({ p: q.p, in: q.in, out: q.out })) }, n };
};
const sharpen = async (v) => {
  const paths = await artPaths(v);
  let total = 0;
  const shapes = paths.map((p) => ({ colour: p.colour, rings: p.rings.map((r) => { const o = sharpenRing(r); total += o.n; return o.ring; }) }));
  if (!total) return { info: { tips: 0 } };
  await putShapes(v, shapes);
  return { info: { tips: total } };
};
// ---- pockets. The trace can leave a small empty pocket shut in between two colours (a wedge at a tip, where the yellow stops
// short of the black's opening). Nothing reaches it: the snap and the knock-out work within half a point, and a trap grows less
// than half a point. It is found as a hole in the union of all the shapes, and only when colour borders it on two or more
// sides (a letter's own counter has one colour around it and stays empty); it is filled with the lightest colour around it (the pocket is that shape's missing tip, inside the darker one's opening).
const POCKET = 2;          // pt2: a pocket no bigger than this
const POCKET_NEAR = 0.4;   // pt: a colour counts as bordering it when its edge comes this close
const fillPockets = async (v) => {
  const paths = await artPaths(v);
  if (paths.length < 2) return { info: { filled: 0 } };
  const dups = [];
  for (const p of paths) dups.push((await run(v)('edit.duplicate', { ids: [p.id] })).ids[0]);
  let united;
  try { await run(v)('select.set', { ids: dups }); united = (await run(v)('object.pathfinder.unite', {})).ids[0]; }
  catch (e) { for (const id of dups) { try { await run(v)('edit.clear', { ids: [id] }); } catch { /* already used */ } } throw e; }
  const rings = pathsUnder(await nodeOf(v, united)).flatMap((q) => q.rings);
  try { await run(v)('edit.clear', { ids: [united] }); } catch { /* gone */ }
  const polys = rings.map((r) => polyOf(r, 1));
  const holes = [];
  rings.forEach((r, i) => {
    let depth = 0;
    for (let j = 0; j < rings.length; j += 1) if (j !== i && inside([polys[j]], polys[i][0]) % 2 === 1) depth += 1;
    if (depth % 2 === 1 && ringArea(r) <= POCKET) holes.push({ ring: r, poly: polyOf(r, 0.5) });
  });
  if (typeof window !== 'undefined') window.__pockets = { rings: rings.length, holes: holes.map((h) => ({ area: +ringArea(h.ring).toFixed(3), at: h.poly[0] })) };
  if (!holes.length) return { info: { filled: 0 } };
  const edges = paths.map((p) => ({ h: hex(p.colour), pts: p.rings.flatMap((r) => polyOf(r, 0.5)) }));
  const extra = [];
  for (const hole of holes) {
    const near = new Set();
    for (const e of edges) {
      let close = false;
      for (const q of hole.poly) { for (const w of e.pts) if (Math.hypot(q[0] - w[0], q[1] - w[1]) <= POCKET_NEAR) { close = true; break; } if (close) break; }
      if (close) near.add(e.h);
    }
    if (near.size < 2) continue;
    const lightest = [...near].sort((a, b) => lum(b) - lum(a))[0];       // the pocket is the lighter shape's missing tip
    extra.push({ colour: paths.find((p) => hex(p.colour) === lightest).colour, rings: [hole.ring] });
  }
  if (typeof window !== 'undefined') window.__pockets.filled = extra.map((e) => hex(e.colour));
  if (!extra.length) return { info: { filled: 0 } };
  // each pocket is one new shape of its own; nothing already in the art is touched
  const art = await layerNamed(v, 'art');
  await run(v)('layer.setCurrent', { id: art.id });
  for (const e of extra) {
    const q = await run(v)('path.create', { anchors: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
    await setRings(v, q.id, e.rings);
    await paintLike(v, [q.id], hex(e.colour));
  }
  return { info: { filled: extra.length } };
};
// ---- corner to corner. By hand an artist drags the lighter shape's tip anchor onto the corner of the darker shape's opening so
// the two points meet. The same here: a sharp corner of a lighter colour that sits within TIP_SNAP of a sharp corner of a darker
// colour is moved onto it (its curve handles go with it).
const TIP_SNAP = 2;        // pt: how far a lighter shape's end may be moved onto the corner
const FLAT_END = 1.2;      // pt: a short flat end whose both ends are this close to the corner is replaced by the corner
const SHARP = 105 * Math.PI / 180;
const snapCorners = async (v) => {
  const paths = await artPaths(v);
  const corners = [];
  paths.forEach((p, pi) => p.rings.forEach((r, ri) => {
    if (!r.closed || r.anchors.length < 4) return;
    r.anchors.forEach((a, ai) => { if (turning(r.anchors, ai) >= SHARP) corners.push({ p: a.p, h: hex(p.colour), l: lum(hex(p.colour)) }); });
  }));
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const move = new Map(), drop = new Set();
  for (const q of corners) {
    let best = null, bd = Infinity;
    paths.forEach((p, pi) => {
      const h = hex(p.colour);
      if (h === q.h || lum(h) <= q.l) return;                                        // a lighter colour's vertex, onto a darker one's corner
      p.rings.forEach((r, ri) => { if (r.closed && r.anchors.length >= 4) r.anchors.forEach((a, ai) => { const d = dist(a.p, q.p); if (d < bd) { bd = d; best = { pi, ri, ai, n: r.anchors.length }; } }); });
    });
    if (!best || bd > TIP_SNAP || bd < 0.02) continue;
    const key = (i) => `${best.pi}|${best.ri}|${i}`;
    if (move.has(key(best.ai)) || drop.has(key(best.ai))) continue;
    move.set(key(best.ai), q.p);
    // a short flat end: the neighbour next to it, also close to the corner, folds into the same point
    const r = paths[best.pi].rings[best.ri];
    for (const step of [1, -1]) {
      const ni = (best.ai + step + best.n) % best.n, nb = r.anchors[ni];
      if (dist(nb.p, q.p) <= FLAT_END && !move.has(key(ni)) && !drop.has(key(ni))) { drop.add(key(ni)); break; }
    }
  }
  if (!move.size) return { info: { snapped: 0 } };
  const shapes = paths.map((p, pi) => ({ colour: p.colour, rings: p.rings.map((r, ri) => ({ closed: r.closed, anchors: r.anchors.map((a, ai) => {
    const to = move.get(`${pi}|${ri}|${ai}`);
    if (!to) return a;
    const dx = to[0] - a.p[0], dy = to[1] - a.p[1];
    return { p: [to[0], to[1]], in: a.in ? [a.in[0] + dx, a.in[1] + dy] : a.in, out: a.out ? [a.out[0] + dx, a.out[1] + dy] : a.out };
  }).filter((_, ai) => !drop.has(`${pi}|${ri}|${ai}`)) })) }));
  await putShapes(v, shapes);
  return { info: { snapped: move.size, folded: drop.size } };
};
const straightenAll = (paths, skip) => {
  const counter = { n: 0 }, metas = [];
  let runs = 0, removed = 0;
  const shapes = paths.map((p) => ({ colour: p.colour, rings: p.rings.map((r) => { const o = straightRing(r, skip, counter, metas, p.colour); runs += o.runs; removed += o.removed; return o.ring; }) }));
  if (TUNE.follow && runs) follow(shapes, metas);
  const turned = TUNE.align ? alignAngles(shapes) : { turned: 0 };
  return { shapes, runs, removed, metas, turned };
};
// each straightened run is kept only if the gaps of 0.1 pt or more around it did not grow (two colours sharing an edge may
// straighten to slightly different lines); a few rounds, leaving out the runs that did
const straighten = async (v, early = false) => {
  const paths = await artPaths(v);
  if (early) {                                       // before the seams are closed: shape each colour alone, the seam steps follow
    const r = straightenAll(paths, new Set());
    if (!r.runs && !r.turned.turned) return { info: { runs: 0, removed: 0, left: 0 } };
    await putShapes(v, r.shapes);
    return { info: { runs: r.runs, removed: r.removed, left: 0, turned: r.turned.turned, slant: r.turned.slant } };
  }
  const before = bigGaps(paths.map((p) => ({ colour: p.colour, rings: p.rings })));
  const skip = new Set();
  let r = straightenAll(paths, skip);
  for (let round = 0; round < 12; round += 1) {
    const after = bigGaps(r.shapes);
    const inBox = (list, b) => list.filter((g) => g[0] >= b[0] && g[0] <= b[2] && g[1] >= b[1] && g[1] <= b[3]).length;
    const worse = r.metas.filter((m) => !skip.has(m.number) && inBox(after, m.box) > inBox(before, m.box));
    if (!worse.length && after.length <= before.length) break;
    if (!worse.length) { for (const m of r.metas) skip.add(m.number); r = straightenAll(paths, skip); break; }
    for (const m of worse) skip.add(m.number);
    r = straightenAll(paths, skip);
  }
  if (!r.runs || bigGaps(r.shapes).length > before.length) return { info: { runs: 0, removed: 0, left: skip.size } };
  await putShapes(v, r.shapes);
  return { info: { runs: r.runs, removed: r.removed, left: skip.size } };
};

// ---- overlap: the last step. Where two colours meet on one shared edge a renderer smooths each edge alone and a hairline of
// background can show; an artist overlaps the shapes so no shared edge is left. The side whose edge follows a straight line
// or a circular arc more closely is the master and is not touched; the other grows OVERLAP under it (the stack order puts it
// at the back), so the master's edge stays exact.
const OVERLAP = 0.1;
const lineDevJ = (pts) => {
  const [x1, y1] = pts[0], [x2, y2] = pts[pts.length - 1], L = Math.hypot(x2 - x1, y2 - y1);
  if (L < 1e-9) return 0;
  let m = 0;
  for (const [x, y] of pts) { const d = Math.abs((x2 - x1) * (y1 - y) - (x1 - x) * (y2 - y1)) / L; if (d > m) m = d; }
  return m;
};
const circle3J = (a, b, c) => {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return null;
  const ux = ((a[0] ** 2 + a[1] ** 2) * (b[1] - c[1]) + (b[0] ** 2 + b[1] ** 2) * (c[1] - a[1]) + (c[0] ** 2 + c[1] ** 2) * (a[1] - b[1])) / d;
  const uy = ((a[0] ** 2 + a[1] ** 2) * (c[0] - b[0]) + (b[0] ** 2 + b[1] ** 2) * (a[0] - c[0]) + (c[0] ** 2 + c[1] ** 2) * (b[0] - a[0])) / d;
  return { ux, uy, r: Math.hypot(a[0] - ux, a[1] - uy) };
};
const arcDevJ = (pts) => { const c = circle3J(pts[0], pts[pts.length >> 1], pts[pts.length - 1]); if (!c) return 1; let m = 0; for (const [x, y] of pts) m = Math.max(m, Math.abs(Math.hypot(x - c.ux, y - c.uy) - c.r)); return m; };
const arcFits = (pts, tol) => { const c = circle3J(pts[0], pts[pts.length >> 1], pts[pts.length - 1]); if (!c || c.r < 2 || c.r > 300) return false; return arcDevJ(pts) <= tol; };
const extentJ = (pts, s, fits) => { let best = Math.min(s + 3, pts.length - 1), e = best + 1; while (e < pts.length && fits(pts.slice(s, e + 1))) { best = e; e += 1; } return best; };
const segmentJ = (pts, tol) => {
  const out = [];
  let s = 0;
  while (s < pts.length - 1) {
    const el = extentJ(pts, s, (p) => lineDevJ(p) <= tol), ea = extentJ(pts, s, (p) => arcFits(p, tol));
    const nl = el - s + 1, na = ea - s + 1;
    if (na > 1.3 * nl && na >= 12) { out.push({ kind: 'arc', s, e: ea }); s = ea + 1; }
    else if (nl >= 8) { out.push({ kind: 'line', s, e: el }); s = el + 1; }
    else { out.push({ kind: 'free', s, e: s }); s += 1; }
  }
  return out;
};
const regularity = (runs) => {                      // how much of this edge follows a line or an arc, and how closely
  let total = 0, cov = 0, devSum = 0;
  for (const pts of runs) {
    total += pts.length;
    if (pts.length < 8) continue;
    for (const seg of segmentJ(pts, 0.1)) {
      if (seg.kind === 'free') continue;
      const sub = pts.slice(seg.s, seg.e + 1);
      cov += sub.length; devSum += (seg.kind === 'line' ? lineDevJ(sub) : arcDevJ(sub)) * sub.length;
    }
  }
  return { coverage: total ? cov / total : 0, dev: cov ? devSum / cov : 1 };
};
const makeObj = async (v, rings) => {
  const p = await run(v)('path.create', { anchors: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
  await setRings(v, p.id, rings);
  await run(v)('paint.setFill', { ids: [p.id], color: '#808080' });
  try { await run(v)('paint.setStroke', { ids: [p.id], none: true }); } catch { /* none */ }
  await run(v)('select.set', { ids: [p.id] });
  await run(v)('path.setFillRule', { rule: 'evenOdd' });         // a hole is a ring inside another, whichever way it runs
  await run(v)('select.none', {});
  return p.id;
};
export const overlap = async (v) => {
  const paths = await artPaths(v), shapes = shapesOf(paths);
  const colours = [...new Set(shapes.map((s) => s.h))];
  const grid = {};
  shapes.forEach((sh, k) => { grid[sh.h] = grid[sh.h] || new Grid(1); for (const q of sh.polys) for (let i = 0; i < q.length; i += 1) grid[sh.h].addSeg(q[i], q[(i + 1) % q.length], k); });
  const runs = new Map(), gapCount = new Map();
  shapes.forEach((S, a) => S.polys.forEach((q) => {
    const open = new Map();
    for (let i = 0; i < q.length; i += 1) {
      const p = q[i], before = q[(i + q.length - 1) % q.length], after = q[(i + 1) % q.length];
      let tx = after[0] - before[0], ty = after[1] - before[1]; const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
      for (const b of colours) {
        if (b === S.h) continue;
        const { d, dir, tag } = grid[b].near(p, R);
        if (d > R || tag === undefined || (dir && Math.abs(dir[0] * tx + dir[1] * ty) < 0.9)) continue;
        const key = `${a}|${tag}`;
        let cur = open.get(tag);
        if (!cur || i - cur.last > 2) { cur = { run: [], last: i }; open.set(tag, cur); (runs.get(key) || runs.set(key, []).get(key)).push(cur.run); }
        cur.run.push(p); cur.last = i;
        gapCount.set(key, (gapCount.get(key) || 0) + 1);
      }
    }
  }));
  const info = { pairs: 0, overlapped: 0, skipped: 0 };
  const plan = new Map();                           // the shape that grows -> the shapes it grows under
  const seen = new Set();
  for (const key of runs.keys()) {
    const [a, t] = key.split('|').map(Number);
    const pk = a < t ? `${a}|${t}` : `${t}|${a}`;
    if (seen.has(pk)) continue; seen.add(pk);
    if ((gapCount.get(`${a}|${t}`) || 0) + (gapCount.get(`${t}|${a}`) || 0) < 8) continue;
    const ra = regularity(runs.get(`${a}|${t}`) || []), rb = regularity(runs.get(`${t}|${a}`) || []);
    let master;
    if (Math.abs(ra.coverage - rb.coverage) >= 0.05) master = ra.coverage > rb.coverage ? a : t;
    else if (Math.abs(ra.dev - rb.dev) >= 0.01) master = ra.dev < rb.dev ? a : t;
    else master = shapes[a].anchors <= shapes[t].anchors ? a : t;       // equally regular: the cleaner outline (fewer points) stays
    const other = master === a ? t : a;
    info.pairs += 1;
    (plan.get(other) || plan.set(other, []).get(other)).push(master);
  }
  const art = await layerNamed(v, 'art');
  const made = new Map();
  for (const [other, masters] of plan) {
    const O = shapes[other];
    try {
      let cur = await makeObj(v, O.idx.map((i) => paths[O.pi].rings[i]));
      const original = await makeObj(v, O.idx.map((i) => paths[O.pi].rings[i]));
      for (const master of masters) {
        const M = shapes[master];
        const m = await makeObj(v, M.idx.map((i) => paths[M.pi].rings[i]));
        const ga = await grownCopy(v, original, OVERLAP), gb = await grownCopy(v, m, OVERLAP);
        const zone = await op(v, 'intersect', [ga, gb]);
        await run(v)('edit.clear', { ids: [m] });
        cur = await op(v, 'unite', [cur, zone]);
      }
      await run(v)('edit.clear', { ids: [original] });
      made.set(other, await paintLike(v, [cur], O.h));
      info.overlapped += 1;
    } catch (e) { info.skipped += 1; }
  }
  // the grown shapes replace the originals, at the back of the art so every master stays on top
  const gone = new Map();
  for (const other of made.keys()) { const O = shapes[other]; if (!gone.has(O.pi)) gone.set(O.pi, new Set()); for (const i of O.idx) gone.get(O.pi).add(i); }
  for (const [pi, set] of gone) {
    const keep = paths[pi].rings.filter((_, i) => !set.has(i));
    if (!keep.length) await run(v)('edit.clear', { ids: [paths[pi].id] }); else await setRings(v, paths[pi].id, keep);
  }
  const ids = [...made.values()].flat();
  if (ids.length) { await run(v)('select.set', { ids }); await run(v)('object.arrange.sendToBack', {}); await run(v)('select.none', {}); }
  await run(v)('layer.setCurrent', { id: art.id });
  return { info };
};

export const BIG = 0.1;
// For art where shapes overlap: an edge point near another colour that nothing at all covers (paper shows). A point is covered
// when it is inside any ONE shape; overlapping shapes of one colour do not cancel each other out.
export const uncoveredBig = (shapes) => {
  const paths = shapes.map((s) => ({ colour: s.colour, rings: s.rings }));
  const g = byColour(paths), colours = Object.keys(g), out = [];
  const each = paths.map((p) => p.rings.map((r) => { const q = polyOf(r, STEP); q.bbox = bbox(q); return q; }));
  for (const a of colours) for (const poly of g[a].polys) {
    for (let i = 0; i < poly.length; i += 1) {
      const p = poly[i], before = poly[(i + poly.length - 1) % poly.length], after = poly[(i + 1) % poly.length];
      let tx = after[0] - before[0], ty = after[1] - before[1]; const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
      for (const b of colours) {
        if (b === a) continue;
        const { d, dir, q } = g[b].grid.near(p, R);
        if (d > R || d <= SAME || (dir && Math.abs(dir[0] * tx + dir[1] * ty) < 0.9)) continue;
        if (d < BIG) continue;
        const mid = q ? [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2] : p;
        if (each.some((polys) => inside(polys, mid))) continue;
        out.push([p[0], p[1], d]);
      }
    }
  }
  return out;
};
                            // a seam is worth showing from this size (points)
const TOO_MANY = { paths: 400, anchors: 6000 };    // a drawing traced into this many shapes is left alone (the steps take minutes)
export const bigGaps = (shapes) => gapPoints(shapes.map((s) => ({ colour: s.colour, rings: s.rings }))).filter((g) => g[2] >= BIG);
const countPoints = (shapes) => shapes.reduce((n, p) => n + p.rings.reduce((m, r) => m + r.anchors.length, 0), 0);

// -> { steps: [{ name, big: [before, after], points: [before, after], undone, why }], open: [[x, y, gap]], skipped: '' }
// How much of each colour there is: area (a ring inside another of the same shape is a hole) and edge length. A step that loses or
// gains a colour's area beyond what moving its edges by a fraction of a point could (6% plus 0.6 pt along its edge) did damage: it is
// undone, whatever the gap count says.
const areaOfShapes = (shapes) => {
  const by = {};
  for (const sh of shapes) {
    const h = hex(sh.colour), rs = sh.rings.map((r) => polyOf(r, 1));
    rs.forEach((q, i) => {
      let a = 0, len = 0;
      for (let k = 0; k < q.length; k += 1) { const u = q[k], w = q[(k + 1) % q.length]; a += u[0] * w[1] - w[0] * u[1]; len += Math.hypot(w[0] - u[0], w[1] - u[1]); }
      a = Math.abs(a / 2);
      let depth = 0;
      for (let j = 0; j < rs.length; j += 1) if (j !== i && inside([rs[j]], q[0])) depth += 1;
      by[h] = by[h] || { area: 0, len: 0 };
      by[h].area += depth % 2 ? -a : a; by[h].len += len;
    });
  }
  return by;
};
const lostColour = (before, after) => {
  const a = areaOfShapes(before), b = areaOfShapes(after);
  for (const h of Object.keys(a)) {
    const was = a[h].area, now = b[h] ? b[h].area : 0, allow = 0.06 * Math.abs(was) + 0.6 * a[h].len;
    if (Math.abs(was - now) > allow) return `${h} area ${Math.round(was)} -> ${Math.round(now)} pt2`;
  }
  return '';
};
// What shows on top at sample points over the art: the last shape (in stack order) that covers the point. A step that changes
// this at more than 1% of the points changed what the art looks like (a colour painted over another), whatever else it did.
const topColours = (shapes) => {
  const polys = shapes.map((sh) => { const rs = sh.rings.map((r) => { const q = polyOf(r, 1); q.bbox = bbox(q); return q; }); return { h: hex(sh.colour), rs }; });
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const p of polys) for (const q of p.rs) { x0 = Math.min(x0, q.bbox[0]); y0 = Math.min(y0, q.bbox[1]); x1 = Math.max(x1, q.bbox[2]); y1 = Math.max(y1, q.bbox[3]); }
  const N = 70, out = [];
  for (let i = 0; i < N; i += 1) for (let j = 0; j < N; j += 1) {
    const pt = [x0 + ((i + 0.5) / N) * (x1 - x0), y0 + ((j + 0.5) / N) * (y1 - y0)];
    let top = '';
    for (let k = polys.length - 1; k >= 0; k -= 1) if (inside(polys[k].rs, pt) % 2 === 1) { top = polys[k].h; break; }
    out.push(top);
  }
  return out;
};
const looksDifferent = (before, after) => {
  const a = topColours(before), b = topColours(after);
  let diff = 0; for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) diff += 1;
  return diff / a.length > 0.01 ? `${(100 * diff / a.length).toFixed(1)}% of the art shows a different colour` : '';
};
// ---- the picture judge. When the art was traced from a picture, every pass is held against that picture: the shapes are drawn
// at the picture's pixels and compared with it, and a pass that moves them away from it is undone (or, for a step that works
// shape by shape, put back on the shapes it made worse). What is measured is the mean distance between the edges of the shapes
// and the edges of the picture: the area where they disagree divided by the length of the edges.
const PIC_MAX = 1800;                 // longest side of the picture as compared (pixels)
const PIC_ALLOW = 0.004;              // a pass may add this much (points) to the mean edge distance of the whole art
const LOCAL_STEPS = new Set(['straighten near-straight edges', 'smooth edges into curves', 'smooth again', 'sharpen blunt tips']);
const loadJudge = async (picture, shapes0) => {
  try {
    const img = new Image();
    img.src = `data:image/png;base64,${picture.png}`;
    await img.decode();
    const k = Math.min(1, PIC_MAX / Math.max(img.naturalWidth, img.naturalHeight));
    const W = Math.max(1, Math.round(img.naturalWidth * k)), H = Math.max(1, Math.round(img.naturalHeight * k));
    const make = () => { const cv = document.createElement('canvas'); cv.width = W; cv.height = H; return cv; };
    const cv = make(), g = cv.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, W, H);
    const px = g.getImageData(0, 0, W, H).data;
    // The art is moved after the picture is placed, so the picture is laid on the shapes by their own box. That is only done when
    // the two are the same size (the trace covers the picture); if not, there is nothing safe to compare.
    const sb = bbox(shapes0.flatMap((sh) => sh.rings.flatMap((r) => r.anchors.map((a) => a.p))));
    if (Math.abs((sb[2] - sb[0]) / picture.bounds.width - 1) > 0.03 || Math.abs((sb[3] - sb[1]) / picture.bounds.height - 1) > 0.03) return null;
    const b = { x: sb[0], y: sb[1], width: sb[2] - sb[0], height: sb[3] - sb[1] }, sx = W / b.width, sy = H / b.height;
    const palette = [...new Set(shapes0.map((sh) => hex(sh.colour)))].map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
    if (!palette.length) return null;
    const nearest = (r, gg, bb) => { let best = 0, bd = Infinity; for (let i = 0; i < palette.length; i += 1) { const d = (palette[i][0] - r) ** 2 + (palette[i][1] - gg) ** 2 + (palette[i][2] - bb) ** 2; if (d < bd) { bd = d; best = i; } } return best; };
    const label = new Int16Array(W * H);
    for (let i = 0; i < W * H; i += 1) label[i] = px[4 * i + 3] < 128 ? -1 : nearest(px[4 * i], px[4 * i + 1], px[4 * i + 2]);
    const ptArea = 1 / (sx * sy);
    if (typeof window !== 'undefined') { const counts = {}; for (let i = 0; i < W * H; i += 1) counts[label[i]] = (counts[label[i]] || 0) + 1; window.__judgeInfo = { W, H, bounds: b, palette, counts, shapesBox: bbox(shapes0.flatMap((sh) => sh.rings.flatMap((r) => r.anchors.map((a) => a.p)))) }; }
    const raster = (shapes) => {
      const c2 = make(), q = c2.getContext('2d', { willReadFrequently: true });
      let perimeter = 0;
      for (const sh of shapes) {
        q.beginPath();
        for (const r of sh.rings) {
          const pts = polyOf(r, 0.5);
          pts.forEach((pt, i) => { const X = (pt[0] - b.x) * sx, Y = (pt[1] - b.y) * sy; if (i) q.lineTo(X, Y); else q.moveTo(X, Y); if (i) perimeter += Math.hypot(pt[0] - pts[i - 1][0], pt[1] - pts[i - 1][1]); });
          q.closePath();
        }
        q.fillStyle = hex(sh.colour); q.fill('evenodd');
      }
      const d = q.getImageData(0, 0, W, H).data, lab = new Int16Array(W * H);
      for (let i = 0; i < W * H; i += 1) lab[i] = d[4 * i + 3] < 128 ? -1 : nearest(d[4 * i], d[4 * i + 1], d[4 * i + 2]);
      return { lab, perimeter, ...compare(lab) };
    };
    // the picture and the shapes agree best at some small shift (the art is moved after the picture is placed, and traced
    // pixels are not the picture's): found once, on the shapes as traced, and used for every pass
    let shift = [0, 0];
    const compare = (lab) => {
      const diff = new Uint8Array(W * H); let mis = 0;
      const [ox, oy] = shift;
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
        const xx = x + ox, yy = y + oy, v = xx < 0 || yy < 0 || xx >= W || yy >= H ? -1 : lab[yy * W + xx];
        if (v !== label[y * W + x]) { diff[y * W + x] = 1; mis += 1; }
      }
      return { diff, mis };
    };
    const align = (lab) => {
      const err = (ox, oy, stride) => { let n = 0; for (let y = 0; y < H; y += stride) for (let x = 0; x < W; x += stride) { const xx = x + ox, yy = y + oy, v = xx < 0 || yy < 0 || xx >= W || yy >= H ? -1 : lab[yy * W + xx]; if (v !== label[y * W + x]) n += 1; } return n; };
      let best = [0, 0], be = Infinity;
      for (let oy = -120; oy <= 120; oy += 8) for (let ox = -120; ox <= 120; ox += 8) { const e = err(ox, oy, 8); if (e < be) { be = e; best = [ox, oy]; } }
      for (let oy = best[1] - 8; oy <= best[1] + 8; oy += 1) for (let ox = best[0] - 8; ox <= best[0] + 8; ox += 1) { const e = err(ox, oy, 3); if (e < be) { be = e; best = [ox, oy]; } }
      return best;
    };
    const offset = (r) => (r.perimeter ? (r.mis * ptArea) / r.perimeter : 0);
    // the mismatching pixels inside a box (points)
    const inBox = (r, box) => {
      const x0 = Math.max(0, Math.floor((box[0] - b.x) * sx)), x1 = Math.min(W - 1, Math.ceil((box[2] - b.x) * sx)), y0 = Math.max(0, Math.floor((box[1] - b.y) * sy)), y1 = Math.min(H - 1, Math.ceil((box[3] - b.y) * sy));
      let n = 0; for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) n += r.diff[y * W + x];
      return n;
    };
    const first = raster(shapes0);
    shift = align(first.lab);
    if (typeof window !== 'undefined') window.__judgeShift = shift;
    return { raster, offset, inBox };
  } catch { return null; }                          // no picture to judge by: the other checks stand
};
const boxOfPath = (sh) => { const pts = sh.rings.flatMap((r) => r.anchors.map((a) => a.p)); const bx = bbox(pts); return [bx[0] - 1, bx[1] - 1, bx[2] + 1, bx[3] + 1]; };
export const closeSeams = async (v, { force = false, die = null, picture = null } = {}) => {
  const paths = await artPaths(v);
  const anchors = countPoints(paths);
  if (!force && (paths.length > TOO_MANY.paths || anchors > TOO_MANY.anchors)) return { steps: [], open: [], skipped: `The art was traced into ${paths.length} shapes, too many to close the gaps between colours.` };
  const first = paths.length;
  const beforeShapes = shapesOf(paths);
  // an original of each colour, to paint the shapes the steps make
  const palette = await stash(v);
  SOURCES = {};
  for (const p of pathsUnder(await nodeOf(v, palette))) { const h = hex(p.colour); if (!SOURCES[h]) SOURCES[h] = p.id; }
  const snapshotOf = async () => (await artPaths(v)).map((p) => ({ colour: p.colour, rings: p.rings }));
  const steps = [];
  const judge = picture ? await loadJudge(picture, await snapshotOf()) : null;
  let held = judge ? judge.raster(await snapshotOf()) : null;       // how the art stands against the picture now
  try {
    const keepOrUndo = async (name, fn, count = (x) => bigGaps(x).length) => {
      const tmp = await stash(v);
      const was = await snapshotOf();
      const b0 = count(was), p0 = countPoints(was), t0 = Date.now();
      let out = null;
      try { out = await fn(); } catch (e) { out = { error: String(e.message || e).slice(0, 120) }; }
      const after = await snapshotOf();
      const b1 = count(after), p1 = countPoints(after);
      let lost = lostColour(was, after) || looksDifferent(was, after);
      let bad = (out && out.error) || b1 > b0 || lost;
      // held against the picture: the whole pass, and then shape by shape for a step that works on each shape alone
      let pic = null, putBack = 0, now = held;
      if (judge && !bad) {
        now = judge.raster(after);
        pic = [judge.offset(held), judge.offset(now)];
        if (pic[1] > pic[0] + PIC_ALLOW) { bad = true; lost = `it moved the art ${(pic[1] - pic[0]).toFixed(3)} pt further from the picture`; }
        else if (LOCAL_STEPS.has(name) && was.length === after.length) {
          const now2 = await artPaths(v);
          for (let i = 0; i < after.length; i += 1) {
            const box = boxOfPath(was[i]).map((x, j) => (j < 2 ? Math.min(x, boxOfPath(after[i])[j]) : Math.max(x, boxOfPath(after[i])[j])));
            const mb = judge.inBox(held, box), ma = judge.inBox(now, box);
            if (ma > mb * 1.15 + 8 && now2[i] && JSON.stringify(was[i].rings) !== JSON.stringify(after[i].rings)) { await setRings(v, now2[i].id, was[i].rings); putBack += 1; }
          }
          if (putBack) {
            const fixed = await snapshotOf();
            if (bigGaps(fixed).length > b0) bad = true;
            else { now = judge.raster(fixed); pic = [pic[0], judge.offset(now)]; }
          }
        }
      }
      await unstash(v, tmp, bad);
      if (bad) steps.push({ name, big: [b0, b0], after: b1, colours: lost ? Object.fromEntries(Object.entries(areaOfShapes(after)).map(([h, a]) => [h, Math.round(a.area)])) : undefined, points: [p0, p0], undone: true, why: out && out.error ? out.error : lost ? `a colour changed too much (${lost})` : 'more gaps of 0.1 pt or more', ms: Date.now() - t0 });
      else { if (judge) held = now; steps.push({ name, big: [b0, b1], points: [p0, p1], undone: false, info: out && out.info, ...(pic ? { picture: pic.map((x) => +x.toFixed(4)), putBack } : {}), ms: Date.now() - t0 }); }
    };
    // the artist's order: shape each colour's own outline first, then make the colours meet
    if (die) await keepOrUndo('border follows the die line', () => dieBorder(v, die), () => 0);
    await keepOrUndo('straighten near-straight edges', () => straighten(v, true), () => 0);
    // gentle curves are redrawn as a few smooth anchors BEFORE the colours are joined (the join closes any gap this opens)
    if (TUNE.smoothPre) await keepOrUndo('smooth edges into curves', async () => {
      const now = await artPaths(v);
      await run(v)('select.set', { ids: now.map((p) => p.id) });
      await run(v)('object.path.simplify', { tolerance: TUNE.smoothPre, cornerAngle: 30, wholePaths: true });
      await run(v)('select.none');
      return { info: { tolerance: TUNE.smoothPre } };
    }, (x) => x.length);                          // undone when it splits or adds shapes (a compound's holes would fill)
    await keepOrUndo('snap edge to edge', () => snap(v, { rule: 'dark' }));
    // the knock-out is the heavy step: it runs only when the snap left gaps of 0.1 pt or more
    if (bigGaps(await snapshotOf()).length) await keepOrUndo('underlap and knock out', () => knockOut(v, { rule: 'dark', reach: 0.5, tidy: false }));
    else steps.push({ name: 'underlap and knock out', big: [0, 0], points: [0, 0], undone: false, skippedBecause: 'nothing left to close' });
    await keepOrUndo('remove fragments', async () => {
      const now = await artPaths(v), shapes = shapesOf(now);
      const known = (sh) => beforeShapes.some((o) => o.h === sh.h && Math.abs(o.area - sh.area) <= 0.2 * Math.max(o.area, 0.01) + 0.05 && Math.abs(o.polys[0].bbox[0] - sh.polys[0].bbox[0]) < 1.5 && Math.abs(o.polys[0].bbox[1] - sh.polys[0].bbox[1]) < 1.5);
      const gone = new Map();
      for (const sh of shapes) if (sh.area < 1 && !known(sh)) { if (!gone.has(sh.pi)) gone.set(sh.pi, new Set()); for (const i of sh.idx) gone.get(sh.pi).add(i); }
      let n = 0;
      for (const [pi, set] of gone) { const keep = now[pi].rings.filter((_, i) => !set.has(i)); n += set.size; if (!keep.length) await run(v)('edit.clear', { ids: [now[pi].id] }); else await setRings(v, now[pi].id, keep); }
      return { info: { removed: n } };
    });
    await keepOrUndo('smooth again', async () => {
      const was = await snapshotOf(), b0 = bigGaps(was).length;
      for (const tol of [0.03, 0.015, 0.007]) {        // the largest tolerance that opens no seam
        const tmp = await stash(v);
        const now = await artPaths(v);
        await run(v)('select.set', { ids: now.map((p) => p.id) });
        await run(v)('object.path.simplify', { tolerance: tol, cornerAngle: 30, wholePaths: true });
        await run(v)('select.none');
        const nowS = await snapshotOf();
        const ok = bigGaps(nowS).length <= b0 && (!judge || judge.offset(judge.raster(nowS)) <= judge.offset(held) + PIC_ALLOW);   // and no further from the picture
        await unstash(v, tmp, !ok);
        if (ok) return { info: { tolerance: tol } };
      }
      return { info: { tolerance: null } };
    });
    await keepOrUndo('sharpen blunt tips', () => sharpen(v), () => 0);      // last of the shaping: the smoothing re-curves the edges into a tip
    await keepOrUndo('snap sharp corners onto the darker colour', () => snapCorners(v), (x) => uncoveredBig(x).length);
    await keepOrUndo('overlap edges', () => overlap(v), (x) => uncoveredBig(x).length);
    // the steps above turn a small round dot into a polygon on the darker colour's edge and fit it back down with a corner left in it
    // (a flat spot): a dot that is still within 0.15 pt of a circle is refitted as a true circle (no gap count: it keeps its size and place)
    await keepOrUndo('refit small round dots', async () => ({ info: { dots: (await refitDots(v, (await artPaths(v)).map((p) => p.id))).dots } }), () => 0);
  } finally {
    await unstash(v, palette, false);
    SOURCES = {};
  }
  const open = uncoveredBig(await snapshotOf0(v)).map((g) => [g[0], g[1], g[2]]);
  const changed = steps.some((s) => !s.undone && (s.big[0] !== s.big[1] || s.points[0] !== s.points[1]));
  return { steps, open, changed, startedWith: first };
};
const snapshotOf0 = async (v) => (await artPaths(v)).map((p) => ({ colour: p.colour, rings: p.rings }));

// The stage as the proof build runs it: the art before and after is kept so the stage can be undone, the change is listed in the
// panel, and the places still open are listed too and ringed on a layer of their own. -> a note for the artist, or ''
// the die line of the proof: the biggest closed outline on the "die cut" layer, as points (null when there is none)
const dieOf = async (v) => {
  try {
    const layer = await layerNamed(v, 'die cut');
    if (!layer) return null;
    let best = null;
    for (const p of pathsUnder(await nodeOf(v, layer.id))) for (const r of p.rings) {
      if (!r.closed || r.anchors.length < 8) continue;
      const q = polyOf(r, 0.5), xs = q.map((a) => a[0]), ys = q.map((a) => a[1]);
      const area = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
      if (!best || area > best.area) best = { area, q };
    }
    return best ? best.q : null;
  } catch { return null; }
};
export const closeSeamsRecorded = async (v, picture = null) => {
  await keepArt(v, 'keep: seams before');
  const r = await closeSeams(v, { die: await dieOf(v), picture });
  if (typeof window !== 'undefined') { window.__seamSteps = r.steps; window.__seamOpen = r.open; }         // for checking a run from the console
  if (r.skipped) { await dropKept(v, 'keep: seams before'); return r.skipped; }
  if (!r.changed) await dropKept(v, 'keep: seams before');
  else {
    await keepArt(v, 'keep: seams after');
    const first = r.steps.find((s) => !s.undone && s.big[0] !== s.big[1]) || r.steps[0];
    const was = r.steps[0].big[0], now = r.open.length;
    const removed = r.steps.filter((s) => s.name === 'remove fragments').reduce((n, s) => n + ((s.info && s.info.removed) || 0), 0);
    const straightened = r.steps.filter((s) => !s.undone && s.info && s.info.runs).reduce((n, s) => n + s.info.runs, 0);
    const overlapped = r.steps.filter((s) => !s.undone && s.info && s.info.overlapped).reduce((n, s) => n + s.info.overlapped, 0);
    const words = `Colours made to meet along their edges: ${was.toLocaleString()} gap points of 0.1 pt (.0014 in) or more closed${now ? `, ${now} left to check` : ''}${removed ? `; ${removed} fragment${removed > 1 ? 's' : ''} taken out` : ''}${straightened ? `; ${straightened} wavy edge${straightened > 1 ? 's' : ''} made straight` : ''}${overlapped ? `; ${overlapped} shape${overlapped > 1 ? 's' : ''} overlapped by ${OVERLAP} pt under the cleaner edge` : ''}`;
    await record(v, 'seams', words, [{ name: JSON.stringify({ steps: r.steps.map((s) => ({ name: s.name, big: s.big, points: s.points, undone: s.undone, picture: s.picture, putBack: s.putBack, why: s.why })) }) }]);
    void first;
  }
  if (r.open.length) {
    // places still open, grouped to cells 6 pt across
    const cells = new Map();
    for (const [x, y, gap] of r.open) { const k = `${Math.floor(x / 6)},${Math.floor(y / 6)}`; const c = cells.get(k) || cells.set(k, { x, y, gap, n: 0 }).get(k); c.n += 1; c.gap = Math.max(c.gap, gap); }
    const spots = [...cells.values()].sort((a, b) => b.gap - a.gap).slice(0, 60);
    const worst = Math.max(...spots.map((c) => c.gap));
    await record(v, 'seams-open', `${spots.length} place${spots.length > 1 ? 's' : ''} where two colours do not quite meet (the worst ${(worst / 72).toFixed(4)} in); look at them`,
      spots.map((c) => ({ name: JSON.stringify({ x: +c.x.toFixed(2), y: +c.y.toFixed(2), gap: +c.gap.toFixed(3) }) })));
    return `${spots.length} place${spots.length > 1 ? 's are' : ' is'} still open between colours (0.1 pt or more); see the clean-up list.`;
  }
  return '';
};
