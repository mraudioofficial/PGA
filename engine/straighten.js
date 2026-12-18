// Straighten stair-step edges. A picture traced from pixels (or a 1-bit stencil turned into shapes) leaves an edge that is
// really a straight line as a staircase of tiny steps. This finds every run of straight segments whose points all lie within
// TOL of the line between the run's two ends and makes it one straight line. Corners that stand out by more than TOL stay, and
// curved segments (anything with handles) are never touched.
// Used on what the artist has selected (right-click menu); nothing here runs by itself.
import { nodeOf, pathsUnder, setRings, rgbOf } from './tidy.js';

export const TOL = 0.3;        // points: how far a stair step may stand from the line it belongs to
const MIN_RUN = 5;             // a run of fewer anchors is not a staircase

const farthest = (pts, i0, i1) => {                 // the point between i0 and i1 farthest from the line i0-i1
  const [ax, ay] = pts[i0], [bx, by] = pts[i1];
  const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
  let best = -1, at = -1;
  for (let i = i0 + 1; i < i1; i += 1) {
    const d = len ? Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / len : Math.hypot(pts[i][0] - ax, pts[i][1] - ay);
    if (d > best) { best = d; at = i; }
  }
  return { d: best, at };
};
// Ramer-Douglas-Peucker without recursion: the indices of the points that stay.
const keepIndices = (pts, tol) => {
  const keep = new Set([0, pts.length - 1]);
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i0, i1] = stack.pop();
    if (i1 - i0 < 2) continue;
    const { d, at } = farthest(pts, i0, i1);
    if (d > tol && at > 0) { keep.add(at); stack.push([i0, at], [at, i1]); }
  }
  return keep;
};

const turn = (a, b, c) => {                          // how sharply the path turns at b, in degrees
  const x1 = b[0] - a[0], y1 = b[1] - a[1], x2 = c[0] - b[0], y2 = c[1] - b[1];
  const l = Math.hypot(x1, y1) * Math.hypot(x2, y2);
  return l ? Math.acos(Math.max(-1, Math.min(1, (x1 * x2 + y1 * y2) / l))) * 180 / Math.PI : 0;
};

// A spur: a sharp point (under SPUR_ANGLE) whose two sides are both short (under SPUR_LEN), like the needle a tile joint leaves.
// Its point is dropped, so the neighbours join. A real tip has long sides, so it is kept.
const SPUR_ANGLE = 45, SPUR_LEN = 1.2;
const despur = (anchors, closed) => {
  const A = anchors.slice();
  let removed = 0, again = true;
  while (again && A.length > 3) {
    again = false;
    for (let i = 0; i < A.length && A.length > 3; i += 1) {
      if (!closed && (i === 0 || i === A.length - 1)) continue;
      const prev = A[(i + A.length - 1) % A.length], p = A[i], next = A[(i + 1) % A.length];
      if (p.in || p.out || prev.out || next.in) continue;
      const l1 = Math.hypot(next.p[0] - p.p[0], next.p[1] - p.p[1]), l2 = Math.hypot(prev.p[0] - p.p[0], prev.p[1] - p.p[1]);
      if (l1 < 1e-9 || l2 < 1e-9 || l1 > SPUR_LEN || l2 > SPUR_LEN) continue;
      const c = ((next.p[0] - p.p[0]) * (prev.p[0] - p.p[0]) + (next.p[1] - p.p[1]) * (prev.p[1] - p.p[1])) / (l1 * l2);
      if (Math.acos(Math.max(-1, Math.min(1, c))) * 180 / Math.PI >= SPUR_ANGLE) continue;
      A.splice(i, 1); removed += 1; again = true; i -= 1;
    }
  }
  return { anchors: A, removed };
};

