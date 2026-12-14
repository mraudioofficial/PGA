// Traps between the drawing's own one-ink bitmaps (screens, gradients, bevels), worked out pixel by pixel: the lighter ink
// spreads by the trap width, and only what falls under the darker ink is kept. So nothing shows that did not show before,
// and the bitmaps themselves are not touched. Bitmaps of one grid only; white is a flood on these jobs and is not trapped.
import { TRAP_IN } from '/engine/separations.js';

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const lightness = (hex) => { const [r, g, b] = rgb(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };

const pixels = async (png) => {
  const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
  const c = new OffscreenCanvas(img.width, img.height), g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, img.width, img.height).data;
  const mask = new Uint8Array(img.width * img.height);
  for (let i = 0; i < mask.length; i++) mask[i] = d[i * 4 + 3] > 127 ? 1 : 0;
  return { mask, w: img.width, h: img.height };
};
// every ink pixel grows into a square of side 2r+1 (sharp corners, as the vector traps have): one pass along, one down
const grow = (mask, w, h, r) => {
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
const picture = async (mask, w, h, hex) => {
  const c = new OffscreenCanvas(w, h), g = c.getContext('2d'), im = g.createImageData(w, h), [r, gr, b] = rgb(hex);
  for (let i = 0; i < mask.length; i++) if (mask[i]) im.data.set([r, gr, b, 255], i * 4);
  g.putImageData(im, 0, 0);
  const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// stencils: [{ color, bounds, png }]; widthPt(bounds) = how wide that box is on the page, in points.
// -> [{ from, into, bounds, png }], the lighter colour first
export const bitmapTraps = async (stencils, widthPt) => {
  const inks = stencils.filter((s) => lightness(s.color) < 245).sort((a, b) => lightness(b.color) - lightness(a.color));
  const read = [];
  for (const s of inks) read.push({ ...s, ...(await pixels(s.png)) });
  const made = [];
  for (let a = 0; a < read.length; a++) {
    const light = read[a];
    const r = Math.max(1, Math.round((TRAP_IN * 72 * light.w) / widthPt(light.bounds)));
    let spread = null;
    for (let b = a + 1; b < read.length; b++) {
      const dark = read[b];
      if (dark.color === light.color || dark.w !== light.w || dark.h !== light.h || String(dark.bounds) !== String(light.bounds)) continue;
      spread = spread || grow(light.mask, light.w, light.h, r);
      const under = new Uint8Array(spread.length);
      let n = 0;
      for (let i = 0; i < under.length; i++) if (spread[i] && dark.mask[i] && !light.mask[i]) { under[i] = 1; n++; }
      if (n) made.push({ from: light.color, into: dark.color, bounds: light.bounds, png: await picture(under, light.w, light.h, light.color) });
    }
  }
  return made;
};
