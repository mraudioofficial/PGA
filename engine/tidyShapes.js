// The geometry behind cleaning up traced art (no editor here, so it can be tested on its own). Points are [x, y] in
// document points, y down. A ring is { anchors: [{ p, in?, out? }], closed }.

const K = 0.5522847498;                       // cubic handle length for a quarter circle, per radius
const SMALLEST = 1.5;                         // shapes with a side under this (points) are left alone
const SAME = 0.35;                            // two outlines this close are the same shape drawn twice
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mean = (list) => list.reduce((s, v) => s + v, 0) / list.length;

export const samples = (ring, steps = 12) => {
  const { anchors, closed } = ring, out = [];
  const n = closed ? anchors.length : anchors.length - 1;
  for (let i = 0; i < n; i += 1) {
    const a = anchors[i], b = anchors[(i + 1) % anchors.length], c1 = a.out || a.p, c2 = b.in || b.p;
    for (let k = 0; k < steps; k += 1) {
      const u = k / steps, w = 1 - u;
      out.push([0, 1].map((j) => w * w * w * a.p[j] + 3 * w * w * u * c1[j] + 3 * w * u * u * c2[j] + u * u * u * b.p[j]));
    }
  }
  if (!closed && anchors.length) out.push(anchors[anchors.length - 1].p);
  return out;
};

export const bounds = (pts) => {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const x0 = Math.min(...xs), y0 = Math.min(...ys), x1 = Math.max(...xs), y1 = Math.max(...ys);
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
};