// A bump on a straight edge: a halftone dot that runs into the edge it sits beside leaves half a dot sticking out. When the edge
// is one straight line before it and the same line after it, and what leaves the line is short and low, the line is carried across.
const BUMP = { long: 1.5, across: 3.5, high: 1.2, off: 0.3, angle: 5, points: 10 };
const debump = (anchors) => {
  const A = anchors.slice();
  let removed = 0;
  const plain = (a, b) => !a.out && !b.in;
  const len = (a, b) => Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1]);
  for (let i = 0; i < A.length && A.length > 4; i += 1) {
    const n = A.length, at = (k) => A[((k % n) + n) % n];
    const s = at(i - 1), a = at(i);                         // the long edge s -> a arrives at the bump
    const l1 = len(s, a);
    if (l1 < BUMP.long || !plain(s, a)) continue;
    const ux = (a.p[0] - s.p[0]) / l1, uy = (a.p[1] - s.p[1]) / l1;
    const off = (q) => Math.abs((q.p[0] - s.p[0]) * uy - (q.p[1] - s.p[1]) * ux);
    for (let k = 1; k <= BUMP.points && k < n - 3; k += 1) {
      const b = at(i + k), e = at(i + k + 1);               // the long edge b -> e leaves it
      if (len(a, b) > BUMP.across) break;
      const l2 = len(b, e);
      if (l2 < BUMP.long || !plain(b, e) || off(b) > BUMP.off || off(e) > BUMP.off) continue;
      if ((ux * (e.p[0] - b.p[0]) + uy * (e.p[1] - b.p[1])) / l2 < Math.cos(BUMP.angle * Math.PI / 180)) continue;
      let ok = true;
      for (let m = 0; m <= k; m += 1) { const q = at(i + m); if (q.in || q.out || off(q) > BUMP.high) { ok = false; break; } }
      if (!ok) continue;
      const drop = new Set(Array.from({ length: k + 1 }, (_, m) => (i + m) % n));
      for (let j = n - 1; j >= 0; j -= 1) if (drop.has(j)) A.splice(j, 1);
      removed += drop.size;
      break;
    }
  }
  return { anchors: A, removed };
};

// One ring -> { ring, removed }: the anchors of each run of straight segments that lie on the run's line are dropped.
export const straightenRing = (ring, tol = TOL) => {
  const A = ring.anchors, n = A.length, closed = ring.closed !== false;
  if (n < MIN_RUN) return { ring, removed: 0 };
  const straight = (a, b) => !a.out && !b.in;        // the segment from a to b has no handles
  // where the walk begins: a closed ring starts at an anchor a curve touches, or else at its sharpest corner, so a straight line
  // is not cut at an arbitrary point
  let start = 0;
  if (closed) {
    const touch = A.findIndex((a) => a.in || a.out);
    if (touch >= 0) start = touch;
    else { let best = -1; for (let i = 0; i < n; i += 1) { const t = turn(A[(i + n - 1) % n].p, A[i].p, A[(i + 1) % n].p); if (t > best) { best = t; start = i; } } }
  }
  const S = Array.from({ length: n }, (_, k) => A[(start + k) % n]);
  if (closed) S.push(S[0]);                          // back round to where it began
  const out = [];
  let removed = 0, run = [0];
  const flush = () => {
    if (run.length >= MIN_RUN) {
      const kept = keepIndices(run.map((m) => S[m].p), tol);
      run.forEach((m, k) => { if (kept.has(k)) out.push(m); else removed += 1; });
    } else out.push(...run);
    run = [];
  };
  for (let m = 0; m < S.length - 1; m += 1) {
    if (straight(S[m], S[m + 1])) run.push(m + 1);
    else { flush(); run = [m + 1]; }
  }
  flush();
  const last = S.length - 1;
  const idx = closed && out[out.length - 1] === last ? out.slice(0, -1) : out;   // the copy of the first anchor is not a point of its own
  if (closed && out[out.length - 1] === last && !out.includes(0)) return { ring, removed: 0 };
  let result = idx.map((m) => S[m]);
  const sp = result.length >= 4 ? despur(result, closed) : { anchors: result, removed: 0 };
  if (sp.removed) { result = sp.anchors; removed += sp.removed; }
  if (closed && result.length > 4) { const bp = debump(result); if (bp.removed) { result = bp.anchors; removed += bp.removed; } }
  if (removed <= 0 || result.length < 3) return { ring, removed: 0 };
  return { ring: { ...ring, anchors: result }, removed };
};

// What a selection could lose, without changing anything: { paths, anchors } where anchors is how many points would go.
export const findStairs = async (v, ids, tol = TOL) => {
  let paths = 0, anchors = 0;
  for (const id of ids) {
    for (const p of pathsUnder(await nodeOf(v, id))) {
      const r = p.rings.map((g) => straightenRing(g, tol));
      const n = r.reduce((s, x) => s + x.removed, 0);
      if (n) { paths += 1; anchors += n; }
    }
  }
  return { paths, anchors };
};

