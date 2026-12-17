// Cleaning up traced art the way an artist would, with nothing quiet: every change is kept in the document as its own
// record, listed beside the editor, and can be undone and redone.
//
// The records live on a hidden layer, "pga changes":
//   was                      one path per changed object, holding its outline as it was traced
//   <kind>|<on>|<words>      one sublayer per change; its paths are named with what the change does to which object
// An object is always redrawn from "was" plus whichever changes are on, so changes can be undone in any order.
import { shapeOf, ringOf, sameShapes, likeAnArtist, levelled, apartBy, samples, bounds, scaled, moved, colourWord } from './tidyShapes.js';

export const CHANGES = 'pga changes';
const WAS = 'was';
const SHOW_LAYER = 'change highlight';
const SHOW_COLOR = '#ff6a00';
const SMOOTH_PT = 0.15;                        // how closely a smoothed outline follows the traced one (about .002 in)

const runner = (v) => (id, params) => v.execute(id, params || {});
export const nodeOf = (v, id) => v.execute('document.node', { id });
export const childrenOf = (n) => (n.kind && n.kind.children) || n.children || [];
const topLayers = async (v) => (await v.request('document.inspect', {})).layers || [];
export const layerNamed = async (v, name) => (await topLayers(v)).find((l) => l.name === name);

// every path under a node, in drawing order, with the colour it shows in
export const pathsUnder = (n, fill = null, inCompound = false, out = [], group = null) => {
  const own = ((n.appearance && n.appearance.items) || []).find((i) => i.kind === 'fill' && i.paint && i.paint.color);
  const colour = own ? own.paint.color : fill;
  if (n.kind && n.kind.path) out.push({ id: n.id, colour, inCompound, group, rings: n.kind.path.subpaths.map((s) => ({ closed: s.closed, anchors: s.anchors.map((a) => ({ p: a.p, in: a.in, out: a.out })) })) });
  else childrenOf(n).forEach((c) => pathsUnder(c, colour, inCompound || (n.kind && n.kind.type === 'compound'), out, n.kind && n.kind.type === 'compound' ? n.id : group));
  return out;
};
export const rgbOf = (c) => (!c ? [0, 0, 0] : c.model === 'rgb' ? [c.r, c.g, c.b] : c.model === 'cmyk' ? [c.c, c.m, c.y].map((q) => (1 - q) * (1 - c.k)) : [0.5, 0.5, 0.5]);

const forEditor = (ring) => ({ closed: ring.closed, anchors: ring.anchors.map((a) => ({ x: a.p[0], y: a.p[1], ...(a.in ? { in: a.in } : {}), ...(a.out ? { out: a.out } : {}) })) });
export const setRings = (v, id, rings) => runner(v)('path.setAnchors', { id, subpaths: rings.map(forEditor) });