const signedArea = (pts) => pts.reduce((s, p, i) => { const q = pts[(i + 1) % pts.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2;

// how far each point is from a rectangle with corners of radius r
const offRounded = (pts, b, r) => {
  const hw = b.w / 2, hh = b.h / 2;
  return pts.map(([x, y]) => {
    const qx = Math.abs(x - b.cx) - (hw - r), qy = Math.abs(y - b.cy) - (hh - r);
    return Math.abs(Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r);
  });
};
const rms = (list) => Math.sqrt(mean(list.map((v) => v * v)));

// -> { type: 'circle'|'ellipse'|'rect', cx, cy, w, h, r, dir, off } when every part of the ring is that shape, else null
// `loose` is the second pass, for outlines the strict pass left alone: a round shape whose edge is a little lumpy (a bump
// up to 1.6 times the strict limit) still counts when the outline as a whole is round. Rectangles stay strict.
export const shapeOf = (ring, loose = false) => {
  if (!ring.closed || ring.anchors.length < 2) return null;
  const pts = samples(ring);
  const b = bounds(pts);
  if (Math.min(b.w, b.h) < SMALLEST) return null;
  const dir = signedArea(pts) >= 0 ? 1 : -1;
  const rx = b.w / 2, ry = b.h / 2;
  const tol = Math.max(0.12, Math.min(0.45, 0.035 * Math.min(rx, ry)));
  const round = pts.map(([x, y]) => Math.abs(Math.hypot((x - b.cx) / rx, (y - b.cy) / ry) - 1) * (rx + ry) / 2);
  const most = loose ? 1.6 * tol : tol, mean2 = loose ? 0.75 * tol : tol / 2;
  if (Math.max(...round) <= most && rms(round) <= mean2) {
    if (Math.abs(rx - ry) / Math.max(rx, ry) < 0.04) {
      const d = rx + ry;
      return { type: 'circle', cx: b.cx, cy: b.cy, w: d, h: d, r: d / 2, dir, off: Math.max(...round), ...(loose ? { loose: true } : {}) };
    }
    return { type: 'ellipse', cx: b.cx, cy: b.cy, w: b.w, h: b.h, r: 0, dir, off: Math.max(...round), ...(loose ? { loose: true } : {}) };
  }
  if (loose) return null;
  const flat = Math.max(0.15, Math.min(0.4, 0.012 * Math.min(rx, ry)));
  let best = null;
  for (let i = 0; i <= 48; i += 1) {
    const r = Math.min(rx, ry) * i / 48;
    const off = offRounded(pts, b, r);
    const e = rms(off);
    if (!best || e < best.e) best = { r, e, max: Math.max(...off) };
  }
  if (best.max <= flat && best.e <= flat / 2) return { type: 'rect', cx: b.cx, cy: b.cy, w: b.w, h: b.h, r: best.r < 0.5 ? 0 : best.r, dir, off: best.max };
  return null;
};

// the shape drawn exactly, turning the same way as the outline it replaces
export const ringOf = ({ type, cx, cy, w, h, r, dir }) => {
  const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2;
  let a;
  if (type !== 'rect') {
    const hx = (w / 2) * K, hy = (h / 2) * K;
    a = [{ p: [x1, cy], in: [x1, cy - hy], out: [x1, cy + hy] }, { p: [cx, y1], in: [cx + hx, y1], out: [cx - hx, y1] },
      { p: [x0, cy], in: [x0, cy + hy], out: [x0, cy - hy] }, { p: [cx, y0], in: [cx - hx, y0], out: [cx + hx, y0] }];
  } else if (!r) {
    a = [{ p: [x0, y0] }, { p: [x1, y0] }, { p: [x1, y1] }, { p: [x0, y1] }];
  } else {
    const c = r * (1 - K);
    a = [{ p: [x0 + r, y0], in: [x0 + c, y0] }, { p: [x1 - r, y0], out: [x1 - c, y0] }, { p: [x1, y0 + r], in: [x1, y0 + c] },
      { p: [x1, y1 - r], out: [x1, y1 - c] }, { p: [x1 - r, y1], in: [x1 - c, y1] }, { p: [x0 + r, y1], out: [x0 + c, y1] },
      { p: [x0, y1 - r], in: [x0, y1 - c] }, { p: [x0, y0 + r], out: [x0, y0 + c] }];
  }
  if (dir < 0) a = a.reverse().map((q) => ({ p: q.p, in: q.out, out: q.in }));
  return { anchors: a, closed: true };
};

const mapRing = (ring, f) => ({ closed: ring.closed, anchors: ring.anchors.map((a) => ({ p: f(a.p), in: a.in && f(a.in), out: a.out && f(a.out) })) });
export const scaled = (ring, sx, sy, cx, cy) => mapRing(ring, ([x, y]) => [cx + (x - cx) * sx, cy + (y - cy) * sy]);
export const moved = (ring, dx, dy) => mapRing(ring, ([x, y]) => [x + dx, y + dy]);

// ---- tidying like an artist: things that are almost the same are made the same ------------------------------------------
// groups of items whose values are within `tol` of their neighbour
const cluster = (items, value, tol) => {
  const out = [];
  for (const item of [...items].sort((a, b) => value(a) - value(b))) {
    const last = out[out.length - 1];
    if (last && value(item) - value(last[last.length - 1]) <= tol && value(item) - value(last[0]) <= 2 * tol) last.push(item);
    else out.push([item]);
  }
  return out;
};

// outlines that are one shape drawn twice (a dot and the hole under it) -> [{ spec, members }]
export const sameShapes = (found) => {
  const out = [];
  for (const f of found) {
    const g = out.find((o) => o.spec.type === f.spec.type && ['cx', 'cy', 'w', 'h'].every((k) => Math.abs(o.spec[k] - f.spec[k]) < SAME));
    if (g) g.members.push(f); else out.push({ spec: { ...f.spec }, members: [f] });
  }
  for (const g of out) for (const k of ['cx', 'cy', 'w', 'h', 'r']) g.spec[k] = mean(g.members.map((m) => m.spec[k]));
  return out;
};

// -> [{ kind: 'size'|'align'|'space', what, moves: [{ shape: index, sx?, sy?, dx?, dy? }] }], across = the art's width
export const likeAnArtist = (shapes, across) => {
  const near = Math.max(0.4, 0.008 * across), out = [];
  const at = shapes.map((s, i) => ({ i, type: s.spec.type, cx: s.spec.cx, cy: s.spec.cy, w: s.spec.w, h: s.spec.h }));
  const word = (list) => `${list.length} ${list[0].type === 'rect' ? 'rectangles' : `${list[0].type}s`}`;

  for (const type of ['circle', 'ellipse', 'rect']) {
    for (const byW of cluster(at.filter((s) => s.type === type), (s) => s.w, Math.max(0.15, near))) {
      for (const group of cluster(byW, (s) => s.h, Math.max(0.15, near))) {
        const w = mean(group.map((s) => s.w)), h = mean(group.map((s) => s.h));
        if (group.length < 2 || group.some((s) => Math.abs(s.w / w - 1) > 0.04 || Math.abs(s.h / h - 1) > 0.04)) continue;
        if (group.every((s) => Math.abs(s.w - w) < 0.02 && Math.abs(s.h - h) < 0.02)) continue;
        out.push({ kind: 'size', what: `${word(group)} made the same size`, moves: group.map((s) => ({ shape: s.i, sx: w / s.w, sy: h / s.h })) });
        for (const s of group) { s.w = w; s.h = h; }
      }
    }
  }
  // lined up, then evenly spaced along the line; only shapes of a size with each other
  const alike = (a, b) => a.type === b.type && Math.abs(a.w / b.w - 1) < 0.04 && Math.abs(a.h / b.h - 1) < 0.04;
  const families = [];
  for (const s of at) { const f = families.find((x) => alike(x[0], s)); if (f) f.push(s); else families.push([s]); }
  for (const [line, along, delta, way] of [['cx', 'cy', 'dx', 'upright'], ['cy', 'cx', 'dy', 'level']]) {
    for (const family of families) {
      for (const group of cluster(family, (s) => s[line], near)) {
        if (group.length < 2) continue;
        const c = mean(group.map((s) => s[line]));
        if (group.some((s) => Math.abs(s[line] - c) >= 0.02)) {
          out.push({ kind: 'align', what: `${word(group)} centred on one ${way} line`, moves: group.map((s) => ({ shape: s.i, [delta]: c - s[line] })) });
          for (const s of group) s[line] = c;
        }
        if (group.length < 3) continue;
        const order = [...group].sort((a, b) => a[along] - b[along]);
        const step = (order[order.length - 1][along] - order[0][along]) / (order.length - 1);
        const gaps = order.slice(1).map((s, i) => s[along] - order[i][along]);
        if (gaps.some((g) => Math.abs(g / step - 1) > 0.04) || gaps.every((g) => Math.abs(g - step) < 0.02)) continue;
        const to = order.map((s, i) => order[0][along] + i * step);
        out.push({ kind: 'space', what: `${word(group)} spaced evenly`, moves: order.map((s, i) => ({ shape: s.i, [along === 'cy' ? 'dy' : 'dx']: to[i] - s[along] })) });
        order.forEach((s, i) => { s[along] = to[i]; });
      }
    }
  }
  return out;
};

// ---- other outlines ---------------------------------------------------------------------------------------------------
// straight pieces within 2 degrees of level or upright are made exactly so
export const levelled = (ring) => {
  const a = ring.anchors.map((q) => ({ p: [...q.p], in: q.in && [...q.in], out: q.out && [...q.out] }));
  let count = 0;
  const n = ring.closed ? a.length : a.length - 1;
  for (let i = 0; i < n; i += 1) {
    const s = a[i], e = a[(i + 1) % a.length], d = sub(e.p, s.p), len = Math.hypot(...d);
    if (len < 2) continue;
    const offLine = (c) => (c ? Math.abs(d[0] * (c[1] - s.p[1]) - d[1] * (c[0] - s.p[0])) / len : 0);
    if (offLine(s.out) > 0.08 || offLine(e.in) > 0.08) continue;
    for (const j of [0, 1]) {                       // j: the coordinate that should be equal at both ends
      if (Math.abs(d[j]) < 0.001 || Math.abs(d[j] / d[1 - j]) > 0.035) continue;
      const v = (s.p[j] + e.p[j]) / 2;
      for (const [q, handle] of [[s, 'out'], [e, 'in']]) {
        const shift = v - q.p[j];
        q.p[j] = v;
        if (q.in) q.in[j] += shift;
        if (q.out) q.out[j] += shift;
        if (q[handle]) q[handle][j] = v;
      }
      count += 1;
    }
  }
  return { ring: { anchors: a, closed: ring.closed }, count };
};

// the furthest either outline gets from the other
export const apartBy = (a, b) => {
  const p = samples(a, 8), q = samples(b, 8);
  const toLine = (pt, line) => {
    let best = Infinity;
    for (let i = 0; i < line.length; i += 1) {
      const s = line[i], e = line[(i + 1) % line.length], d = sub(e, s), l = d[0] * d[0] + d[1] * d[1];
      const u = l ? Math.max(0, Math.min(1, ((pt[0] - s[0]) * d[0] + (pt[1] - s[1]) * d[1]) / l)) : 0;
      best = Math.min(best, dist(pt, [s[0] + u * d[0], s[1] + u * d[1]]));
    }
    return best;
  };
  return Math.max(...p.map((x) => toLine(x, q)), ...q.map((x) => toLine(x, p)));
};

export const colourWord = ([r, g, b]) => {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), c = max - min;
  if (max < 0.25) return 'black';
  if (min > 0.92) return 'white';
  if (c < 0.12) return 'grey';
  const hue = (60 * (max === r ? ((g - b) / c) % 6 : max === g ? (b - r) / c + 2 : (r - g) / c + 4) + 360) % 360;
  return hue < 15 || hue >= 330 ? 'red' : hue < 45 ? 'orange' : hue < 70 ? 'yellow' : hue < 170 ? 'green' : hue < 260 ? 'blue' : 'purple';
};
