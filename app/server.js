// PGA: serves the PGA editor (vc/), the engine modules (engine/) and the page that drives them, and turns an
// engineering drawing (PDF) into art + cut lines with the Python tools in tools/ (plain rules, no model).
// Needs: poppler (pdftoppm, pdftocairo, pdftotext, pdfimages), python3 with numpy and pillow.
const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const brand = require('./brand');
const lettering = require('./lettering');

const app = express();
// Only PGA's own page may use it: another website open in the same browser is refused, and so is a request that reaches this
// computer under some other host name (unless PGA was started for the network with HOST).
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
app.use((req, res, next) => {
  const host = req.headers.host || '', origin = req.headers.origin;
  const foreign = origin && origin.replace(/^https?:\/\//i, '') !== host;
  if (foreign || req.headers['sec-fetch-site'] === 'cross-site' && req.path.startsWith('/api/') || HOST === '127.0.0.1' && !LOCAL.test(host)) return res.status(403).json({ error: 'PGA only answers its own page.' });
  next();
});
const root = path.join(__dirname, '..');
const TOOLS = path.join(root, 'tools');
const run = (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, { timeout: 180000, maxBuffer: 50 * 1024 * 1024 },
  (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).split('\n').filter(Boolean).slice(-2).join(' '))) : resolve(stdout))));
const py = (script, ...args) => run('python3', ['-W', 'ignore', path.join(TOOLS, script), ...args]);

// Art SVGs that show 1-bit images through masks: the editor drops the mask, so each becomes vector ink areas.
const viaFile = async (tmp, svg, script, ...more) => {
  const a = path.join(tmp, `s-${Date.now()}-${Math.random().toString(36).slice(2)}.svg`);
  fs.writeFileSync(a, svg);
  await py(script, a, `${a}.out`, ...more);
  return fs.readFileSync(`${a}.out`, 'utf8');
};
const unmask = async (svg, tmp) => { if (!/<mask[\s>]/.test(svg)) return svg; try { return await viaFile(tmp, svg, 'mask_to_paths.py'); } catch { return svg; } };
const tidyClips = async (svg, tmp) => { if (!/clip-path=/.test(svg)) return svg; try { return await viaFile(tmp, svg, 'tidy_clips.py'); } catch { return svg; } };

