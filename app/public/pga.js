// PGA: drop a picture or an engineer drawing on the editor and it is rebuilt as vector art on layers, by the same steps an
// artist would take: trace in flat colours -> true shapes and lean -> colours made to meet -> separations with traps. No model.
import { tidyArt } from '/engine/tidy.js';
import { closeSeamsRecorded } from '/engine/seams.js';
import { separate } from '/engine/separations.js';
import { openPanel } from '/panel.js';
import { settle, flatColours } from '/engine/settle.js';
import { wireMenu } from '/menu.js';
import { wirePgaMenu } from '/pgaMenu.js';
import { knockOut } from '/engine/knockout.js';
import { bitmapTraps } from '/engine/bitmapTraps.js';
import { checkLettering } from '/letteringCheck.js';
import { straightenSelection, roundDots, snapColours, dropEdgeDots, tuckWhite } from '/engine/straighten.js';

const frame = document.getElementById('vc'), status = document.getElementById('status'), dropBox = document.getElementById('drop');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (text, kind = '') => { status.textContent = text; status.className = kind; status.style.display = text ? 'block' : 'none'; };
const ready = async () => { for (let i = 0; i < 300; i++) { const v = frame.contentWindow && frame.contentWindow.vectorcraft; if (v) return v; await sleep(200); } throw new Error('The editor did not start.'); };
const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };

const TRACE_SIDE = 1024;   // the tracer halves anything bigger, so the picture is brought down to this first
const FIT_PT = 400;        // the longest side of the art, in points: the size the clean-up's thresholds were tuned at

// The page: near-white that is connected to the picture's border becomes transparent, so only the art is traced. White inside
// the art stays (it may be an ink).
const clearPage = ({ data: d, width: w, height: h }) => {
  const near = (i) => d[i] >= 235 && d[i + 1] >= 235 && d[i + 2] >= 235;
  const seen = new Uint8Array(w * h), stack = [];
  const push = (x, y) => { const p = y * w + x; if (!seen[p] && near(p * 4)) { seen[p] = 1; stack.push(p); } };
  for (let x = 0; x < w; x++) { push(x, 0); push(x, h - 1); }
  for (let y = 0; y < h; y++) { push(0, y); push(w - 1, y); }
  while (stack.length) {
    const p = stack.pop(), x = p % w, y = (p / w) | 0;
    d[p * 4 + 3] = 0;
    if (x > 0) push(x - 1, y); if (x < w - 1) push(x + 1, y); if (y > 0) push(x, y - 1); if (y < h - 1) push(x, y + 1);
  }
};

// The picture on white (transparent pixels become white), at trace size.
const load = async (file) => {
  const img = await createImageBitmap(file);
  const k = Math.min(1, TRACE_SIDE / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, c.width, c.height);
  const data = g.getImageData(0, 0, c.width, c.height);
  clearPage(data);
  g.putImageData(data, 0, 0);
  return { canvas: c, data };
};

// A drawing's art picture, brought down to the trace size by us and not by the tracer: the tracer halves anything over 1024 pixels on a side,
// which makes every edge twice as coarse (a flat end comes out round, a sharp tip comes out short and blunt). The band of blurred pixels next
// to the empty page is put to the nearest flat colour first, or the tracer turns it into a ring of the palest colour around the art.
const forTrace = async (b64, palette) => {
  const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
  const k = Math.min(1, TRACE_SIDE / Math.max(img.width, img.height));
  if (k >= 1 && !palette.length) return b64;
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, c.width, c.height);
  if (palette.length) { const data = g.getImageData(0, 0, c.width, c.height); settle(data, palette, { pageOnly: true }); g.putImageData(data, 0, 0); }
  return c.toDataURL('image/png').split(',')[1];
};

let working = false;
const guarded = (fn) => async (...a) => {
  if (working) return;
  working = true;
  try { await fn(...a); } catch (e) { console.error(e); say(`Could not rebuild that: ${e.message}`, 'bad'); }
  working = false;
};

