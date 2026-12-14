// The trap of one bitmap under a darker one, as an artist makes it: solid shapes spread by the trap width, and a dot pattern
// CARRIES ON under the darker ink for that width: the next dots are drawn on the pattern's own grid (spacing, angle and the
// way they grow), so a dot cut at the edge is round again. Masks are Uint8Array, one byte a pixel. Plain geometry only.

// every ink pixel grows into a square of side 2r+1 (sharp corners, as the vector traps have): one pass along, one down
export const grow = (mask, w, h, r) => {
  const pass = (src, n, m, at) => {
    const out = new Uint8Array(src.length);
    for (let j = 0; j < m; j++) {
      let last = -Infinity;
      for (let i = 0; i < n; i++) { if (src[at(i, j)]) last = i; if (i - last <= r) out[at(i, j)] = 1; }
      last = Infinity;
      for (let i = n - 1; i >= 0; i--) { if (src[at(i, j)]) last = i; if (last - i <= r) out[at(i, j)] = 1; }
    }
    return out;
  };
  return pass(pass(mask, w, h, (i, j) => j * w + i), h, w, (i, j) => i * w + j);
};

// The separate pieces of a mask that are dot sized (no side over `max`), with where they are and how big.
export const pieces = (mask, w, h, max) => {
  const seen = new Uint8Array(mask.length), out = [];
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || seen[s]) continue;
    seen[s] = 1;
    const at = [s];
    let x0 = w, y0 = h, x1 = 0, y1 = 0, sx = 0, sy = 0;
    for (let k = 0; k < at.length; k++) {
      const p = at[k], x = p % w, y = (p - x) / w;
      sx += x; sy += y; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy, q = ny * w + nx;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h && mask[q] && !seen[q]) { seen[q] = 1; at.push(q); }
      }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (bw > max || bh > max) continue;
    out.push({ at, x: sx / at.length, y: sy / at.length, r: Math.sqrt(at.length / Math.PI), round: Math.max(bw, bh) <= 1.35 * Math.min(bw, bh) && at.length >= 0.6 * bw * bh });
  }
  return out;
};

// -> the pixels of the trap: only ever under the darker ink, and only where the lighter one does not already print
export const trapUnder = (light, dark, w, h, r, maxDot) => {
  const dots = pieces(light, w, h, maxDot);
  const solid = light.slice();
  for (const d of dots) for (const p of d.at) solid[p] = 0;
  const under = grow(solid, w, h, r);
  for (let i = 0; i < under.length; i++) under[i] = under[i] && dark[i] && !light[i] ? 1 : 0;

  // whole dots: round, and not up against the darker ink
  const near = grow(dark, w, h, 2);
  const whole = dots.filter((d) => d.round && d.r >= 1.5 && !d.at.some((p) => near[p]));
  const cell = maxDot, grid = new Map(), key = (x, y) => `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
  const add = (d) => { const k = key(d.x, d.y); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(d); };
  const around = (x, y, reach) => {
    const found = [], n = Math.ceil(reach / cell);
    for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) for (const d of grid.get(key(x + i * cell, y + j * cell)) || []) if (Math.hypot(d.x - x, d.y - y) <= reach) found.push(d);
    return found;
  };
  whole.forEach(add);

  // the next dot on each line of the grid: b, then c, then the same step again (its size changing as it did)
  const rim = grow(dark.map((v) => (v ? 0 : 1)), w, h, r);      // the strip of the darker ink that is `r` wide
  const next = [];
  for (const c of whole) {
    const beside = around(c.x, c.y, 3 * cell).filter((d) => d !== c).map((d) => ({ d, far: Math.hypot(d.x - c.x, d.y - c.y) })).sort((a, b) => a.far - b.far);
    if (!beside.length) continue;
    for (const { d: b, far } of beside) {
      if (far > 1.6 * beside[0].far) break;
      const x = 2 * c.x - b.x, y = 2 * c.y - b.y, size = 2 * c.r - b.r;
      if (size < 1 || around(x, y, far / 2).length) continue;
      const seen = next.find((n) => Math.hypot(n.x - x, n.y - y) < far / 2);
      if (seen) { seen.x = (seen.x * seen.n + x) / (seen.n + 1); seen.y = (seen.y * seen.n + y) / (seen.n + 1); seen.r = (seen.r * seen.n + size) / (seen.n + 1); seen.n++; }
      else next.push({ x, y, r: size, n: 1 });
    }
  }
  let drawn = 0;
  for (const n of next) {
    let any = false;
    for (let y = Math.max(0, Math.floor(n.y - n.r)); y <= Math.min(h - 1, Math.ceil(n.y + n.r)); y++) {
      for (let x = Math.max(0, Math.floor(n.x - n.r)); x <= Math.min(w - 1, Math.ceil(n.x + n.r)); x++) {
        const p = y * w + x;
        if ((x - n.x) ** 2 + (y - n.y) ** 2 <= n.r * n.r && dark[p] && rim[p] && !light[p]) { under[p] = 1; any = true; }
      }
    }
    if (any) drawn++;
  }
  return { mask: under, dots: drawn };
};
