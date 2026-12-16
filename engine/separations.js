// Screen separations on the one-up proof: a copy of the art split into one sublayer per ink (only what shows of each
// colour), plus a trap wherever two inks meet. The lighter ink grows under the darker one, which keeps its true edge; the
// artist can flip any pair. All of it is PGA's own geometry (Pathfinder Merge and Trap) and fixed rules.
//
// The inks are stacked darkest on top on the "separations" layer. The traps are a layer of their own, "traps", just under
// it, with one sublayer per ink that grows, so a trap lies UNDER the darker ink, which covers it and keeps its edge, and
// one switch (the layer) turns all trapping off (a digital job) or on (screen). Every ink and its traps carry the same spot
// swatch, and darker inks are set to overprint, so that plates output by colour keep the traps under them.
// The art itself is not touched: it is switched off underneath as the original, and what is on screen (and stepped) is the
// trapped separations. When something could not be separated, the art stays on and the separations are switched off.
// Everything lives in the document, so it is saved with the proof.

import { despurShapes, screenOf, stripDots } from './straighten.js';

export const TRAP_IN = 0.005;                    // how far an ink reaches under its neighbour
const TRAP_PT = TRAP_IN * 72;
const SAME_INK = 8;                              // colours this close (CIE Delta E) are one ink
const NEAR_SWATCH = 40;                          // a named colour's swatch this close to an art colour names it
const SHOW_LAYER = 'trap highlight';
const SHOW_COLOR = '#ff6a00';
const TRAP_NAME = /^trap: (.+) under (.+?)( \(undone\))?$/;
export const TRAPS = 'traps';                    // the layer of its own; "traps (on)" while hidden along with the separations
const trapName = (from, into, undone) => `trap: ${from} under ${into}${undone ? ' (undone)' : ''}`;

const rgbOfHex = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const hexOf = (rgb) => `#${rgb.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('')}`;
const rgbOfLab = ({ l, a, b }) => {
  const y = (l + 16) / 116, back = (t) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const X = 0.9505 * back(y + a / 500), Y = back(y), Z = 1.089 * back(y - b / 200);
  return [3.2406 * X - 1.5372 * Y - 0.4986 * Z, -0.9689 * X + 1.8758 * Y + 0.0415 * Z, 0.0557 * X - 0.204 * Y + 1.057 * Z]
    .map((v) => Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)));
};
const rgbOf = (c) => {
  if (!c) return null;
  if (c.model === 'lab') return rgbOfLab(c);
  if (c.model === 'rgb') return [c.r, c.g, c.b];
  if (c.model === 'cmyk') return [c.c, c.m, c.y].map((v) => (1 - v) * (1 - c.k));
  if (c.model === 'gray') { const v = 1 - (c.k ?? c.gray ?? 0); return [v, v, v]; }
  return null;
};
const lab = (rgb) => {
  const [r, g, b] = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.9505), y = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.089);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
};
const apart = (a, b) => Math.hypot(...lab(a).map((v, i) => v - lab(b)[i]));
const plain = (rgb) => {                         // black and white by any of their spellings
  const [L, a, b] = lab(rgb), chroma = Math.hypot(a, b);
  if (chroma < 8 && L < 22) return 'Black';
  if (chroma < 6 && L > 95) return 'White';
  return '';
};
const shortName = (swatch) => swatch.replace(/^PANTONE /i, 'PMS ').replace(/ C$/, '');

const runner = (v) => (id, params) => v.execute(id, params || {});
const swatchList = async (v) => (await runner(v)('swatch.list')).swatches || [];
const swatchColours = (list) => new Map(list.filter((s) => s.hex).map((s) => [s.name, rgbOfHex(s.hex)]));
const colourOf = (paint, swatches) => (paint ? (paint.swatch && swatches.get(paint.swatch)) || rgbOf(paint.color) : null);
const nodeOf = (v, id) => v.execute('document.node', { id });
const childrenOf = (n) => (n.kind && n.kind.children) || n.children || [];
const topLayers = async (v) => (await v.request('document.inspect', {})).layers || [];
const named = (layers, re) => layers.find((l) => re.test(l.name));
const trapsOf = (layers) => named(layers, /^traps( \(on\))?$/i);
const trapsOn = (l) => !!l && (l.visible !== false || /\(on\)$/i.test(l.name));

