// Before lettering read from a picture is replaced with real type, the artist confirms every line: the picture beside the new
// type, the words editable, the font changeable. A line with any doubt has no answer until the artist gives one.
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.flat().filter(Boolean)); return n; };
const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, ...kids) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); n.append(...kids.filter(Boolean)); return n; };

const STYLE = `#lettering{position:fixed;inset:0;z-index:99998;background:#1d1d1f;color:#eee;font:13px system-ui,sans-serif;overflow:auto;padding:18px 24px}
#lettering .head{display:flex;gap:12px;align-items:center;position:sticky;top:-18px;background:#1d1d1f;padding:12px 0;z-index:1}
#lettering h2{font-size:16px;margin:0;flex:1}#lettering button{background:#3a3a3e;color:#eee;border:0;border-radius:6px;padding:7px 12px;cursor:pointer}
#lettering button.on,#lettering button.go{background:#e6007e}#lettering button:disabled{opacity:.4;cursor:default}
#lettering .row{border:1px solid #444;border-radius:8px;padding:10px;margin:10px 0}#lettering .row.new{border-color:#3ba55d}#lettering .row.keep{opacity:.65}
#lettering .pair{display:flex;gap:12px;flex-wrap:wrap}#lettering figure{margin:0;flex:1;min-width:240px}#lettering figcaption{color:#999;margin-bottom:4px}
#lettering figure svg{width:100%;height:70px;border-radius:4px}#lettering .why{color:#e8b34a;margin:6px 0}
#lettering .fields{display:flex;gap:8px;margin-top:8px}#lettering input{flex:1;background:#111;color:#eee;border:1px solid #555;border-radius:6px;padding:6px 8px}
#lettering select{background:#111;color:#eee;border:1px solid #555;border-radius:6px}`;

// the picture -> the view a line was read in, so words that run up or down are shown the right way round
const turned = (turn, [W, H]) => (turn === 1 ? { m: `matrix(0 1 -1 0 ${H} 0)`, to: (x, y) => [H - y, x] }
  : turn === 3 ? { m: `matrix(0 -1 1 0 0 ${W})`, to: (x, y) => [y, W - x] } : { m: '', to: (x, y) => [x, y] });
const viewOf = (line, size) => {
  const t = turned(line.turn, size);
  const [x0, y0, x1, y1] = line.box;
  const a = t.to(x0, y0), b = t.to(x1, y1), pad = line.cap * 0.4;
  return { m: t.m, box: `${Math.min(a[0], b[0]) - pad} ${Math.min(a[1], b[1]) - pad} ${Math.abs(a[0] - b[0]) + 2 * pad} ${Math.abs(a[1] - b[1]) + 2 * pad}` };
};

const rectOf = (box) => { const [x, y, width, height] = box.split(' ').map(Number); return { x, y, width, height }; };
// -> the lines to set as real type (with the artist's words and fonts), or [] to trace everything.
export const checkLettering = (lettering, name) => new Promise((resolve) => {
  if (!document.getElementById('lettering-style')) document.head.append(el('style', { id: 'lettering-style', textContent: STYLE }));
  const { size, lines, picture, background } = lettering;
  const rows = new Map(lines.map((l) => [l.id, { text: l.text, font: l.font, use: l.status === 'sure' ? 'new' : null }]));
  const box = el('div', { id: 'lettering' });
  const count = el('span');
  const build = el('button', { className: 'go', textContent: 'Replace with real type' });
  const all = el('button', { textContent: 'Accept every line' });
  const none = el('button', { textContent: 'Trace it all instead' });
  const views = new Map();
  let timer = 0;
  const finish = (taken) => { clearTimeout(timer); box.remove(); resolve(taken); };
  const refresh = () => {
    const open = [...rows.values()].filter((r) => !r.use).length;
    count.textContent = open ? `${open} of ${lines.length} still to confirm` : 'Every line is settled';
    build.disabled = !!open;
    for (const [id, v] of views) {
      const r = rows.get(id);
      v.row.className = `row ${r.use || ''}`;
      v.use.className = r.use === 'new' ? 'on' : '';
      v.keep.className = r.use === 'keep' ? 'on' : '';
    }
  };
  const preview = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const res = await fetch('/api/lettering/previews', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ size, lines: lines.map((l) => ({ ...l, text: rows.get(l.id).text, font: rows.get(l.id).font })) }) });
      const { paths = {} } = await res.json();
      for (const [id, v] of views) v.path.setAttribute('d', paths[id] || '');
    }, 250);
  };
  const set = (id, change) => { Object.assign(rows.get(id), change); refresh(); };
  build.onclick = () => finish(lines.filter((l) => rows.get(l.id).use === 'new').map((l) => ({ ...l, text: rows.get(l.id).text, font: rows.get(l.id).font })));
  all.onclick = () => { for (const r of rows.values()) if (!r.use && r.text.trim()) r.use = 'new'; refresh(); };
  none.onclick = () => finish([]);
  box.append(el('div', { className: 'head' }, el('h2', { textContent: `Check the lettering on ${name}` }), count, all, build, none),
    el('div', { textContent: `Confirm what each line says and its font. Confirmed lines become outlines of that font; everything else is traced.${lettering.ownFonts ? ' Fonts are the ones on this computer.' : ''}` }));
  // lines needing the artist come first
  for (const l of [...lines].sort((a, b) => (a.status === 'sure') - (b.status === 'sure') || a.id - b.id)) {
    const r = rows.get(l.id), view = viewOf(l, size);
    const image = () => svg('image', { href: `data:image/png;base64,${picture}`, width: size[0], height: size[1] });
    const group = (...kids) => svg('g', view.m ? { transform: view.m } : {}, ...kids);
    const path = svg('path', { fill: l.color });
    const figure = (title, content) => el('figure', {}, el('figcaption', { textContent: title }), svg('svg', { viewBox: view.box, style: `background:${background}` }, svg('clipPath', { id: `lc${l.id}-${title.length}` }, svg('rect', rectOf(view.box))), svg('g', { 'clip-path': `url(#lc${l.id}-${title.length})` }, content)));
    const input = el('input', { value: r.text, spellcheck: false });
    const select = el('select', {}, [...new Set([l.font, ...(l.candidates || []).map((x) => x[0])])].map((n) => el('option', { value: n, textContent: n })));
    const use = el('button', { textContent: 'Use new type' }), keep = el('button', { textContent: 'Keep traced' });
    input.oninput = () => { set(l.id, { text: input.value, use: null }); preview(); };
    select.onchange = () => { set(l.id, { font: select.value, use: null }); preview(); };
    use.onclick = () => { if (input.value.trim()) set(l.id, { use: 'new' }); };
    keep.onclick = () => set(l.id, { use: 'keep' });
    const row = el('div', { className: 'row' },
      el('div', { className: 'pair' }, figure('In the picture', group(image())), figure('New type', group(path))),
      l.status !== 'sure' ? el('div', { className: 'why', textContent: `Check: ${(l.reasons || []).join('; ') || 'not read with confidence'}` }) : null,
      el('div', { className: 'fields' }, input, select, use, keep));
    views.set(l.id, { row, path, use, keep });
    box.append(row);
  }
  document.body.append(box);
  refresh(); preview();
});