// Straighten the selected shapes. -> { paths, anchors }. Each shape is one history step in the editor, so Undo takes it back.
export const straightenSelection = async (v, ids, tol = TOL) => {
  let paths = 0, anchors = 0;
  for (const id of ids) {
    for (const p of pathsUnder(await nodeOf(v, id))) {
      const r = p.rings.map((g) => straightenRing(g, tol));
      const n = r.reduce((s, x) => s + x.removed, 0);
      if (!n) continue;
      await setRings(v, p.id, r.map((x) => x.ring));
      paths += 1; anchors += n;
    }
  }
  return { paths, anchors };
};

// ---- small blobs into round dots ----------------------------------------------------------------------------------------------
// A dot pattern traced from pixels comes out as a field of little irregular shapes. A ring that is small and nearly round (about as
// wide as it is tall, and filling most of the circle its size would make) is replaced by a true circle with the same centre and the
// same area. Anything bigger, long, or not round is left alone.
export const DOT_MAX = 6;          // points: the longest side of a ring that can be a dot
const TINY = 0.8;
const KAPPA = 0.5522847498;
const flatten = (ring) => {                         // the ring as a polygon: curves sampled
  const A = ring.anchors, out = [];
  for (let i = 0; i < A.length; i += 1) {
    const a = A[i], b = A[(i + 1) % A.length];
    if (!a.out && !b.in) { out.push(a.p); continue; }
    const p1 = a.out || a.p, p2 = b.in || b.p;
    for (let k = 0; k < 8; k += 1) { const t = k / 8, u = 1 - t; out.push([u * u * u * a.p[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * b.p[0], u * u * u * a.p[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * b.p[1]]); }
  }
  return out;
};
const asDot = (ring) => {
  if (ring.closed === false || ring.anchors.length < 3) return null;
  const smooth4 = ring.anchors.length === 4 && ring.anchors.every((a) => a.in && a.out);     // looks like a round dot: is it one?
  const P = flatten(ring);
  let a2 = 0, cx = 0, cy = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < P.length; i += 1) {
    const [x, y] = P[i], [u, w] = P[(i + 1) % P.length], c = x * w - u * y;
    a2 += c; cx += (x + u) * c; cy += (y + w) * c;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const area = Math.abs(a2) / 2, bw = x1 - x0, bh = y1 - y0;
  if (!area || !(bw > 0) || !(bh > 0) || Math.max(bw, bh) > DOT_MAX) return null;
  // the smallest dots of a fading screen are a pixel or two, often twice as long as wide: they are dots all the same
  const tiny = Math.max(bw, bh) <= TINY;
  const aspect = Math.min(bw, bh) / Math.max(bw, bh);
  const round = aspect >= (tiny ? 0.35 : 0.6) && area / (Math.PI * (Math.max(bw, bh) / 2) ** 2) >= (tiny ? 0.25 : 0.5);
  // a dot with a tail (the trace touched a neighbour's edge) is too long for the test above, but its area is still that of a circle as wide as it is tall
  const rb = Math.min(bw, bh) / 2, cl = area / (Math.PI * rb ** 2);
  const bodyFit = (cx0, cy0) => P.filter((q) => Math.abs(Math.hypot(q[0] - cx0, q[1] - cy0) - rb) <= 0.15 * rb).length / P.length >= 0.6;     // most of the outline is one end's circle
  const tailed = !tiny && !round && aspect >= 0.5 && cl >= 0.85 && cl <= 1.5
    && (bw >= bh ? [bodyFit(x0 + rb, (y0 + y1) / 2), bodyFit(x1 - rb, (y0 + y1) / 2)] : [bodyFit((x0 + x1) / 2, y0 + rb), bodyFit((x0 + x1) / 2, y1 - rb)]).some(Boolean);
  if (!round && !tailed) return null;                                                    // too thin or too ragged to be a dot
  const g = a2 * 3;
  const mx = Number.isFinite(cx / g) ? cx / g : (x0 + x1) / 2, my = Number.isFinite(cy / g) ? cy / g : (y0 + y1) / 2;
  const r = Math.sqrt(area / Math.PI), k = r * KAPPA;
  // four smooth points are a true dot only when they lie on the circle; one pulled out into a tail (a trace that touched a neighbour's edge) is not
  if (smooth4 && P.every((q) => Math.abs(Math.hypot(q[0] - mx, q[1] - my) - r) <= 0.12 * r)) return null;
  const at = (x, y, ix, iy, ox, oy) => ({ p: [x, y], in: [x + ix, y + iy], out: [x + ox, y + oy] });
  return { closed: true, anchors: [at(mx + r, my, 0, -k, 0, k), at(mx, my + r, k, 0, -k, 0), at(mx - r, my, 0, k, 0, -k), at(mx, my - r, -k, 0, k, 0)] };
};

const dotsIn = (paths) => paths.map((p) => { let n = 0; const rings = p.rings.map((g) => { const d = asDot(g); if (d) { n += 1; return d; } return g; }); return { id: p.id, rings, n }; });
export const findDots = async (v, ids) => {
  let paths = 0, dots = 0;
  for (const id of ids) for (const r of dotsIn(pathsUnder(await nodeOf(v, id)))) if (r.n) { paths += 1; dots += r.n; }
  return { paths, dots };
};
export const roundDots = async (v, ids) => {
  let paths = 0, dots = 0;
  for (const id of ids) {
    for (const r of dotsIn(pathsUnder(await nodeOf(v, id)))) {
      if (!r.n) continue;
      await setRings(v, r.id, r.rings); paths += 1; dots += r.n;
    }
  }
  return { paths, dots };
};

// A small dot the colour-meeting steps left with a corner or two in it (a point with no curve handles: a flat spot) is refitted as a
// true circle, at the size and place it has now, when its outline is already within REFIT_PT of one. -> { dots }
const REFIT_PT = 0.15;
export const refitDots = async (v, ids) => {
  let dots = 0;
  for (const id of ids) {
    for (const p of pathsUnder(await nodeOf(v, id))) {
      let n = 0;
      const rings = p.rings.map((g) => {
        if (g.closed === false || g.anchors.length < 2 || g.anchors.length > 8 || !g.anchors.some((a) => !a.in && !a.out)) return g;
        const P = flatten(g);
        const xs = P.map((q) => q[0]), ys = P.map((q) => q[1]);
        const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
        const bw = x1 - x0, bh = y1 - y0;
        if (Math.max(bw, bh) > DOT_MAX || Math.min(bw, bh) < 0.5 || Math.min(bw, bh) / Math.max(bw, bh) < 0.8) return g;
        const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, d = P.map((q) => Math.hypot(q[0] - cx, q[1] - cy));
        const r = d.reduce((a, b) => a + b, 0) / d.length;
        if (d.some((q) => Math.abs(q - r) > REFIT_PT)) return g;
        n += 1;
        const k = r * KAPPA, at = (x, y, ix, iy, ox, oy) => ({ p: [x, y], in: [x + ix, y + iy], out: [x + ox, y + oy] });
        return { closed: true, anchors: [at(cx + r, cy, 0, -k, 0, k), at(cx, cy + r, k, 0, -k, 0), at(cx - r, cy, 0, k, 0, -k), at(cx, cy - r, -k, 0, k, 0)] };
      });
      if (n) { await setRings(v, p.id, rings); dots += n; }
    }
  }
  return { dots };
};

// Spurs only, on the given shapes (the separated inks and the traps are built by merging and growing, which leaves a few).
// -> how many points were dropped.
export const despurShapes = async (v, ids) => {
  let removed = 0;
  for (const id of ids) {
    for (const p of pathsUnder(await nodeOf(v, id))) {
      let n = 0;
      const rings = p.rings.map((g) => {
        if (g.closed === false || g.anchors.length < 4) return g;
        const r = despur(g.anchors, true);
        if (!r.removed || r.anchors.length < 3) return g;
        n += r.removed; return { ...g, anchors: r.anchors };
      });
      if (!n) continue;
      await setRings(v, p.id, rings); removed += n;
    }
  }
  return removed;
};

// ---- colours snapped together --------------------------------------------------------------------------------------------------
// Run after the edges are straight: two shapes that should share a corner can miss each other by a hair, and paper shows through.
// The lighter colour moves onto the darker one (a corner within SNAP_CORNER of a darker corner, or within SNAP_EDGE of a darker
// edge), so the darker keeps its shape. Dots and other small rings are left alone.
export const SNAP_CORNER = 1.2, SNAP_EDGE = 0.4;      // points: the misses measured between bevels run to about .6
const big = (ring) => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const a of ring.anchors) { x0 = Math.min(x0, a.p[0]); y0 = Math.min(y0, a.p[1]); x1 = Math.max(x1, a.p[0]); y1 = Math.max(y1, a.p[1]); }
  return Math.max(x1 - x0, y1 - y0) > DOT_MAX;
};
// what takes part: every shape that is not a dot. A bevel's end cap can be smaller than a large dot, so size alone cannot tell.
const solid = (ring) => {
  const A = ring.anchors;
  if (A.length === 4 && A.every((a) => a.in && a.out)) return false;
  const xs = A.map((a) => a.p[0]), ys = A.map((a) => a.p[1]);
  return A.length >= 3 && Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) > 1.5;
};
export const snapColours = async (v, ids) => {
  const paths = [];
  for (const id of ids) paths.push(...pathsUnder(await nodeOf(v, id)));
  const lum = (p) => { const [r, g, b] = rgbOf(p.colour); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const list = paths.filter((p) => p.rings.some(solid)).map((p) => ({ p, l: lum(p) })).sort((a, b) => a.l - b.l);
  const done = [];                                    // darker rings already in their final place: { l, ring }
  let moved = 0;
  for (const { p, l } of list) {
    let n = 0;
    const rings = p.rings.map((ring) => {
      if (!solid(ring)) return ring;
      const darker = done.filter((d) => l - d.l > 0.05);
      if (!darker.length) return ring;
      return { ...ring, anchors: ring.anchors.map((a) => {
        let best = null, bd = SNAP_CORNER;
        for (const d of darker) for (const b of d.ring.anchors) { const q = Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1]); if (q <= bd) { bd = q; best = b.p; } }
        if (!best && !a.in && !a.out) {
          bd = SNAP_EDGE;
          for (const d of darker) {
            const A = d.ring.anchors;
            for (let i = 0; i < A.length; i += 1) {
              const s = A[i], e = A[(i + 1) % A.length];
              if (s.out || e.in) continue;
              const dx = e.p[0] - s.p[0], dy = e.p[1] - s.p[1], l2 = dx * dx + dy * dy;
              if (!l2) continue;
              const t = Math.max(0, Math.min(1, ((a.p[0] - s.p[0]) * dx + (a.p[1] - s.p[1]) * dy) / l2));
              const q = [s.p[0] + t * dx, s.p[1] + t * dy], dist = Math.hypot(q[0] - a.p[0], q[1] - a.p[1]);
              if (dist <= bd) { bd = dist; best = q; }
            }
          }
        }
        if (!best || (best[0] === a.p[0] && best[1] === a.p[1])) return a;
        n += 1;
        const sx = best[0] - a.p[0], sy = best[1] - a.p[1], shift = (h) => (h ? [h[0] + sx, h[1] + sy] : h);
        return { p: [best[0], best[1]], in: shift(a.in), out: shift(a.out) };
      }) };
    });
    if (n) {
      for (const ring of rings) {
        const A = ring.anchors;
        const kept = A.filter((a, i) => { const b = A[(i + A.length - 1) % A.length]; return a.in || a.out || Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]) > 0.02; });
        if (kept.length >= 3) ring.anchors = kept;
      }
      await setRings(v, p.id, rings); moved += n;
    }
    // the black is the backdrop everything sits on: nothing snaps to it, or a corner that happens to lie on one of its points stays
    // apart from the bevel beside it
    if (l > 0.05) for (const ring of rings) if (solid(ring)) done.push({ l, ring });
  }
  return moved;
};

