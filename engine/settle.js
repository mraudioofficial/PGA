// Settling a picture before it is traced. A scan or a rendered picture has blurred edges: a band of in-between pixels where
// two colours meet, or a colour meets the page. Tracing those in-between pixels makes shapes that are not in the art (a white
// ring around a dark body, edges a pixel fat or thin). Here every pixel is put to the NEAREST flat colour, with the page
// counted as white, so the edge falls halfway between the two colours, which is where it really is.
// Plain arithmetic on pixels, no model. Works on an ImageData-like { data (RGBA), width, height }, in place.

// The flat colours of a picture: colours that cover whole areas (a pixel equal to its four neighbours, alpha opaque), grouped
// when close. A white that covers real area inside the art is an ink. -> ['#rrggbb', ...] largest first
export const flatColours = ({ data: d, width, height }, limit = 10) => {
  const px = (x, y) => (y * width + x) * 4, buckets = new Map();
  let total = 0;
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
    const i = px(x, y); let even = d[i + 3] > 250;
    if (even) for (const j of [px(x - 1, y), px(x + 1, y), px(x, y - 1), px(x, y + 1)]) {
      if (d[j + 3] < 250 || Math.max(Math.abs(d[i] - d[j]), Math.abs(d[i + 1] - d[j + 1]), Math.abs(d[i + 2] - d[j + 2])) > 10) { even = false; break; }
    }
    if (!even) continue;
    total++;
    const key = (d[i] >> 3) | ((d[i + 1] >> 3) << 5) | ((d[i + 2] >> 3) << 10);
    const b = buckets.get(key) || buckets.set(key, { n: 0, r: 0, g: 0, b: 0 }).get(key);
    b.n++; b.r += d[i]; b.g += d[i + 1]; b.b += d[i + 2];
  }
  const groups = [];
  for (const b of [...buckets.values()].sort((a, c) => c.n - a.n)) {
    const c = [b.r / b.n, b.g / b.n, b.b / b.n];
    const g = groups.find((q) => Math.hypot(c[0] - q.r / q.n, c[1] - q.g / q.n, c[2] - q.b / q.n) < 48);
    if (g) { g.n += b.n; g.r += b.r; g.g += b.g; g.b += b.b; } else groups.push({ ...b });
  }
  const hex = (v) => Math.round(v).toString(16).padStart(2, '0');
  return groups.sort((a, c) => c.n - a.n).map((g) => ({ rgb: [g.r / g.n, g.g / g.n, g.b / g.n], share: g.n / (total || 1) }))
    .filter((g) => g.share >= 0.0004 && (Math.min(...g.rgb) < 245 || g.share >= 0.005))
    .slice(0, limit).map((g) => '#' + g.rgb.map(hex).join(''));
};

const rgbOf = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

// Every opaque pixel (alpha 128 or more) becomes its nearest colour of `palette` (hex list; white is always a candidate, as the
// page); white that touches the picture's border, through white or empty pixels, becomes empty. -> the colours that are left,
// by flatColours (white only if some of it is inside the art).
export const settle = (img, palette, { pageOnly = false } = {}) => {
  const { data: d, width: w, height: h } = img;
  const pal = [...palette.map(rgbOf), [255, 255, 255]], white = pal.length - 1;
  const cls = new Uint8Array(w * h);                      // 0..n-1 palette index, 255 empty
  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    if (d[i + 3] < 128) { cls[p] = 255; continue; }
    let best = 0, bd = Infinity;
    for (let k = 0; k < pal.length; k++) { const e = (d[i] - pal[k][0]) ** 2 + (d[i + 1] - pal[k][1]) ** 2 + (d[i + 2] - pal[k][2]) ** 2; if (e < bd) { bd = e; best = k; } }
    cls[p] = best;
  }
  const page = new Uint8Array(w * h), st = [];
  const isPage = (p) => cls[p] === 255 || cls[p] === white || pal[cls[p]].every((c) => c >= 240);
  const push = (x, y) => { const p = y * w + x; if (!page[p] && isPage(p)) { page[p] = 1; st.push(p); } };
  for (let x = 0; x < w; x++) { push(x, 0); push(x, h - 1); }
  for (let y = 0; y < h; y++) { push(0, y); push(w - 1, y); }
  while (st.length) { const p = st.pop(), x = p % w, y = (p / w) | 0; if (x > 0) push(x - 1, y); if (x < w - 1) push(x + 1, y); if (y > 0) push(x, y - 1); if (y < h - 1) push(x, y + 1); }
  // pageOnly: only the band of pixels right beside the page is put to a flat colour; blends between two inks inside the art are left
  // for the tracer, which places those edges better than a pixel staircase can (diagonals and curves)
  let band = null;
  if (pageOnly) {
    band = new Uint8Array(page);
    for (let pass = 0; pass < 3; pass++) {
      const next = new Uint8Array(band);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = y * w + x; if (band[p]) continue; if ((x > 0 && band[p - 1]) || (x < w - 1 && band[p + 1]) || (y > 0 && band[p - w]) || (y < h - 1 && band[p + w])) next[p] = 1; }
      band = next;
    }
  }
  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    if (page[p] || cls[p] === 255) { d[i + 3] = 0; continue; }
    if (pageOnly && !band[p]) continue;
    const c = pal[cls[p]]; d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = 255;
  }
  return flatColours(img);
};
