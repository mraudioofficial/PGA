// The PGA menu beside the editor's own menus: every PGA function on its own, for whatever file is open, like a plug-in.
// They work on the "art" layer; a file without one is asked which layer is its art.
import { tidyArt } from '/engine/tidy.js';
import { closeSeamsRecorded } from '/engine/seams.js';
import { separate, readSeparations, showArt } from '/engine/separations.js';
import { straightenSelection, roundDots } from '/engine/straighten.js';
import { openPanel } from '/panel.js';

const STYLE = `#pga-button{position:fixed;right:190px;top:4px;z-index:2;background:#ec008c;color:#fff;border:0;border-radius:5px;padding:4px 12px;
font:600 13px system-ui,sans-serif;cursor:pointer}
body.with-panel #pga-button{right:530px}body.with-panel #pga-list{right:530px}
#pga-list{position:fixed;right:190px;top:32px;z-index:99997;min-width:270px;background:#2b2b2b;color:#e8e8e8;border:1px solid #555;border-radius:6px;
box-shadow:0 6px 24px rgba(0,0,0,.5);font:13px system-ui,sans-serif;padding:4px}
#pga-list div{padding:7px 12px;border-radius:4px;cursor:pointer}#pga-list div:hover{background:#3d5afe}
#pga-list hr{border:0;border-top:1px solid #444;margin:4px 0}`;

export const wirePgaMenu = ({ ready, say, open }) => {
  document.head.append(Object.assign(document.createElement('style'), { textContent: STYLE }));
  const button = Object.assign(document.createElement('button'), { id: 'pga-button', textContent: 'PGA ▾' });
  const picker = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,image/bmp,application/pdf' });
  document.body.append(button);
  let list = null, busy = false;
  const close = () => { if (list) list.remove(); list = null; };
  const report = (text, kind = 'ok') => { say(text, kind); setTimeout(() => say(''), 6000); };

  // the layer PGA works on, naming one "art" (with the artist's yes) when the file has none
  const artLayer = async (v) => {
    const { layers = [], selection = [] } = await v.request('document.inspect', {}).catch(() => ({}));
    let art = layers.find((l) => l.name === 'art');
    if (art) return art;
    const usable = layers.filter((l) => !/^(die cut|separations|traps|pga changes|lettering)/i.test(l.name));
    for (const l of usable) {
      const inside = (await v.execute('document.node', { id: l.id })).kind.children || [];
      if (selection.length ? inside.some((c) => selection.includes(c.id)) : inside.length) { art = l; break; }
    }
    if (!art) throw new Error('There is no art to work on. Open or drop a file first.');
    if (!confirm(`PGA works on a layer called "art". Use the layer "${art.name}" and rename it "art"?`)) return null;
    await v.execute('layer.setProps', { id: art.id, name: 'art' });
    return art;
  };
  // the selected shapes, or all of the art
  const shapes = async (v, art) => {
    const picked = (await v.request('document.inspect', {})).selection || [];
    return picked.length ? picked : ((await v.execute('document.node', { id: art.id })).kind.children || []).map((c) => c.id);
  };

  // a change to the art: the art comes back on screen for it, and separations that existed are made again from the result
  const onArt = (label, work) => async () => {
    if (busy) return;
    busy = true;
    try {
      const v = await ready();
      const art = await artLayer(v);
      if (!art) return;
      say(label);
      const had = await readSeparations(v);
      if (had) await showArt(v);
      await v.execute('layer.setCurrent', { id: art.id });
      const text = await work(v, art);
      const notes = had ? (await separate(v, { traps: had.on })).notes : [];
      openPanel(ready, { notes });
      report(text || 'Done.');
    } catch (e) { console.error(e); report(`Could not do that: ${e.message}`, 'bad'); } finally { busy = false; }
  };
  const separateNow = async () => {
    if (busy) return;
    busy = true;
    try {
      const v = await ready();
      if (!(await artLayer(v))) return;
      const had = await readSeparations(v);
      if (had && !confirm('Separate again from the art? Edits made on the separation layers are replaced.')) return;
      say('Separating the inks and trapping…');
      if (had) await showArt(v);
      const { notes } = await separate(v, { traps: had ? had.on : true });
      openPanel(ready, { notes });
      report('Separated and trapped.');
    } catch (e) { console.error(e); report(`Could not separate: ${e.message}`, 'bad'); } finally { busy = false; }
  };

  const entries = [
    ['Rebuild a picture or drawing…', () => picker.click()],
    null,
    ['Clean up the art', onArt('Cleaning up the art…', async (v) => { const made = await tidyArt(v); return `${made.length} clean-up change${made.length === 1 ? '' : 's'}.`; })],
    ['Make colours meet', onArt('Making the colours meet…', async (v) => (await closeSeamsRecorded(v, null)) || 'The colours meet.')],
    ['Straighten jagged edges', onArt('Straightening…', async (v, art) => { const sel = ((await v.request('document.inspect', {})).selection || []).length; if (!sel && !confirm('Straighten edges on all of the art? Select shapes first to limit it. Cmd+Z in the editor undoes it, one shape at a time.')) return 'Left as it was.'; const r = await straightenSelection(v, await shapes(v, art), 0.3); return `Straightened ${r.paths} shape(s): ${r.anchors} points removed.`; })],
    ['Make small blobs into round dots', onArt('Making dots round…', async (v, art) => `Made ${(await roundDots(v, await shapes(v, art))).dots} dot(s) round.`)],
    null,
    ['Separate colours and trap', separateNow],
    ['Show what PGA changed', () => openPanel(ready, { notes: [] })],
  ];
  picker.onchange = () => { const f = picker.files[0]; picker.value = ''; if (f) open(f); };
  button.onclick = () => {
    if (list) return close();
    list = Object.assign(document.createElement('div'), { id: 'pga-list' });
    for (const e of entries) {
      if (!e) { list.append(document.createElement('hr')); continue; }
      const row = Object.assign(document.createElement('div'), { textContent: e[0] });
      row.onclick = () => { close(); e[1](); };
      list.append(row);
    }
    document.body.append(list);
  };
  document.addEventListener('pointerdown', (e) => { if (list && !list.contains(e.target) && e.target !== button) close(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); }, true);
  return (w) => w.addEventListener('pointerdown', close, true);       // a click in the editor closes the menu
};