// A dot that ran into an edge of its own colour (the half dot debump takes off the edge) is left straddling the straight line, where
// the two cut a crescent of paper out of each other. The edge stands for that place, so the dot goes. -> how many.
export const dropEdgeDots = async (v, ids) => {
  const paths = [];
  for (const id of ids) paths.push(...pathsUnder(await nodeOf(v, id)));
  const key = (p) => rgbOf(p.colour).map((c) => Math.round(c * 255)).join(',');
  const edges = new Map();                            // colour -> the straight edges of its big rings
  for (const p of paths) {
    for (const ring of p.rings) {
      if (!big(ring)) continue;
      const list = edges.get(key(p)) || [];
      const A = ring.anchors;
      for (let i = 0; i < A.length; i += 1) { const a = A[i].p, b = A[(i + 1) % A.length].p; list.push([a[0], a[1], b[0], b[1]]); }
      edges.set(key(p), list);
    }
  }
  const crosses = (ring, list) => {
    const A = ring.anchors;
    if (A.length !== 4 || !A.every((a) => a.in && a.out)) return false;     // only the round dots
    const cx = (A[0].p[0] + A[2].p[0]) / 2, cy = (A[0].p[1] + A[2].p[1]) / 2, r = Math.hypot(A[0].p[0] - cx, A[0].p[1] - cy) * 0.9;
    return list.some(([x0, y0, x1, y1]) => {
      if (Math.min(x0, x1) - r > cx || Math.max(x0, x1) + r < cx || Math.min(y0, y1) - r > cy || Math.max(y0, y1) + r < cy) return false;
      const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((cx - x0) * dx + (cy - y0) * dy) / l2)) : 0;
      return Math.hypot(cx - x0 - t * dx, cy - y0 - t * dy) < r;
    });
  };
  const empty = [];
  let dropped = 0;
  for (const p of paths) {
    const list = edges.get(key(p));
    if (!list) continue;
    const rings = p.rings.filter((ring) => !crosses(ring, list));
    if (rings.length === p.rings.length) continue;
    dropped += p.rings.length - rings.length;
    if (rings.length) await setRings(v, p.id, rings); else empty.push(p.id);
  }
  if (empty.length) await v.execute('edit.clear', { ids: empty });
  return dropped;
};