// How detailed a piece of art is: the number of different colours it is drawn in. A sheet that is only a placed picture
// has none (the picture is not drawn in vector colours), so a real vector sheet beats it.
const artDetail = (svg) => {
  const cols = new Set();
  for (const m of svg.matchAll(/(?:fill|stroke)(?:=\"|:\s*)(#[0-9a-f]{3,8}|rgb\([^)]*\))/gi)) cols.add(m[1].toLowerCase());
  const paths = (svg.match(/<path\b/g) || []).length;
  return cols.size * 1000 + Math.min(paths, 999);
};

// Areas the drawing marks as die-cut by a pattern come out of the art (and the drawing's own marking lines with them); their
// outlines are returned for the die cut layer. The art goes on as it was when there is no such note or the tool fails.
const takeCutOuts = async (svg, pdf, tmp) => {
  try {
    const a = path.join(tmp, `c-${Date.now()}-${Math.random().toString(36).slice(2)}.svg`);
    fs.writeFileSync(a, svg);
    fs.writeFileSync(`${a}.txt`, await run('pdftotext', [pdf, '-']));
    const info = JSON.parse((await py('cut_outs.py', a, `${a}.txt`, `${a}.out`, `${a}.cuts`, '')).trim().split('\n').pop());
    if (!info.count) return { svg, holes: null, count: 0 };
    return { svg: fs.readFileSync(`${a}.out`, 'utf8'), holes: fs.readFileSync(`${a}.cuts`, 'utf8'), count: info.count };
  } catch { return { svg, holes: null, count: 0 }; }
};
// art from a drawing, ready for the editor
const finishArt = async (svg, pdf, tmp, out) => {
  const cut = await takeCutOuts(svg, pdf, tmp);
  if (cut.holes) { out.cutOutSvg = cut.holes; out.notes.push(`${cut.count} die-cut window${cut.count === 1 ? '' : 's'} (marked by a pattern on the drawing) taken out of the art.`); }
  // bitmaps the drawing shows in flat inks are placed as they are (a finished job keeps them untouched); anything the tool
  // cannot take out that way is turned into shapes
  let art = cut.svg;
  if (/<mask[\s>]/.test(art)) {
    try {
      const a = path.join(tmp, `st-${Date.now()}-${Math.random().toString(36).slice(2)}.svg`);
      fs.writeFileSync(a, art);
      await py('stencils.py', a, `${a}.out`, `${a}.json`);
      const found = JSON.parse(fs.readFileSync(`${a}.json`, 'utf8'));
      if (found.length) { out.stencils = found; art = fs.readFileSync(`${a}.out`, 'utf8'); }
    } catch { /* turned into shapes below */ }
  }
  const flat = await unmask(art, tmp);
  out.rebuilt = /data-from-mask/.test(flat);        // shapes made here from bitmaps: only those are cleaned up. A drawing's own
  return tidyClips(flat, tmp);                      // vector art is exact as it is, and small letters must not be taken for dots
};

// The lettering in a picture: what each line reads, in which of this computer's fonts, and where (tools/read-lettering.py,
// plain rules). -> { size, lines, background, picture } or null when no lettering is read.
const FONT_CACHE = process.env.PGA_LETTERING_CACHE || path.join(os.homedir(), '.cache', 'pga', 'lettering');
const readLettering = async (png, tmp) => {
  const dirs = lettering.fontDirs(path.join(__dirname, '..'));
  const out = path.join(tmp, 'lettering.json');
  await py('read-lettering.py', 'read', png, '--out', out, '--cache', FONT_CACHE, ...dirs.flatMap((d) => ['--fonts', d]));
  const got = JSON.parse(fs.readFileSync(out, 'utf8'));
  return got.lines && got.lines.length ? { ...got, picture: fs.readFileSync(png).toString('base64'), ownFonts: !dirs.length } : null;
};

// POST /api/drawing[?size=WxH&page=N]  body: the PDF. -> what the editor needs to build the art and cut layers.
app.post('/api/drawing', express.raw({ type: '*/*', limit: '200mb' }), async (req, res) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pga-'));
  const read = (dir, f) => fs.readFileSync(path.join(tmp, dir, f));
  try {
    const pdf = path.join(tmp, 'drawing.pdf');
    fs.writeFileSync(pdf, req.body);
    let size = /^[\d.]+x[\d.]+$/i.test(String(req.query.size || '')) ? String(req.query.size).toLowerCase() : '';
    const notes = [];
    // 1. where the art is (and so how big the part is, when the drawing is the only thing that says).
    //    Several sheets and no page asked for: look at each and take the one with the most detailed art (most colours),
    //    since the first sheet is often a rough picture and the real artwork is on a later one.
    const askedPage = Number(req.query.page) || 0;
    const count = Math.min(8, Number(/Pages:\s+(\d+)/.exec(await run('pdfinfo', [pdf]))?.[1]) || 1);
    const pages = askedPage ? [askedPage] : Array.from({ length: count }, (_, i) => i + 1);
    let best = null;
    for (const n of pages) {
      const dir = path.join(tmp, `found${n}`);
      try { await py('find-art.py', pdf, '--out', dir, '--page', String(n), ...(size ? ['--size', size] : [])); } catch { continue; }
      const f = JSON.parse(fs.readFileSync(path.join(dir, 'boxes.json'), 'utf8'))[0];
      if (!f || !f.found) continue;
      const score = artDetail(fs.readFileSync(path.join(dir, f.art_svg), 'utf8'));
      if (!best || score > best.score) best = { n, dir, f, score };
    }
    const found = best && best.f, page = String(best ? best.n : 1);
    if (best) { fs.renameSync(best.dir, path.join(tmp, 'found')); if (pages.length > 1 && best.n > 1) notes.push(`Sheet ${best.n} of ${count} has the most detailed art, so that is the one used.`); }
    // 2. the cut lines, and the art inside them (a picture of the part is laid flat on them). When no size was typed, they
    //    are first looked for from the drawing's own key and dimensions: the box found around the art in step 1 can be a
    //    logo in the title block or some other mark, so its size is only the fallback.
    const isLined = (c) => !!(c && c.method !== 'none' && (c.art_svg || c.art_png));
    const findCuts = async (withSize) => {
      await py('find-cuts.py', pdf, '--art', '--out', path.join(tmp, 'cuts'), '--page', page, ...(withSize ? ['--size', withSize] : []));
      return JSON.parse(read('cuts', 'cuts.json').toString())[0];
    };
    let cuts = null;
    if (!size) {
      try {
        const c = await findCuts('');
        if (isLined(c) && Array.isArray(c.size_in) && c.size_in.every((v) => v > 0)) {
          cuts = c; size = `${c.size_in[0]}x${c.size_in[1]}`;
          notes.push(`Part size read from the drawing's cut lines: ${c.size_in[0]} x ${c.size_in[1]} in. Check it.`);
        }
      } catch { /* fall back to the size of the art */ }
    }
    if (!cuts) {
      if (!found || !found.found) return res.status(422).json({ error: 'No artwork was found on that drawing. If it has several sheets, or the part is tiny, type its size (like 5.56x.5 inches) and drop it again.', needsSize: true });
      if (!size) { size = `${found.size_in[0]}x${found.size_in[1]}`; notes.push(`Part size guessed from the artwork: ${found.size_in[0]} x ${found.size_in[1]} in. Check it.`); }
      cuts = await findCuts(size);
    }
    const lined = !!(cuts && cuts.method !== 'none' && (cuts.art_svg || cuts.art_png));
    const out = { size, notes, cutMethod: lined ? cuts.method : 'none' };
    if (lined) {
      out.cutSvg = read('cuts', cuts.cuts_svg).toString(); out.cutBounds = cuts.cut_bbox;
      if (cuts.art_png) {
        Object.assign(out, { artPng: read('cuts', cuts.art_png).toString('base64'), artColors: cuts.art_colors, artBounds: cuts.art_bbox });
        // lettering in the drawing's picture is offered as real type. A failure never stops the job: it is traced instead.
        if (cuts.art_source) {
          try {
            const found = await readLettering(path.join(tmp, 'cuts', cuts.art_source), tmp);
            if (found) out.lettering = { ...found, toFlat: cuts.art_to_flat, flatSize: cuts.art_size_px };
          } catch (e) { notes.push(`The lettering could not be read (${e.message}), so it is traced with the rest.`); }
        }
      }
      else Object.assign(out, { artSvg: await finishArt(read('cuts', cuts.art_svg).toString(), pdf, tmp, out), artBounds: cuts.art_bbox });
      notes.push(`Cut lines found by ${cuts.method}.`);
    } else {
      out.artSvg = await finishArt(read('found', found.art_svg).toString(), pdf, tmp, out); out.artBounds = found.art_bounds_pt;
      if (found.die_svg) { out.dieSvg = read('found', found.die_svg).toString(); out.dieBounds = found.die_bounds_pt; }
      notes.push('No cut lines were found on the drawing; the art is what was found inside the part\'s box.');
      out.noCutLines = true;
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// A picture dropped by itself: its lettering.
app.post('/api/lettering/read', express.raw({ type: '*/*', limit: '60mb' }), async (req, res) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pga-'));
  try {
    const png = path.join(tmp, 'picture.png');
    fs.writeFileSync(png, req.body);
    res.json({ lettering: await readLettering(png, tmp) });
  } catch (e) { res.status(500).json({ error: e.message }); }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
const json = express.json({ limit: '200mb' });
// outlines of the new type over the picture, for the check screen
app.post('/api/lettering/previews', json, (req, res) => {
  const { size, lines } = req.body || {};
  if (!Array.isArray(size) || !Array.isArray(lines) || lines.length > 300) return res.status(400).json({ error: 'Send the picture\'s size and its lines.' });
  try { res.json({ paths: lettering.previews(FONT_CACHE, size, lines) }); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// the lines the artist confirmed -> outlines, and the picture with those letters painted out
app.post('/api/lettering/apply', json, async (req, res) => {
  const { size, lines, toFlat, flatSize, artBounds, colors, artPng } = req.body || {};
  if (!Array.isArray(size) || !Array.isArray(lines) || lines.length > 300 || !Array.isArray(toFlat) || toFlat.length !== 6 || !Array.isArray(flatSize)
    || !Array.isArray(artBounds) || artBounds.length !== 4 || typeof artPng !== 'string') return res.status(400).json({ error: 'The lettering check sent too little. Drop the file again.' });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pga-'));
  try {
    const made = lettering.forProof(FONT_CACHE, { size, lines, toFlat, flatSize, artBounds, colors });
    fs.writeFileSync(path.join(tmp, 'art.png'), Buffer.from(artPng, 'base64'));
    fs.writeFileSync(path.join(tmp, 'boxes.json'), JSON.stringify(made.boxes));
    const told = JSON.parse(await py('read-lettering.py', 'erase', path.join(tmp, 'art.png'), '--boxes', path.join(tmp, 'boxes.json'), '--out', path.join(tmp, 'erased.png')));
    res.json({ svg: made.svg, artPng: fs.readFileSync(path.join(tmp, 'erased.png')).toString('base64'), empty: told.empty });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// the editor, with PGA's mark where its own icon is drawn
const editor = brand.serve(path.join(root, 'vc'), path.join(root, 'vc-patch'));   // vc-patch/: the rebuilt editor (untracked), if there
app.get(['/vc', '/vc/', '/vc/index.html'], editor.page);
app.get('/vc/*_bg.wasm', editor.wasm);
app.get('/vc/vectorcraft-web-*.js', editor.script);
app.use('/vc', express.static(path.join(root, 'vc')));
app.use('/engine', express.static(path.join(root, 'engine')));
app.use(express.static(path.join(__dirname, 'public')));
const PORT = process.env.PORT || 4300;
// Only this computer can reach PGA unless HOST says otherwise: there is no sign-in, and anyone who can reach the server can
// send it files to process. HOST=0.0.0.0 shares it with the local network.
const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => console.log(`PGA on http://localhost:${PORT}${HOST === '127.0.0.1' ? '' : ` (open to the network on ${HOST})`}`));