// the painted objects under a node (a compound path counts as one)
const leaves = (n, out = []) => {
  const kids = childrenOf(n);
  if (!kids.length || (n.kind && n.kind.type === 'compound')) out.push(n);
  else kids.forEach((c) => leaves(c, out));
  return out;
};
const paintOf = (n, kind) => ((n.appearance && n.appearance.items) || []).filter((i) => i.kind === kind && i.paint && i.paint.type !== 'none').map((i) => i.paint)[0];

// One trap: `from` grows under `into`. Their paint is swapped for white and black on throwaway copies, so the direction
// is ours and not decided by how light the inks look. -> the new object's id, or null when the two never meet.
// A mitered corner sharper than the limit is bevelled. A high limit (100) made every sharp corner of the grown ink run out to a
// needle, and the darker ink grown by the same rule has the same needle, so cutting one to the other kept it (measured on a production
// decal drawing: 60 sharp points on the traps against 18 at limit 4, the rest being real points of the art). At 4 a corner under
// about 29 degrees is bevelled: the trap stops short of the tip by less than its own width, which is invisible.
const TRAP_MITER = 4;
// A trap never prints where a third ink shows: the two inks' reaches can meet across a thin keyline of another colour (red and
// black .008" apart with yellow between), which would leave a hairline of the lighter ink floating on it.
const makeTrap = async (v, from, into, others = []) => {
  const run = runner(v);
  // a dot screen is not trapped (uniting and growing thousands of dots is what hung the editor); the solid shapes in the same
  // ink are, with the dots taken off copies of them
  const fromSolid = await screenOf(v, from.id, from.ids), intoSolid = await screenOf(v, into.id, into.ids);
  const fromIds = fromSolid || from.ids, intoIds = intoSolid || into.ids;
  if (!fromIds.length || !intoIds.length || fromIds.length > 400 || intoIds.length > 400) return null;
  const layer = trapsOf(await topLayers(v));
  if (!layer) throw new Error('There is no "traps" layer: separate again.');
  const dark = (await run('edit.duplicate', { ids: intoIds })).ids;
  const light = (await run('edit.duplicate', { ids: fromIds })).ids;
  if (intoSolid) await stripDots(v, dark);
  if (fromSolid) await stripDots(v, light);
  // the trap goes into its ink's sublayer of the traps layer, painted like that ink, overprinting
  const placeTrap = async (first) => {
    let made = first;
    const third = [];
    for (const ink of others) third.push(...((await screenOf(v, ink.id, ink.ids)) || ink.ids));
    // nothing can be written into a hidden layer: show it while the trap goes in
    const wasShown = layer.visible !== false;
    if (!wasShown) await run('layer.setProps', { id: layer.id, visible: true });
    try {
      let sub = childrenOf(await nodeOf(v, layer.id)).find((c) => c.name === from.name);
      if (!sub) sub = await run('layer.newSublayer', { parent: layer.id, name: from.name });
      await run('layer.move', { ids: [made], target: sub.id, place: 'inside' });
      if (third.length && third.length <= 400) {
        // copies of the other inks go in above the trap, as one shape, and are taken out of it
        let cut = (await run('edit.duplicate', { ids: third })).ids;
        if (cut.length > 1) { await run('select.set', { ids: cut }); cut = (await run('object.pathfinder.unite', {})).ids; }
        await run('layer.move', { ids: cut, target: sub.id, place: 'inside' });
        await run('select.set', { ids: [made, ...cut] });
        let r = null;
        try { r = await run('object.pathfinder.minusFront', {}); }
        catch (e) {
          if (!/empty/i.test(e.message)) throw e;
          for (const id of [...cut, first]) { try { await run('edit.clear', { ids: [id] }); } catch { /* used up */ } }
        }
        made = (r && r.ids && r.ids[0]) || null;
        if (!made) return null;                      // all of it lay on other inks: these two do not meet
      }
      await run('paint.setFill', { ids: [made], ...(from.swatch ? { swatch: from.swatch } : { color: from.hex }) });
      await run('attributes.set', { ids: [made], overprintFill: true });
      await run('layer.setProps', { id: made, name: trapName(from.name, into.name) });
    } finally {
      if (!wasShown) await run('layer.setProps', { id: layer.id, visible: false });
    }
    return made;
  };
  let made = null;
  const gone = async (ids) => { for (const id of ids) { if (id === made) continue; try { await run('edit.clear', { ids: [id] }); } catch { /* already used up by an operation */ } } };
  // Pathfinder Trap: a band along the shared edge. Used when an ink is too complex to grow (a halftone of thousands of dots).
  const bandTrap = async () => {
    const dk = (await run('edit.duplicate', { ids: intoIds })).ids, lt = (await run('edit.duplicate', { ids: fromIds })).ids;
    if (intoSolid) await stripDots(v, dk);
    if (fromSolid) await stripDots(v, lt);
    try {
      await run('paint.setFill', { ids: dk, color: '#000000' });
      await run('paint.setFill', { ids: lt, color: '#ffffff' });
      const r = await run('object.pathfinder.trap', { ids: [...dk, ...lt], thickness: TRAP_PT, tintReduction: 100 });
      return (r && r.ids && r.ids[0]) || null;
    } catch (e) {
      if (!/trap/i.test(e.message)) throw e;       // "no traps": these two inks do not meet
      return null;
    } finally { await gone([...dk, ...lt]); }
  };
  const pieces = async (ids) => { let n = 0; for (const id of ids) { const walk = (y) => { const k = y.kind || {}; if (k.path) n += k.path.subpaths.length; (k.children || []).forEach(walk); }; walk(await nodeOf(v, id)); } return n; };
  // a halftone (thousands of dots) is a screen, not a flat colour: it is not trapped (an artist does not trap dots), and trying
  // takes minutes
  if ((await pieces(light)) > 400) { await gone([...dark, ...light]); return null; }
  try {
    // The trap IS the lighter ink traced outward: the lighter ink as one shape, grown by the trap width with sharp (mitered)
    // corners, then cut to what lies under the darker ink. It sits under the darker ink, which covers it and keeps its edge, and
    // it reaches past a pointed tip as a pointed tip does.
    const one = async (ids) => { if (ids.length === 1) return ids[0]; await run('select.set', { ids }); return (await run('object.pathfinder.unite', {})).ids[0]; };
    const L = await one(light), D = await one(dark);
    await run('select.set', { ids: [L] });
    let grown = null;
    try { grown = (await run('object.path.offsetPath', { offset: TRAP_PT, joins: 'miter', miterLimit: TRAP_MITER })).ids[0]; }
    catch (e) { if (!/complex|too (many|large)/i.test(e.message)) throw e; }
    if (grown) {
      await gone([L]);
      // cut to the darker ink grown by the same width, not to the darker ink alone: a corner of the darker ink's opening that
      // pokes past the lighter ink's corner is covered by the trap too (paper would show there otherwise)
      let darkReach = D;
      try { await run('select.set', { ids: [D] }); darkReach = (await run('object.path.offsetPath', { offset: TRAP_PT, joins: 'miter', miterLimit: TRAP_MITER })).ids[0]; }
      catch { darkReach = D; }                            // too complex to grow: the darker ink as it is
      await run('select.set', { ids: [grown, darkReach] });
      try {
        const r = await run('object.pathfinder.intersect', {});
        made = (r && r.ids && r.ids[0]) || null;
      } catch (e) {
        if (!/empty|nothing|no (result|overlap|object)|intersect/i.test(e.message)) throw e;       // the two inks do not meet
      }
      await gone([D, grown, darkReach]);
    } else {
      await gone([L, D]);
      made = await bandTrap();                      // too complex to grow: the band along the shared edge instead
    }
  } finally {
    await gone([...dark, ...light]);
  }
  if (!made) return null;
  try { await despurShapes(v, [made]); } catch { /* the trap stays as it was */ }
  return placeTrap(made);
};