// ---- an ink without its dot screen, for trapping -------------------------------------------------------------------------------
// A screen (hundreds of dots or punched-out holes) is not trapped, but the solid shapes in the same ink are. screenOf says
// which of the ink's objects hold a solid shape; stripDots takes the small rings out of copies of them, which are then trapped.
export const SCREEN_RINGS = 400;
const small = (ring) => !big(ring);
export const screenOf = async (v, inkId, ids) => {
  const node = await nodeOf(v, inkId);
  const kids = (node.kind && node.kind.children) || node.children || [];
  const want = new Set(ids);
  let dots = 0;
  const solid = [];
  for (const c of kids) {
    if (!want.has(c.id)) continue;
    const rings = pathsUnder(c).flatMap((p) => p.rings);
    const n = rings.filter(small).length;
    dots += n;
    if (n < rings.length) solid.push(c.id);
  }
  return dots > SCREEN_RINGS ? solid : null;           // null: no screen in this ink, use it as it is
};
export const stripDots = async (v, ids) => {
  const gone = [];
  for (const id of ids) {
    for (const p of pathsUnder(await nodeOf(v, id))) {
      const rings = p.rings.filter(big);
      if (rings.length === p.rings.length) continue;
      if (rings.length) await setRings(v, p.id, rings); else gone.push(p.id);
    }
  }
  if (gone.length) await v.execute('edit.clear', { ids: gone });
};

