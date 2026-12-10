// Die-cut windows, the way a production artist finishes them: the black is knocked out of each window but runs BLEED into it,
// the part's outline bleeds the same distance outward (so a cut that drifts never shows paper), and each window gets a centre
// cross on the die cut layer. The window outlines come from the drawing (tools/cut_outs.py). Plain geometry, no model.
import { nodeOf, pathsUnder, setRings, rgbOf } from './tidy.js';

export const BLEED = 6;            // points, as measured on a finished production file
const ARM = 12;                    // a cross arm, in points (shorter in a small window)

const boxOf = (rings) => rings.flatMap((r) => r.anchors).reduce((b, a) => [Math.min(b[0], a.p[0]), Math.min(b[1], a.p[1]), Math.max(b[2], a.p[0]), Math.max(b[3], a.p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
const area = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);

const offset = async (v, id, d) => {
  await v.execute('select.set', { ids: [id] });
  const r = await v.execute('object.path.offsetPath', { offset: d, joins: 'round' });
  await v.execute('select.none', {});
  return r.ids[0];
};

// artId: the art layer; holesId: the placed window outlines (on the die cut layer). -> { windows, bleed } or null when there
// is no black body to cut.
export const knockOut = async (v, artId, holesId, dieLayerId, scale = 1) => {      // scale: document points per true point
  const bleed = BLEED * scale, armMax = ARM * scale;
  const paths = pathsUnder(await nodeOf(v, artId));
  const black = paths.filter((p) => p.colour && rgbOf(p.colour).every((c) => c < 0.2));
  const body = black.sort((a, b) => area(boxOf(b.rings)) - area(boxOf(a.rings)))[0];
  if (!body) return null;
  // real outlines only: the window file can carry empty or hairline fragments beside them
  const holes = pathsUnder(await nodeOf(v, holesId)).filter((h) => {
    if (!h.rings.some((r) => r.anchors.length > 2)) return false;
    const b = boxOf(h.rings);
    return Math.min(b[2] - b[0], b[3] - b[1]) > 4 * scale;
  });
  const rings = async (id) => pathsUnder(await nodeOf(v, id)).flatMap((p) => p.rings);
  // the outline grown outward; each window shrunk inward
  const grown = await offset(v, body.id, bleed);
  const out = await rings(grown);
  let windows = 0;
  const centres = [];
  for (const hole of holes) {
    const b = boxOf(hole.rings);
    centres.push([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2, Math.min(armMax, Math.min(b[2] - b[0], b[3] - b[1]) / 3)]);
    if (Math.min(b[2] - b[0], b[3] - b[1]) <= 2 * bleed + scale) continue;      // too small to take a bleed: left solid, and said so
    const inner = await offset(v, hole.id, -bleed);
    out.push(...await rings(inner));
    await v.execute('edit.clear', { ids: [inner] });
    windows += 1;
  }
  // one black shape: the grown outline with the windows as holes
  await setRings(v, body.id, out);
  await v.execute('select.set', { ids: [body.id] });
  await v.execute('path.setFillRule', { rule: 'evenOdd' });
  await v.execute('select.none', {});
  await v.execute('edit.clear', { ids: [grown] });
  // a cross at the middle of each window, on the die cut layer (it is cut away with the window)
  await v.execute('layer.setCurrent', { id: dieLayerId });
  for (const [x, y, arm] of centres) {
    for (const [dx, dy] of [[arm, 0], [0, arm]]) {
      const p = await v.execute('path.create', { anchors: [{ x: x - dx, y: y - dy }, { x: x + dx, y: y + dy }] });
      await v.execute('paint.setFill', { ids: [p.id], none: true });
      await v.execute('paint.setStroke', { ids: [p.id], color: '#000000' });
    }
  }
  return { windows, left: holes.length - windows, bleed: BLEED };
};