// ---- writing records --------------------------------------------------------------------------------------------------
const home = async (v) => {
  const found = await layerNamed(v, CHANGES);
  if (found) return found.id;
  const made = await runner(v)('layer.new', { name: CHANGES, below: true, visible: false });
  await runner(v)('layer.newSublayer', { parent: made.id, name: WAS });
  return made.id;
};
const keep = async (v, parentId, name, rings) => {
  const run = runner(v);
  await run('layer.setCurrent', { id: parentId });
  const p = await run('path.create', { anchors: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
  if (rings) await setRings(v, p.id, rings);
  await run('layer.setProps', { id: p.id, name });
};
// one change: items = [{ name, rings? }]
// New art does not go into a hidden layer, so the records layer is shown while it is written to, and hidden again. What
// did not arrive where it was sent is an error: a stray outline on the art would print.
const writing = async (v, work) => {
  const parent = await home(v);
  await runner(v)('layer.setProps', { id: parent, visible: true });
  try { return await work(parent); } finally { await runner(v)('layer.setProps', { id: parent, visible: false }); }
};
const keepAll = async (v, rowId, items) => {
  for (const item of items) await keep(v, rowId, item.name, item.rings);
  if (childrenOf(await nodeOf(v, rowId)).length < items.length) throw new Error('A change record could not be written.');
};
export const record = (v, kind, words, items) => writing(v, async (parent) => {
  const row = await runner(v)('layer.newSublayer', { parent, name: `${kind}|1|${words}`.slice(0, 500) });
  await keepAll(v, row.id, items);
});
const keepWas = (v, paths) => writing(v, async (parent) => {
  const was = childrenOf(await nodeOf(v, parent)).find((c) => c.name === WAS);
  const have = childrenOf(await nodeOf(v, was.id)).length;
  for (const p of paths) await keep(v, was.id, String(p.id), p.rings);
  if (childrenOf(await nodeOf(v, was.id)).length < have + paths.length) throw new Error('The outlines as traced could not be kept.');
});

// The art as it stands, kept in the changes layer under `name` ("keep: ..."), so a stage can be undone and redone.
export const keepArt = (v, name) => writing(v, async (parent) => {
  const art = await layerNamed(v, 'art');
  const kids = childrenOf(await nodeOf(v, art.id)).map((c) => c.id);
  const sub = await runner(v)('layer.newSublayer', { parent, name });
  if (kids.length) await runner(v)('layer.move', { ids: kids, target: sub.id, place: 'inside', copy: true });
  return sub.id;
});
export const dropKept = async (v, name) => {
  const layer = await layerNamed(v, CHANGES);
  const row = layer && childrenOf(await nodeOf(v, layer.id)).find((c) => c.name === name);
  if (row) await runner(v)('layer.delete', { id: row.id });
};
// the art is replaced by the copy kept under `name`
const restoreArt = async (v, name) => {
  const run = runner(v);
  const layer = await layerNamed(v, CHANGES);
  const row = layer && childrenOf(await nodeOf(v, layer.id)).find((c) => c.name === name);
  if (!row) throw new Error('The art as it was before the colours were made to meet is missing.');
  const art = await layerNamed(v, 'art');
  const old = childrenOf(await nodeOf(v, art.id)).map((c) => c.id);
  if (old.length) await run('edit.clear', { ids: old });
  const kids = childrenOf(await nodeOf(v, row.id)).map((c) => c.id);
  await run('layer.setCurrent', { id: art.id });
  if (kids.length) await run('layer.move', { ids: kids, target: art.id, place: 'inside', copy: true });
};

// ---- reading them -----------------------------------------------------------------------------------------------------
// -> { changes: [{ id, kind, words, on, items: [{ name, rings }] }], was: Map(object id -> rings) }
export const readAll = async (v) => {
  const layer = await layerNamed(v, CHANGES);
  const out = { changes: [], was: new Map() };
  if (!layer) return out;
  for (const row of childrenOf(await nodeOf(v, layer.id))) {
    const n = await nodeOf(v, row.id);
    const items = childrenOf(n).map((c) => ({ id: c.id, name: c.name || '', rings: pathsUnder(c)[0] ? pathsUnder(c)[0].rings : [] }));
    if (n.name === WAS) { for (const i of items) out.was.set(Number(i.name), i.rings); continue; }
    if (String(n.name).startsWith('keep: ')) continue;
    const [kind, on, ...words] = String(n.name).split('|');
    out.changes.push({ id: n.id, kind, on: on === '1', words: words.join('|'), items });
  }
  return out;
};
export const readChanges = async (v) => (await readAll(v)).changes.map(({ id, kind, on, words }) => ({ id, kind, on, words }));

const data = (item) => { try { return JSON.parse(item.name); } catch { return null; } };
const targetsOf = (change) => [...new Set(change.items.map((i) => (data(i) || {}).t).filter(Boolean))];

// an object's outline from how it was traced and the changes that are on
const stretchBack = (all) => {
  const c = all.changes.find((x) => x.kind === 'proportion');
  return c && !c.on ? data(c.items[0]) : null;
};
export const redrawn = (all, id) => {
  const on = (kind) => all.changes.filter((c) => c.on && c.kind === kind).flatMap((c) => c.items.map((i) => ({ ...data(i), rings: i.rings }))).filter((d) => d.t === id);
  const smooth = on('smooth')[0];
  let rings = smooth ? smooth.rings : all.was.get(id);
  if (!rings) throw new Error('The traced outline of a changed shape is missing.');
  rings = rings.map((ring, k) => {
    let out = ring;
    const shape = on('shape').find((d) => d.k === k);
    if (shape) out = ringOf(shape.spec);
    for (const d of on('size').filter((x) => x.k === k)) { const b = bounds(samples(out)); out = scaled(out, d.sx, d.sy, b.cx, b.cy); }
    for (const d of [...on('align'), ...on('space')].filter((x) => x.k === k)) out = moved(out, d.dx || 0, d.dy || 0);
    const p = stretchBack(all);
    if (p) out = scaled(out, 1 / p.kx, 1 / p.ky, p.cx, p.cy);
    return out;
  });
  return rings;
};

// ---- undo and redo ------------------------------------------------------------------------------------------------------
// The records name each shape by the id it had when it was traced. Later stages (closing the seams) rebuild shapes, so those ids
// can be gone. -> Map(recorded id -> the id of the art shape that is that shape now): the same id when it still exists, else
// the shape of the nearest position and size, each used once.
const currentIds = async (v, all) => {
  const art = await layerNamed(v, 'art');
  const here = art ? pathsUnder(await nodeOf(v, art.id)).filter((p) => p.rings.length) : [];
  const box = (rings) => bounds(rings.flatMap((r) => samples(r, 4)));
  const out = new Map(), free = new Map(here.map((p) => [p.id, p]));
  const lost = [];
  for (const [t, rings] of all.was) { if (free.has(t)) { out.set(t, t); free.delete(t); } else if (rings.length) lost.push([t, box(rings)]); }
  lost.sort((a, b) => b[1].w * b[1].h - a[1].w * a[1].h);
  for (const [t, b] of lost) {
    let best = null;
    for (const [id, p] of free) {
      const c = box(p.rings), d = Math.hypot(c.cx - b.cx, c.cy - b.cy) + Math.abs(c.w - b.w) + Math.abs(c.h - b.h);
      if (!best || d < best.d) best = { id, d };
    }
    if (best) { out.set(t, best.id); free.delete(best.id); }
  }
  return out;
};

export const setChange = async (v, id, on) => {
  const run = runner(v);
  await hideChange(v);
  let all = await readAll(v);
  const change = all.changes.find((c) => c.id === id);
  if (!change || change.on === on) return;
  // the stage that makes colours meet works on the finished art, so it is undone first and redone last
  if (change.kind !== 'seams' && change.kind !== 'seams-open' && all.changes.some((c) => c.kind === 'seams' && c.on)) {
    throw new Error('Undo "Colours made to meet" first, then this change.');
  }
  await run('layer.setProps', { id, name: `${change.kind}|${on ? 1 : 0}|${change.words}` });
  change.on = on;
  if (change.kind === 'seams') { await restoreArt(v, on ? 'keep: seams after' : 'keep: seams before'); return; }
  if (change.kind === 'seams-open') return;
  if (change.kind === 'proportion') {
    const { kx, ky, cx, cy } = data(change.items[0]);
    const ids = [];
    for (const name of ['art', 'lettering']) {
      const layer = await layerNamed(v, name);
      if (layer) ids.push(...childrenOf(await nodeOf(v, layer.id)).map((c) => c.id));
    }
    if (ids.length) await run('object.scale', { ids, sx: 100 * (on ? kx : 1 / kx), sy: 100 * (on ? ky : 1 / ky), origin: [cx, cy] });
    await run('select.none');
    return;
  }
  if (change.kind === 'lettering') {
    const { line, copies } = data(change.items[0]);
    // undone: the new type for this line is hidden and the traced letters are brought back onto the art
    await run('layer.setProps', { id: line, visible: on });
    if (!on) {
      const art = await layerNamed(v, 'art');
      const made = await run('layer.newSublayer', { parent: art.id, name: `traced letters ${id}` });
      await run('layer.move', { ids: copies, target: made.id, place: 'inside', copy: true });
    } else {
      const art = await layerNamed(v, 'art');
      const back = childrenOf(await nodeOf(v, art.id)).find((c) => c.name === `traced letters ${id}`);
      if (back) await run('layer.delete', { id: back.id });
    }
    return;
  }
  const now = await currentIds(v, all);
  for (const t of targetsOf(change)) if (all.was.has(t) && now.has(t)) await setRings(v, now.get(t), redrawn(all, t));
};

// ---- showing one --------------------------------------------------------------------------------------------------------
// The outline as it was is drawn thin and bright over the art as it is now, with the view brought to it.
export const showChange = async (v, id) => {
  const run = runner(v);
  await hideChange(v);
  const all = await readAll(v);
  const change = all.changes.find((c) => c.id === id);
  if (!change) return;
  if (change.kind === 'seams') return;
  const top = await run('layer.new', { name: SHOW_LAYER, top: true });
  await run('layer.setCurrent', { id: top.id });
  if (change.kind === 'seams-open') {
    const spots = change.items.map((i) => data(i)).filter(Boolean);
    const made = [];
    for (const d of spots) {
      const p = await run('path.create', { anchors: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
      await setRings(v, p.id, [ringOf({ type: 'circle', cx: d.x, cy: d.y, w: 4, h: 4, r: 2, dir: 1 })]);
      made.push(p.id);
    }
    if (made.length) { await run('paint.setFill', { ids: made, none: true }); await run('paint.setStroke', { ids: made, color: SHOW_COLOR }); }
    await run('select.none');
    if (spots.length) await run('view.setZoom', { zoom: 1200, center: [spots[0].x, spots[0].y] });
    return;
  }
  const pts = [], made = [];
  const rings = change.kind === 'lettering' || change.kind === 'proportion' ? [] : change.items.flatMap((i) => {
    const d = data(i), was = d && all.was.get(d.t);
    return !was ? [] : d.k === undefined ? was : [was[d.k]];
  });
  for (const ring of rings.filter(Boolean)) {
    const p = await run('path.create', { anchors: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
    await setRings(v, p.id, [ring]);
    made.push(p.id);
    pts.push(...samples(ring));
  }
  let b = pts.length ? bounds(pts) : null;
  if (change.kind === 'lettering') {
    const n = await run('document.node', { id: data(change.items[0]).line, summary: true, depth: 0 });
    if (n.bounds) b = { cx: n.bounds.x + n.bounds.width / 2, cy: n.bounds.y + n.bounds.height / 2, w: n.bounds.width, h: n.bounds.height };
  }
  if (made.length) {
    await run('paint.setFill', { ids: made, none: true });
    await run('paint.setStroke', { ids: made, color: SHOW_COLOR });
  }
  await run('select.none');
  if (b) await run('view.setZoom', { zoom: Math.min(2400, Math.max(300, 36000 / Math.max(b.w, b.h, 1))), center: [b.cx, b.cy] });
};
export const hideChange = async (v) => {
  for (const l of (await topLayers(v)).filter((x) => x.name === SHOW_LAYER)) await v.execute('layer.delete', { id: l.id });
};

// ---- making them ----------------------------------------------------------------------------------------------------------
// Run once on a freshly traced art layer, or only on the shapes in `only` (ids the artist selected). -> [{ kind, words }] of what was changed.
export const tidyArt = async (v, only = null) => {
  const run = runner(v);
  const art = await layerNamed(v, 'art');
  if (!art) return [];
  const roots = only && only.length ? only : childrenOf(await nodeOf(v, art.id)).map((c) => c.id);
  const paths = [];
  for (const id of roots) pathsUnder(await nodeOf(v, id), null, false, paths);
  if (!paths.length) return [];
  const made = [];
  const note = async (kind, words, items) => { await record(v, kind, words, items); made.push({ kind, words }); };

  // 3. true shapes
  const found = [];
  for (const p of paths) p.rings.forEach((ring, k) => { const spec = shapeOf(ring) || shapeOf(ring, true); if (spec) found.push({ t: p.id, k, spec, colour: p.colour, inCompound: p.inCompound }); });
  const shapes = sameShapes(found);
  // said so an artist can tell two alike apart: its colour (or that it is an opening in one) and where it is on the part
  const named = (g) => {
    const own = g.members.find((m) => !m.inCompound);
    const colour = colourWord(rgbOf((own || g.members[0]).colour));
    const what = g.spec.type === 'rect' ? (g.spec.r ? 'rounded rectangle' : 'rectangle') : g.spec.type;
    const b = art.bounds, fx = (g.spec.cx - b.x) / b.width, fy = (g.spec.cy - b.y) / b.height;
    const where = g.spec.w > 0.8 * b.width ? '' : [fy < 0.34 ? 'top' : fy > 0.66 ? 'bottom' : 'middle', fx < 0.34 ? 'left' : fx > 0.66 ? 'right' : 'centre'].join(' ').replace('middle centre', 'middle');
    const thing = own ? `${colour} ${what}` : `${what} edge in the ${colour}`;
    // the second pass took it: its edge was lumpy, though the shape as a whole is round
    const lumpy = g.members.filter((m) => m.spec.loose);
    const second = lumpy.length ? ` (second pass: ${lumpy.length > 1 ? 'edges' : 'its edge'} up to ${(Math.max(...lumpy.map((m) => m.spec.off)) / 72).toFixed(4)} in out of round)` : '';
    return `${thing[0].toUpperCase()}${thing.slice(1)}${where ? `, ${where},` : ''} redrawn as a true ${what}${second}`;
  };
  const artists = likeAnArtist(shapes, art.bounds.width);

  // 5. everything else: smoother, with fewer points, never further than SMOOTH_PT from the trace
  const taken = new Set(found.map((f) => `${f.t}.${f.k}`));
  const tempLayer = await run('layer.new', { name: 'smoothing', top: true });
  await run('layer.move', { ids: roots, target: tempLayer.id, place: 'inside', copy: true });
  const copies = pathsUnder(await nodeOf(v, tempLayer.id));
  const smoothed = [];
  if (copies.length === paths.length) {
    await run('select.set', { ids: copies.map((c) => c.id) });
    await run('object.path.simplify', { tolerance: SMOOTH_PT, cornerAngle: 30, wholePaths: true });
    const after = new Map(pathsUnder(await nodeOf(v, tempLayer.id)).map((p) => [p.id, p]));
    paths.forEach((p, i) => {
      const simple = after.get(copies[i].id);
      if (!simple || simple.rings.length !== p.rings.length) return;
      let before = 0, now = 0, level = 0, changed = false;
      const rings = p.rings.map((was, k) => {
        if (taken.has(`${p.id}.${k}`) || !was.closed) return was;
        const s = simple.rings[k];
        const smoother = s.anchors.length <= 0.8 * was.anchors.length && apartBy(was, s) <= 2 * SMOOTH_PT ? s : was;
        const flat = levelled(smoother);
        if (smoother === was && !flat.count) return was;
        before += was.anchors.length; now += smoother.anchors.length; level += flat.count; changed = true;
        return flat.ring;
      });
      if (changed) smoothed.push({ t: p.id, rings, before, now, level, colour: colourWord(rgbOf(p.colour)) });
    });
  }
  await run('layer.delete', { id: tempLayer.id });
  await run('select.none');

  const touched = new Set([...found.map((f) => f.t), ...smoothed.map((s) => s.t)]);
  if (!touched.size) return [];
  await keepWas(v, paths.filter((p) => touched.has(p.id)));

  for (const colour of [...new Set(smoothed.map((s) => s.colour))]) {
    const mine = smoothed.filter((s) => s.colour === colour);
    const sum = (key) => mine.reduce((n, s) => n + s[key], 0);
    const words = [sum('before') > sum('now') ? `smoothed, ${sum('before')} points down to ${sum('now')}` : '', sum('level') ? `${sum('level')} line${sum('level') > 1 ? 's' : ''} made exactly level or upright` : ''].filter(Boolean).join('; ');
    await note('smooth', `${colour[0].toUpperCase()}${colour.slice(1)} outlines ${words}`, mine.map((s) => ({ name: JSON.stringify({ t: s.t }), rings: s.rings })));
  }
  const short = (spec) => Object.fromEntries(Object.entries(spec).filter(([k]) => k !== 'off' && k !== 'loose').map(([k, val]) => [k, typeof val === 'number' ? +val.toFixed(3) : val]));
  for (const g of shapes) await note('shape', named(g), g.members.map((m) => ({ name: JSON.stringify({ t: m.t, k: m.k, spec: short(g.spec) }) })));
  for (const c of artists) {
    await note(c.kind, c.what, c.moves.flatMap(({ shape, ...by }) => shapes[shape].members.map((m) => ({ name: JSON.stringify({ t: m.t, k: m.k, ...short(by) }) }))));
  }
  const all = await readAll(v);
  for (const id of touched) await setRings(v, id, redrawn(all, id));
  await run('select.none');
  return made;
};

// Step 1 happens before tracing (picture_art.py): the picture was not stretched to the die's shape. Recorded so it can be.
export const recordProportion = async (v, [kx, ky]) => {
  const art = await layerNamed(v, 'art');
  if (!art || !art.bounds) return;
  const b = art.bounds;
  await record(v, 'proportion', 'Art kept in its own proportions, not stretched to the die (circles stay round)',
    [{ name: JSON.stringify({ kx, ky, cx: b.x + b.width / 2, cy: b.y + b.height / 2 }) }]);
};

// New type the artist accepted: one undoable change per line. `lines` are their words, in the order the type was made.
export const recordLettering = async (v, lines) => {
  const layer = await layerNamed(v, 'lettering'), before = await layerNamed(v, 'traced before');
  if (!layer || !before) return;
  const type = pathsUnderTop(await nodeOf(v, layer.id));
  if (type.length !== lines.length) return;
  const traced = [];
  const walk = async (n) => {
    for (const c of childrenOf(n)) {
      if (c.kind && (c.kind.type === 'group' || c.kind.type === 'layer')) await walk(c);
      else traced.push({ id: c.id, b: (await v.execute('document.node', { id: c.id, summary: true, depth: 0 })).bounds, word: colourWord(rgbOf((pathsUnder(c)[0] || {}).colour)) });
    }
  };
  await walk(await nodeOf(v, before.id));
  for (let i = 0; i < type.length; i += 1) {
    const box = (await v.execute('document.node', { id: type[i].id, summary: true, depth: 0 })).bounds;
    if (!box) continue;
    const pad = 0.1 * Math.min(box.width, box.height);
    const inside = (b) => b && b.x >= box.x - pad && b.y >= box.y - pad && b.x + b.width <= box.x + box.width + pad && b.y + b.height <= box.y + box.height + pad;
    const copies = traced.filter((t) => inside(t.b)).map((t) => t.id);
    await record(v, 'lettering', `New type in place of the traced letters: ${lines[i]}`, [{ name: JSON.stringify({ line: type[i].id, copies }) }]);
  }
};
// the placed type's own paths (one per line), through whatever groups the placing made
const pathsUnderTop = (n, out = []) => {
  for (const c of childrenOf(n)) {
    if (c.kind && (c.kind.type === 'group' || c.kind.type === 'layer')) pathsUnderTop(c, out);
    else out.push(c);
  }
  return out;
};