// A white face framed by darker bevels is tucked a little under them: it is hidden there anyway, and so it cannot show past
// them as a hairline where the two outlines miss. Only a white shape whose outline is nearly all covered is tucked; black does
// not count (a white mark on the black body is not framed). -> how many shapes were tucked.
export const TUCK = 0.45;                            // points: the misses measured are .1 to .4
const segDist = (p, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy; const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0; return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); };
const covers = (ring, p) => {
  let inside = false;
  const A = ring.anchors;
  for (let i = 0, j = A.length - 1; i < A.length; j = i, i += 1) {
    const a = A[i].p, b = A[j].p;
    if (segDist(p, a, b) <= 1) return true;
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
};
export const tuckWhite = async (v, ids) => {
  const paths = [];
  for (const id of ids) paths.push(...pathsUnder(await nodeOf(v, id)));
  const lum = (p) => { const [r, g, b] = rgbOf(p.colour); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const frames = paths.filter((p) => p.colour && lum(p) > 0.05 && lum(p) < 0.9).flatMap((p) => p.rings.filter(solid));
  let tucked = 0;
  for (const p of paths) {
    if (!p.colour || lum(p) < 0.97 || p.rings.length !== 1 || !solid(p.rings[0])) continue;
    const A = p.rings[0].anchors, samples = [];
    for (let i = 0; i < A.length; i += 1) {
      const a = A[i].p, b = A[(i + 1) % A.length].p, n = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2));
      for (let k = 0; k < n; k += 1) samples.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
    }
    if (samples.filter((q) => frames.some((r) => covers(r, q))).length < 0.9 * samples.length) continue;
    await v.execute('select.set', { ids: [p.id] });
    let made = null;
    try { made = (await v.execute('object.path.offsetPath', { offset: -TUCK, joins: 'miter' })).ids[0]; } catch { /* too thin to tuck */ }
    await v.execute('select.none', {});
    if (!made) continue;
    const rings = pathsUnder(await nodeOf(v, made)).flatMap((q) => q.rings);
    if (rings.length) { await setRings(v, p.id, rings); tucked += 1; }
    await v.execute('edit.clear', { ids: [made] });
  }
  return tucked;
};