// What the document holds: { inks: [{ name, id, ids, hex, swatch, light }], traps: [{ id, from, into, on, shown }], on }
// or null when it has not been separated. `on`: not undone by itself. The whole set can also be switched off (`on` of
// the result), as it is on a digital job.
export const readSeparations = async (v) => {
  const layers = await topLayers(v);
  const sep = named(layers, /^separations$/i);
  if (!sep) return null;
  const inks = [], traps = [];
  const swatches = swatchColours(await swatchList(v));
  for (const child of childrenOf(await nodeOf(v, sep.id))) {
    const row = await nodeOf(v, child.id);
    if (/^traps$/i.test(row.name)) continue;          // separations made before traps went under the inks: separate again
    const own = [];
    for (const c of childrenOf(row)) {
      const m = TRAP_NAME.exec(c.name || '');
      if (m) traps.push({ id: c.id, from: m[1], into: m[2], on: !m[3], shown: c.visible !== false });
      else own.push(c);
    }
    const paint = own.flatMap((c) => leaves(c)).map((p) => paintOf(p, 'fill')).find(Boolean);
    const named = /^Colour (#[0-9a-f]{6})$/i.exec(row.name || '');      // an ink that is only a bitmap has no paint to read
    const rgb = colourOf(paint, swatches) || (named ? rgbOfHex(named[1]) : [0.5, 0.5, 0.5]);
    inks.push({ name: row.name, id: row.id, ids: own.map((c) => c.id), hex: hexOf(rgb), swatch: (paint && paint.swatch) || '', light: lab(rgb)[0] });
  }
  // the list stays put when a pair is flipped: it is ordered by which two inks, not by which way round
  const at = (name) => inks.findIndex((i) => i.name === name);
  const key = (t) => { const [a, b] = [at(t.from), at(t.into)].sort((x, y) => x - y); return a * 1000 + b; };
  traps.sort((x, y) => key(x) - key(y));
  // the traps layer (proofs made before it was a layer of its own held each trap in its ink's sublayer)
  const tl = trapsOf(layers);
  if (tl) {
    for (const row of childrenOf(await nodeOf(v, tl.id))) {
      for (const c of childrenOf(await nodeOf(v, row.id))) {
        const m = TRAP_NAME.exec(c.name || '');
        if (m) traps.push({ id: c.id, from: m[1], into: m[2], on: !m[3], shown: c.visible !== false });
      }
    }
  }
  traps.sort((x, y) => key(x) - key(y));
  const wanted = traps.filter((t) => t.on);
  return { id: sep.id, trapsId: tl ? tl.id : null, inks, traps, on: tl ? trapsOn(tl) : !wanted.length || wanted.some((t) => t.shown) };
};

// Put the art and lettering back on screen in place of the separations (to change them, or to separate them again).
export const showArt = async (v) => {
  const layers = await topLayers(v);
  for (const l of [named(layers, /^art$/i), named(layers, /^lettering$/i)]) if (l) await v.execute('layer.setProps', { id: l.id, visible: true });
  const sep = named(layers, /^separations$/i);
  if (sep) await v.execute('layer.setProps', { id: sep.id, visible: false });
  // the traps go with them (they would show over the art), remembering that they were on
  const tl = trapsOf(layers);
  if (tl && tl.visible !== false) await v.execute('layer.setProps', { id: tl.id, name: `${TRAPS} (on)`, visible: false });
};

// Build (or rebuild) the separations from the art and lettering layers. Pairs the artist had flipped or undone stay so.
// opts: spots = the PMS swatch names to match, white = white prints as an ink. -> { notes, complete }
export const separate = async (v, { spots = [], white = false, traps = true } = {}) => {
  const run = runner(v), notes = [];
  await hideTrap(v);
  const had = await readSeparations(v);
  if (had) await showArt(v);                          // it was switched off under them
  let layers = await topLayers(v);
  const old = named(layers, /^separations$/i);
  if (old) await run('layer.delete', { id: old.id });
  const oldTraps = trapsOf(layers);
  if (oldTraps) await run('layer.delete', { id: oldTraps.id });
  const sources = [named(layers, /^art$/i), named(layers, /^lettering$/i)].filter((l) => l && l.visible !== false && l.bounds && l.bounds.width > 0);
  if (!sources.length) throw new Error('There is no art on the "art" layer to separate.');
  await run('layer.setCurrent', { id: sources[sources.length - 1].id });
  // the traps are a layer of their own, just under the separations
  const under = await run('layer.new', { name: TRAPS });
  await run('layer.setCurrent', { id: under.id });
  const sep = await run('layer.new', { name: 'separations' });
  let complete = false;
  try {
    complete = await fillSeparations(v, sep, sources, { spots, white }, notes);
  } catch (e) {                                       // half a separation is worse than none
    await run('layer.delete', { id: sep.id }).catch(() => {});
    await run('layer.delete', { id: under.id }).catch(() => {});
    throw e;
  }
  if (had) await keepChoices(v, had);
  if (complete) for (const s of sources) await run('layer.setProps', { id: s.id, visible: false });
  else {
    await run('layer.setProps', { id: sep.id, visible: false });
    notes.push('The separations could not hold everything on the art, so the art is what is shown; the "separations" layer is switched off.');
  }
  // trapping is on by default for every job (the layer stays, so one click turns it off); a rebuilt proof keeps whichever the
  // artist left it at
  const master = had ? had.on : traps;
  await setAllTraps(v, master);
  if (!had && !master && (await readSeparations(v)).traps.some((t) => t.on)) notes.push('Digital job: the traps are made but switched off (the "traps" layer). Turn them on if it runs on screen.');
  await run('select.none');
  return { notes, complete };
};

// what the artist decided about a pair carries over to the new separations
const keepChoices = async (v, had) => {
  for (const was of had.traps) {
    let now = (await readSeparations(v)).traps.find((t) => (t.from === was.from && t.into === was.into) || (t.from === was.into && t.into === was.from));
    if (!now) continue;
    if (now.from !== was.from) now = await flipTrap(v, now);
    if (now.on !== was.on) await setTrap(v, now, was.on);
  }
};

const clipped = (n) => !!(n.kind && n.kind.clip === true) || childrenOf(n).some(clipped);

const fillSeparations = async (v, sep, sources, { spots, white }, notes) => {
  const run = runner(v);
  for (const s of sources) {
    const kids = childrenOf(await nodeOf(v, s.id)).filter((c) => c.visible !== false).map((c) => c.id);
    if (kids.length) await run('layer.move', { ids: kids, target: sep.id, place: 'inside', copy: true });
  }

  const hasClips = clipped(await nodeOf(v, sep.id));
  if (hasClips) notes.push('The art has clipping masks: check the separations against the art.');
  // type and strokes become filled shapes; what has no single flat colour cannot be separated and is left out
  const all = async () => leaves(await nodeOf(v, sep.id)).filter((n) => n.id !== sep.id);
  const hidden = (await all()).filter((n) => n.visible === false);
  if (hidden.length) await run('edit.clear', { ids: hidden.map((n) => n.id) });
  const type = (await all()).filter((n) => /text|type/i.test(n.kind.type));
  if (type.length) { await run('select.set', { ids: type.map((n) => n.id) }); await run('type.createOutlines'); }
  const stroked = (await all()).filter((n) => paintOf(n, 'stroke'));
  if (stroked.length) { await run('select.set', { ids: stroked.map((n) => n.id) }); await run('object.path.outlineStroke'); }
  const images = [], blends = [], flat = [], pictures = [], bitTraps = [];
  const list = await swatchList(v), colours = swatchColours(list);
  for (const n of await all()) {
    const paint = paintOf(n, 'fill');
    const stencil = /image/i.test(n.kind.type) && /^stencil (#[0-9a-f]{6})$/i.exec(n.name || '');
    const trapped = /image/i.test(n.kind.type) && /^trapstencil (#[0-9a-f]{6}) (#[0-9a-f]{6})$/i.exec(n.name || '');
    if (trapped) bitTraps.push({ id: n.id, from: trapped[1].toLowerCase(), into: trapped[2].toLowerCase() });
    else if (stencil) pictures.push({ id: n.id, hex: stencil[1].toLowerCase() });
    else if (/image/i.test(n.kind.type)) images.push(n.id);
    else if (colourOf(paint, colours)) flat.push({ id: n.id, rgb: colourOf(paint, colours) });
    else if (paint) blends.push(n.id);
  }
  if (images.length || blends.length) await run('edit.clear', { ids: [...images, ...blends] });
  const lost = [images.length && `${images.length} picture${images.length > 1 ? 's' : ''}`, blends.length && `${blends.length} gradient or pattern fill${blends.length > 1 ? 's' : ''}`].filter(Boolean);
  if (lost.length) notes.push(`Left out of the separations (no single flat colour): ${lost.join(' and ')}.`);
  if (!flat.length && !pictures.length) throw new Error('There are no flat colours on the art to separate.');

  // one ink per colour
  const inks = [];
  for (const f of flat) {
    const kind = plain(f.rgb);
    let ink = inks.find((i) => (kind ? i.kind === kind : !i.kind && apart(i.rgb, f.rgb) < SAME_INK));
    if (!ink) { ink = { kind, rgb: f.rgb, name: kind, swatch: '', ids: [] }; inks.push(ink); }
    ink.ids.push(f.id);
  }
  // a bitmap in one ink belongs to that ink: it joins the ink of its colour, or makes one. It is carried as it is.
  for (const pic of pictures) {
    const rgb = rgbOfHex(pic.hex);
    const kind = plain(rgb);
    let ink = inks.find((i) => (kind ? i.kind === kind : !i.kind && apart(i.rgb, rgb) < SAME_INK));
    if (!ink) { ink = { kind, rgb, name: kind, swatch: '', ids: [] }; inks.push(ink); }
    (ink.pictures = ink.pictures || []).push(pic.id);
    (ink.hexes = ink.hexes || []).push(pic.hex);
  }
  // name them from the job's PMS swatches: closest pairs first, each swatch once
  const wanted = list.filter((s) => s.hex && (spots.length ? spots.includes(s.name) : s.spot && !s.group && /^PANTONE/i.test(s.name)));
  const pairs = inks.filter((i) => !i.kind).flatMap((ink) => wanted.map((s) => ({ ink, s, d: apart(ink.rgb, rgbOfHex(s.hex)) }))).sort((a, b) => a.d - b.d);
  for (const { ink, s, d } of pairs) {
    if (d > NEAR_SWATCH || ink.swatch || inks.some((i) => i.swatch === s.name)) continue;
    ink.swatch = s.name; ink.name = shortName(s.name); ink.rgb = rgbOfHex(s.hex);
  }
  for (const ink of inks) {
    if (!ink.name) { ink.name = `Colour ${hexOf(ink.rgb)}`; ink.unmatched = true; }
    if (ink.kind) ink.rgb = ink.kind === 'Black' ? [0.137, 0.122, 0.125] : [1, 1, 1];
    if (ink.ids.length) await run('paint.setFill', { ids: ink.ids, ...(ink.swatch ? { swatch: ink.swatch } : { color: hexOf(ink.rgb) }) });
  }
  const unused = wanted.filter((s) => spots.length && !inks.some((i) => i.swatch === s.name)).map((s) => shortName(s.name));
  if (unused.length) notes.push(`Named colours not found in the art: ${unused.join(', ')}.`);

  // only what shows of each colour
  const vectors = (await all()).filter((n) => ![...pictures, ...bitTraps].some((p) => p.id === n.id)).map((n) => n.id);
  if (vectors.length) await run('object.pathfinder.merge', { ids: vectors });
  const shown = new Map(inks.map((i) => [i, []]));
  for (const n of await all()) {
    const paint = paintOf(n, 'fill');
    const rgb = colourOf(paint, colours);
    if (!rgb) continue;
    const ink = paint.swatch && inks.find((i) => i.swatch === paint.swatch)
      || inks.reduce((best, i) => (apart(i.rgb, rgb) < apart(best.rgb, rgb) ? i : best), inks[0]);
    shown.get(ink).push(n.id);
  }
  const placed = new Set([...shown.values()].flat());
  const missed = (await all()).filter((n) => paintOf(n, 'fill') && !placed.has(n.id));
  if (missed.length) throw new Error(`${missed.length} shapes could not be given an ink, so nothing was separated.`);
  const rest = childrenOf(await nodeOf(v, sep.id)).map((c) => c.id);
  // a sublayer per ink, the darkest on top, which is how the overlaps print
  // darkest on top, and the inks that are bitmaps above all of those: in the art they sit on top of the shapes
  const used = inks.filter((i) => shown.get(i).length || i.pictures).sort((a, b) => !!a.pictures - !!b.pictures || lab(b.rgb)[0] - lab(a.rgb)[0]);
  for (const ink of used) {
    const sub = await run('layer.newSublayer', { parent: sep.id, name: ink.name });
    const members = [...shown.get(ink), ...(ink.pictures || [])];
    await run('layer.move', { ids: members, target: sub.id, place: 'inside' });
    ink.id = sub.id;
    ink.ids = shown.get(ink);
    ink.hex = hexOf(ink.rgb);
    try { await despurShapes(v, ink.ids); } catch { /* the ink stays as it was */ }
  }
  // the bitmaps' traps go to the traps layer, in their lighter ink's sublayer, like every other trap
  let bitmapCount = 0;
  if (bitTraps.length) {
    const layer = trapsOf(await topLayers(v));
    for (const t of bitTraps) {
      const from = used.find((i) => (i.hexes || []).includes(t.from)), into = used.find((i) => (i.hexes || []).includes(t.into));
      if (!layer || !from || !into || from === into) { await run('edit.clear', { ids: [t.id] }); continue; }
      let row = childrenOf(await nodeOf(v, layer.id)).find((c) => c.name === from.name);
      if (!row) row = await run('layer.newSublayer', { parent: layer.id, name: from.name });
      await run('layer.move', { ids: [t.id], target: row.id, place: 'inside' });
      await run('layer.setProps', { id: t.id, name: trapName(from.name, into.name) });
      bitmapCount += 1;
    }
  }
  const left = rest.filter((id) => ![...pictures, ...bitTraps].some((p) => p.id === id));
  if (left.length) await run('edit.clear', { ids: left });
  const unmatched = used.filter((i) => i.unmatched).map((i) => i.hex);      // only colours that show
  if (spots.length && unmatched.length) notes.push(`No named colour is close to ${unmatched.join(', ')}: ${unmatched.length > 1 ? 'those inks are' : 'that ink is'} named by colour.`);

  // darker inks overprint, so plates output by colour keep the traps under them; white would vanish if it did
  for (const ink of used) if (ink.name !== 'White' && ink.ids.length) await run('attributes.set', { ids: ink.ids, overprintFill: true });
  let count = bitmapCount;
  for (let a = 0; a < used.length; a += 1) {
    for (let b = a + 1; b < used.length; b += 1) {       // used[a] is the lighter of the two
      const id = await makeTrap(v, used[a], used[b], used.filter((i) => i !== used[a] && i !== used[b] && i.ids.length));
      if (!id) continue;
      count += 1;
      const undone = !white && [used[a], used[b]].some((i) => i.name === 'White');
      if (undone) await run('layer.setProps', { id, name: trapName(used[a].name, used[b].name, true) });
      if (undone) await run('layer.setProps', { id, visible: false });
    }
  }
  await run('select.none');
  if (!count) notes.push('No two inks meet, so there is nothing to trap.');
  if (spots.length && count && !white && used.some((i) => i.name === 'White')) notes.push('No white ink was named, so the traps against white start switched off.');
  return !lost.length && !hasClips;
};

// Turn a trap the other way round.
export const flipTrap = async (v, trap) => {
  await hideTrap(v);
  const s = await readSeparations(v);
  const ink = (name) => s.inks.find((i) => i.name === name);
  const from = ink(trap.into), into = ink(trap.from);
  if (/image/i.test((await nodeOf(v, trap.id)).kind.type)) throw new Error('A trap between two bitmaps cannot be flipped yet. Undo switches it off.');
  if (!from || !into) throw new Error('One of those two ink layers was renamed or removed: separate again.');
  const id = await makeTrap(v, from, into, s.inks.filter((i) => i !== from && i !== into && i.ids.length));
  if (!id) throw new Error('Those two inks no longer meet.');
  await runner(v)('edit.clear', { ids: [trap.id] });
  const made = { id, from: trap.into, into: trap.from, on: trap.on, shown: trap.shown };
  if (!trap.on) await runner(v)('layer.setProps', { id, name: trapName(made.from, made.into, true) });
  if (!trap.shown) await runner(v)('layer.setProps', { id, visible: false });
  await runner(v)('select.none');
  return made;
};

// undo or redo one trap
export const setTrap = async (v, trap, on) => {
  await v.execute('layer.setProps', { id: trap.id, name: trapName(trap.from, trap.into, !on) });
  await v.execute('layer.setProps', { id: trap.id, visible: on });
};
// switch the whole layer; the undone ones stay undone. While the art is shown in place of the separations the layer stays
// hidden and its name remembers the choice.
export const setAllTraps = async (v, on) => {
  const layers = await topLayers(v);
  const tl = trapsOf(layers), sep = named(layers, /^separations$/i);
  if (!tl) return;
  const showing = on && !!sep && sep.visible !== false;
  await v.execute('layer.setProps', { id: tl.id, name: on && !showing ? `${TRAPS} (on)` : TRAPS, visible: showing });
};

// Show where a trap is: a loud copy of it on a layer of its own, with the view brought to it. Only the fill is coloured,
// so what lights up is exactly the band, and which side of the edge it is on can be trusted. A small trap fills the view;
// on a long one the view goes close to one spot on it.
const anchorOf = (n) => {
  const sub = n.kind && n.kind.path && n.kind.path.subpaths && n.kind.path.subpaths[0];
  if (sub && sub.anchors && sub.anchors[0]) return sub.anchors[0].p;
  for (const c of childrenOf(n)) { const p = anchorOf(c); if (p) return p; }
  return null;
};
export const showTrap = async (v, trap) => {
  const run = runner(v);
  await hideTrap(v);
  const top = await run('layer.new', { name: SHOW_LAYER, top: true });
  await run('layer.move', { ids: [trap.id], target: top.id, place: 'inside', copy: true });
  const ids = childrenOf(await nodeOf(v, top.id)).map((c) => c.id);
  for (const id of ids) await run('layer.setProps', { id, visible: true });
  await run('paint.setFill', { ids, color: SHOW_COLOR });
  await run('paint.setStroke', { ids, none: true });
  const b = (await run('document.node', { id: top.id, summary: true, depth: 0 })).bounds;
  await run('select.none');
  if (!b) return;
  const span = Math.max(b.width, b.height), spot = span > 25 && anchorOf(await nodeOf(v, top.id));
  await run('view.setZoom', spot ? { zoom: 1600, center: spot } : { zoom: Math.min(2400, 36000 / span), center: [b.x + b.width / 2, b.y + b.height / 2] });
};

export const hideTrap = async (v) => {
  const lit = (await topLayers(v)).filter((l) => l.name === SHOW_LAYER);
  for (const l of lit) await v.execute('layer.delete', { id: l.id });
};