// A new document the size of the art (plus a margin), with layers in the order they stack.
const newDoc = async (v, name, w, h) => {
  await v.execute('file.new', { name, width: w, height: h });
  const first = (await v.request('document.inspect', {})).layers || [];
  return first;
};
const placePng = async (v, layer, png, b) => {
  await v.execute('layer.setCurrent', { id: layer.id });
  const r = await v.execute('file.place', { name: 'picture.png', dataBase64: png });
  await v.execute('object.setBounds', b);
  return r.ids[0];
};
// Flat Logo mode for flat-colour art (named colours, sharp corners); VectorCraft's own check says when a picture is not that (a
// photo or gradient art), and then it is traced in Color mode: a limited palette of the picture's own colours, regions sharing
// exact edges (abutting), the white page left out. -> 'logo' | 'photo'
const PHOTO_COLOURS = 8;
const traceInto = async (v, art, png, colours, b, photoColours = PHOTO_COLOURS) => {
  const id = await placePng(v, art, png, b);
  await v.execute('select.set', { ids: [id] });
  const trace = (params) => v.execute('imageTrace.makeAndExpand', { id, byColor: true, params });
  if (colours.length) {
    say('Tracing in flat colours…');
    try { await trace({ mode: 'logo', logoColors: colours, logoWhite: false, snapCurvesToLines: false }); return 'logo'; }
    catch (e) { if (!/flat-colour logo|Flat Logo/i.test(e.message || '')) throw e; }
  }
  say(`Tracing a photo or gradient in ${photoColours} colours…`);
  await v.execute('select.set', { ids: [id] });
  await trace({ mode: 'color', palette: 'limited', colors: photoColours, method: 'abutting', ignoreWhite: true, ignoreBackground: true, paths: 70, corners: 40, noise: 4 });
  return 'photo';
};
// Everything after the art is on its layer: the clean-up an artist does, then the separations with their traps.
const finish = async (v, art, { traced, picture, clean = false }) => {
  const notes = [];
  let changed = [];
  if (clean) {
    // art that came in as vectors: stair-step edges become straight lines and small blobs become round dots, before the inks are made
    try {
      const top = ((await v.execute('document.node', { id: art.id })).kind.children || []).map((c) => c.id);
      say('Straightening jagged edges…'); const e = await straightenSelection(v, top, 0.08);      // pixel steps only: a larger reach turns smooth curves into flat facets
      say('Snapping the colours together…'); const m = await snapColours(v, top);      // after the straightening, which moves edges
      const tk = await tuckWhite(v, top);
      if (tk) notes.push(`${tk} white face${tk === 1 ? '' : 's'} tucked under the bevels around ${tk === 1 ? 'it' : 'them'}, so no white shows past.`);
      say('Making dots round…'); const d = await roundDots(v, top);
      if (e.anchors) notes.push(`Jagged edges: ${e.anchors.toLocaleString()} stair-step points on ${e.paths} shape${e.paths === 1 ? '' : 's'} became straight lines (Cmd+Z in the editor undoes the last step).`);
      const x = d.dots ? await dropEdgeDots(v, top) : 0;
      if (x) notes.push(`${x.toLocaleString()} dot${x === 1 ? '' : 's'} that crossed an edge of the same colour taken out.`);
      if (m) notes.push(`Colours snapped together: ${m.toLocaleString()} points moved onto the darker colour beside them.`);
      if (d.dots) notes.push(`Round dots: ${d.dots.toLocaleString()} small blobs became true circles.`);
    } catch (err) { notes.push(`Edge clean-up skipped: ${err.message}`); }
  }
  if (traced) {
    // a tiny dot traced from pixels often comes out with a tail where it touched a neighbour's edge: small near-round blobs become true circles
    try {
      const top = ((await v.execute('document.node', { id: art.id })).kind.children || []).map((c) => c.id);
      say('Making dots round…'); const d = await roundDots(v, top);
      if (d.dots) notes.push(`Round dots: ${d.dots.toLocaleString()} small blob${d.dots === 1 ? '' : 's'} from the trace became true circles.`);
    } catch (err) { notes.push(`Round dots skipped: ${err.message}`); }
    say('Cleaning up the art…'); changed = await tidyArt(v);
    say('Making the colours meet…');
    const n = await closeSeamsRecorded(v, picture); if (n) notes.push(n);
  }
  say('Separating the inks and trapping…');
  try { const r = await separate(v, { traps: true }); notes.push(...r.notes); } catch (e) { notes.push(`Separations: ${e.message}`); }
  await v.execute('layer.setCurrent', { id: art.id });
  await v.execute('select.none', {});
  return { changed, notes };
};
// Done: the side panel opens with everything that was changed, each with an Undo.
const done = (what, notes = []) => { say(`Done: ${what}`, 'ok'); setTimeout(() => say(''), 6000); openPanel(ready, { notes }); };

// Lettering the artist confirmed becomes outlines of that font, and is painted out of the picture before it is traced.
// -> null when nothing was confirmed, else { svg, artPng, empty, count }.
const retype = async (read, name, { toFlat, flatSize, artBounds, colors, artPng }) => {
  say('Check the lettering…');
  const taken = await checkLettering(read, name);
  if (!taken.length) return null;
  say('Setting the type…');
  const r = await fetch('/api/lettering/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ size: read.size, lines: taken, toFlat, flatSize, artBounds, colors, artPng }) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error);
  return { ...j, count: taken.length };
};
// An SVG placed by a box of its own coordinates (a frame on the box lines it up, then comes off), at `target` on the page.
const placeBoxed = async (v, layer, text, [x0, y0, x1, y1], target) => {
  const framed = text.replace(/<svg\b[^>]*>/, (tag) => `${tag}<path id="pga-frame" fill="none" stroke="#010203" stroke-width="0.01" d="M ${x0} ${y0} L ${x1} ${y0} L ${x1} ${y1} L ${x0} ${y1} Z"/>`);
  await v.execute('layer.setCurrent', { id: layer.id });
  const p = await v.execute('file.place', { name: 'part.svg', dataBase64: toB64(new TextEncoder().encode(framed)) });
  await v.execute('object.setBounds', target);
  const placed = await v.execute('document.node', { id: p.ids[0] });
  const mark = ((placed.kind && placed.kind.children) || placed.children || []).find((c) => c.name === 'pga-frame');
  if (mark) await v.execute('edit.clear', { ids: [mark.id] });
  return p.ids[0];
};

// A picture (PNG, JPG, WebP...): traced, cleaned up, seams closed, separated.
const fromPicture = guarded(async (file) => {
  say('Reading the picture…');
  const pic = await load(file);
  // the blurred band beside the page goes to the nearest flat colour first, or it is traced as a ring around the art
  const flat = flatColours(pic.data);
  const colours = flat.length ? settle(pic.data, flat, { pageOnly: true }) : [];   // none: a photo, traced by its own palette
  pic.canvas.getContext('2d').putImageData(pic.data, 0, 0);
  const png = pic.canvas.toDataURL('image/png').split(',')[1];
  const k = FIT_PT / Math.max(pic.canvas.width, pic.canvas.height);
  const W = pic.canvas.width * k, H = pic.canvas.height * k;
  const bounds = { x: W / 2, y: H / 2, width: W, height: H };   // x, y are the centre, on the artboard (0,0 to W,H)
  const v = await ready();
  say('Making a new document…');
  const first = await newDoc(v, file.name.replace(/\.[^.]+$/, ''), W, H);
  const ref = await v.execute('layer.new', { name: 'original picture' });
  const art = await v.execute('layer.new', { name: 'art' });
  for (const l of first) await v.execute('layer.delete', { id: l.id }).catch(() => {});
  await placePng(v, ref, png, bounds); await v.execute('layer.setProps', { id: ref.id, visible: false });
  const pw = pic.canvas.width, ph = pic.canvas.height;
  let typed = null;
  try {
    say('Looking for lettering…');
    const read = (await (await fetch('/api/lettering/read', { method: 'POST', body: await (await fetch(`data:image/png;base64,${png}`)).blob() })).json()).lettering;
    if (read) typed = await retype(read, file.name, { toFlat: [1, 0, 0, 1, 0, 0], flatSize: [pw, ph], artBounds: [0, 0, pw, ph], colors: colours, artPng: png });
  } catch (e) { say(`The lettering could not be set: ${e.message}`, 'err'); }
  const how = typed && typed.empty ? 'type' : await traceInto(v, art, typed ? typed.artPng : png, colours, bounds);
  if (typed && typed.svg) await placeBoxed(v, await v.execute('layer.new', { name: 'lettering' }), typed.svg, [0, 0, pw, ph], bounds);
  const r = await finish(v, art, { traced: how !== 'type', picture: { png: typed ? typed.artPng : png, bounds } });
  if (typed) r.notes.unshift(`${typed.count} line${typed.count === 1 ? '' : 's'} of lettering set in real type, as you confirmed, on the "lettering" layer.`);
  done(`${how === 'photo' ? `photo traced in ${PHOTO_COLOURS} colours` : `${colours.length} flat colours`}, ${r.changed.length} clean-up change${r.changed.length === 1 ? '' : 's'}.`, r.notes);
});

// An engineer drawing (PDF): the server finds the art and the cut lines; the art is placed at true size on its layer, the
// cut lines on theirs, and then the same steps run.
const fromDrawing = guarded(async function drawing(file, size = '') {
  say('Reading the drawing…');
  const r = await fetch(`/api/drawing${size ? `?size=${encodeURIComponent(size)}` : ''}`, { method: 'POST', body: file });
  const j = await r.json();
  if (!r.ok) {
    if (j.needsSize && !size) {
      const t = prompt('What size is the part, in inches (like 5.56 x .5)?');
      const m = t && t.match(/^\s*(\d*\.?\d+)\s*[x×*]\s*(\d*\.?\d+)\s*$/i);
      if (m) { working = false; return fromDrawing(file, `${m[1]}x${m[2]}`); }
    }
    throw new Error(j.error);
  }
  if (j.noCutLines && !size) {
    const t = prompt('No cut line matched the size read from the drawing. If you know the die size, type it in inches (like 5.56 x .5). Cancel carries on with the art as found.');
    const m = t && t.match(/^\s*(\d*\.?\d+)\s*[x×*]\s*(\d*\.?\d+)\s*$/i);
    if (m) { working = false; return fromDrawing(file, `${m[1]}x${m[2]}`); }
  }
  const [lx, ly] = j.size.split('x').map(Number);
  const box = j.cutBounds || j.artBounds, M = 18;
  const k = (Math.max(lx, ly) * 72) / Math.max(box[2] - box[0], box[3] - box[1]);   // drawing points -> true points
  const W = (box[2] - box[0]) * k + 2 * M, H = (box[3] - box[1]) * k + 2 * M;
  const at = (b) => ({ x: ((b[0] + b[2]) / 2 - box[0]) * k + M, y: ((b[1] + b[3]) / 2 - box[1]) * k + M, width: (b[2] - b[0]) * k, height: (b[3] - b[1]) * k });
  const v = await ready();
  say('Making a new document…');
  const first = await newDoc(v, file.name.replace(/\.[^.]+$/, ''), W, H);
  const dieLayer = j.cutSvg || j.dieSvg ? await v.execute('layer.new', { name: 'die cut' }) : null;
  const art = await v.execute('layer.new', { name: 'art' });
  for (const l of first) await v.execute('layer.delete', { id: l.id }).catch(() => {});
  const svg = async (layer, text, b) => {
    await v.execute('layer.setCurrent', { id: layer.id });
    const p = await v.execute('file.place', { name: 'part.svg', dataBase64: toB64(new TextEncoder().encode(text)) });
    await v.execute('object.setBounds', { ...at(b), width: p.width * k * (1), height: p.height * k * (1) });
    return p;
  };
  if (j.cutSvg) await svg(dieLayer, j.cutSvg, j.cutBounds); else if (j.dieSvg) await svg(dieLayer, j.dieSvg, j.dieBounds);
  // art whose contents may be smaller than the box it is placed by (marking taken out): a frame on the box lines it up
  const framedSvg = async (layer, text, b) => {
    const [x0, y0, x1, y1] = b;
    const framed = text.replace(/<svg\b[^>]*>/, (tag) => `${tag}<path id="pga-frame" fill="none" stroke="#010203" stroke-width="0.01" d="M ${x0} ${y0} L ${x1} ${y0} L ${x1} ${y1} L ${x0} ${y1} Z"/>`);
    await v.execute('layer.setCurrent', { id: layer.id });
    const p = await v.execute('file.place', { name: 'part.svg', dataBase64: toB64(new TextEncoder().encode(framed)) });
    await v.execute('object.setBounds', { ...at(b), width: p.width * k, height: p.height * k });
    const placed = await v.execute('document.node', { id: p.ids[0] });
    const mark = ((placed.kind && placed.kind.children) || placed.children || []).find((c) => c.name === 'pga-frame');
    if (mark) await v.execute('edit.clear', { ids: [mark.id] });
    return p.ids[0];
  };
  let traced = false, picture = null;
  let typedNote = '';
  if (j.artPng) {
    const b = at(j.artBounds);
    let typed = null;
    if (j.lettering) {
      try { typed = await retype(j.lettering, file.name, { toFlat: j.lettering.toFlat, flatSize: j.lettering.flatSize, artBounds: j.artBounds, colors: j.artColors, artPng: j.artPng }); }
      catch (e) { j.notes.push(`The lettering could not be set (${e.message}), so it is traced.`); }
    }
    const left = typed ? typed.artPng : j.artPng;
    if (!(typed && typed.empty)) { await traceInto(v, art, await forTrace(left, j.artColors), j.artColors, b); traced = true; picture = { png: left, bounds: b }; }
    if (typed && typed.svg) {
      await placeBoxed(v, await v.execute('layer.new', { name: 'lettering' }), typed.svg, j.artBounds, b);
      typedNote = `${typed.count} line${typed.count === 1 ? '' : 's'} of lettering set in real type, as you confirmed, on the "lettering" layer.`;
    }
  } else await framedSvg(art, j.artSvg, j.artBounds);
  const cutNotes = [];
  if (j.cutOutSvg && dieLayer && !traced) {
    // the window outlines, placed in the art's own coordinates: a frame on the art's box lines them up, then comes off
    say('Cutting the windows out…');
    try {
      const holes = await framedSvg(dieLayer, j.cutOutSvg, j.artBounds);
      const r = await knockOut(v, art.id, holes, dieLayer.id);
      if (r) cutNotes.push(`${r.windows} window${r.windows === 1 ? '' : 's'} knocked out of the black with ${r.bleed} pt of bleed into each, the outline bled ${r.bleed} pt outward, and centre crosses added.${r.left ? ` ${r.left} too small to bleed: check ${r.left === 1 ? 'it' : 'them'}.` : ''}`);
      else cutNotes.push('The die-cut windows were found, but there is no black body to knock them out of: check them.');
    } catch (e) { cutNotes.push(`The windows could not be knocked out (${e.message}): check them before making films.`); }
  }
  // the drawing's own bitmaps, each in its ink, on top of the vector art. Named for their ink: the separations read it.
  const placed = !traced && j.stencils ? j.stencils : [];
  if (placed.length) {
    say('Placing the artwork bitmaps…');
    await v.execute('layer.setCurrent', { id: art.id });
    // the traps between the bitmaps go in first, under them: the darker bitmaps cover them, and the separations move them
    // to the "traps" layer
    try {
      say('Trapping the bitmaps…');
      for (const t of await bitmapTraps(placed, (b) => at(b).width)) {
        const p = await v.execute('file.place', { name: 'trap.png', dataBase64: t.png });
        await v.execute('object.setBounds', at(t.bounds));
        await v.execute('layer.setProps', { id: p.ids[0], name: `trapstencil ${t.from} ${t.into}` });
      }
    } catch (e) { cutNotes.push(`The bitmaps could not be trapped (${e.message}).`); }
    for (const s of placed) {
      const p = await v.execute('file.place', { name: 'stencil.png', dataBase64: s.png });
      await v.execute('object.setBounds', at(s.bounds));
      await v.execute('layer.setProps', { id: p.ids[0], name: `stencil ${s.color}` });
    }
    cutNotes.push(`${placed.length} bitmaps from the drawing placed untouched, each in its ink, as a finished job keeps them. Where one meets another, the lighter is trapped under the darker.`);
  }
  const out = await finish(v, art, { traced, picture, clean: !!j.rebuilt });
  out.notes.unshift(...cutNotes);
  if (typedNote) out.notes.unshift(typedNote);
  done(`${j.size.replace('x', ' x ')} in part${traced ? `, ${j.artColors.length} colours traced` : ''}.`, [...j.notes, ...out.notes]);
});

// Drops: caught inside the editor frame (it would open them as a plain placed picture), only when they are pictures.
const KINDS = { picture: /^image\/(png|jpeg|webp|gif|bmp)$/, drawing: /^application\/pdf$/ };
const kindOf = (f) => (KINDS.picture.test(f.type) ? 'picture' : KINDS.drawing.test(f.type) ? 'drawing' : '');
const isPicture = (dt) => dt && [...dt.items].some((i) => i.kind === 'file' && (KINDS.picture.test(i.type) || KINDS.drawing.test(i.type)));
const wire = (w) => {
  const over = (e) => { if (!isPicture(e.dataTransfer)) return; e.preventDefault(); e.stopImmediatePropagation(); dropBox.style.display = 'flex'; };
  w.addEventListener('dragenter', over, true); w.addEventListener('dragover', over, true);
  w.addEventListener('dragleave', (e) => { if (!e.relatedTarget) dropBox.style.display = 'none'; }, true);
  w.addEventListener('drop', (e) => {
    if (!isPicture(e.dataTransfer)) return;
    e.preventDefault(); e.stopImmediatePropagation(); dropBox.style.display = 'none';
    const f = [...e.dataTransfer.files].find((x) => kindOf(x));
    if (f) (kindOf(f) === 'drawing' ? fromDrawing : fromPicture)(f);
  }, true);
};
wire(window);
const wireCanvas = wireMenu({ frame, ready, say });
const wireTop = wirePgaMenu({ ready, say, open: (f) => (kindOf(f) === 'drawing' ? fromDrawing : fromPicture)(f) });
(async () => { await ready(); wire(frame.contentWindow); wireCanvas(frame.contentWindow); wireTop(frame.contentWindow); })();
frame.addEventListener('load', () => { try { wire(frame.contentWindow); wireCanvas(frame.contentWindow); wireTop(frame.contentWindow); } catch { /* not ready */ } });
