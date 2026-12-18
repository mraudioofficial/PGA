// PGA's right-click menu on the editor's canvas, for the selected shapes (all of the art when nothing is selected). Hold Shift to get the editor's own menu instead.
import { findStairs, straightenSelection, findDots, roundDots } from '/engine/straighten.js';
import { tidyArt, layerNamed } from '/engine/tidy.js';
import { separate, readSeparations, showArt } from '/engine/separations.js';
import { openPanel } from '/panel.js';

const STYLE = `.pga-menu{position:fixed;z-index:99999;min-width:260px;background:#2b2b2b;color:#e8e8e8;border:1px solid #555;border-radius:6px;
box-shadow:0 6px 24px rgba(0,0,0,.5);font:13px system-ui,sans-serif;padding:4px}
.pga-menu div{padding:7px 12px;border-radius:4px;cursor:pointer}.pga-menu div:hover{background:#3d5afe}
.pga-menu div.off{color:#888;cursor:default}.pga-menu div.off:hover{background:none}.pga-menu small{display:block;color:#aaa;margin-top:2px}`;

export const wireMenu = ({ frame, ready, say }) => {
  const st = document.createElement('style'); st.textContent = STYLE; document.head.appendChild(st);
  let menu = null, selected = [];
  const close = () => { if (menu) menu.remove(); menu = null; };
  const refresh = async () => { try { const v = await ready(); selected = (await v.request('document.inspect', {})).selection || []; } catch { selected = []; } };

  const open = async (x, y) => {
    close();
    await refresh();
    const v = await ready();
    let whole = false;
    if (!selected.length) {                                  // nothing selected: the offer is for all of the art
      const art = (await v.request('document.inspect', {})).layers.find((l) => l.name === 'art');
      if (!art) return;
      selected = ((await v.execute('document.node', { id: art.id })).kind.children || []).map((c) => c.id);
      whole = true;
    }
    menu = document.createElement('div'); menu.className = 'pga-menu';
    const mk = (html) => { const d = document.createElement('div'); d.className = 'off'; d.innerHTML = html; menu.appendChild(d); return d; };
    document.body.appendChild(menu);
    const ids = selected.slice();
    const where = whole ? ' (all of the art)' : '';
    menu.style.left = `${Math.min(x, innerWidth - 300)}px`; menu.style.top = `${Math.min(y, innerHeight - 280)}px`;
    const report = (text) => { say(text, 'ok'); setTimeout(() => say(''), 5000); };
    const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
    // each entry: how to find what it can do, the words when it can, and what it does
    const entries = [
      { find: async () => ({ n: ids.length }), n: (f) => f.n, none: 'Nothing to clean up here',
        text: (f) => `Clean up${whole ? ' all of the art' : ` ${plural(f.n, 'selected shape')}`}<small>True circles, rectangles and slots redrawn exact; other outlines smoothed with fewer points. Every change is listed in PGA changes, with Undo.</small>`,
        go: async () => {
          say('Cleaning up…');
          const had = await readSeparations(v);
          if (had) await showArt(v);
          const art = await layerNamed(v, 'art');
          if (art) await v.execute('layer.setCurrent', { id: art.id });
          const made = await tidyArt(v, whole ? null : ids);
          const notes = had ? (await separate(v, { traps: had.on })).notes : [];
          openPanel(ready, { notes });
          report(made.length ? `${plural(made.length, 'clean-up change')}.` : 'Nothing needed cleaning up.');
        } },
      { find: () => findStairs(v, ids, 0.3), n: (f) => f.anchors, none: 'No jagged edges to straighten here',
        text: (f) => `Straighten jagged edges${where}<small>${plural(f.anchors, 'point')} on ${plural(f.paths, 'shape')}: stair-steps and bumps become straight lines, never more than 0.3 pt from the edge. Corners stay sharp.</small>`,
        go: async () => { if (whole && !confirm('Straighten edges on all of the art? Select shapes first to limit it. Cmd+Z in the editor undoes it, one shape at a time.')) return; say('Straightening…'); const r = await straightenSelection(v, ids, 0.3); report(`Straightened ${plural(r.paths, 'shape')}: ${plural(r.anchors, 'point')} removed.`); } },
      { find: () => findDots(v, ids), n: (f) => f.dots, none: 'No small blobs to make round here',
        text: (f) => `Make small blobs into round dots${where}<small>${plural(f.dots, 'blob')} (nearly round, under 6 pt) become true circles of the same size.</small>`,
        go: async () => { say('Making dots round…'); const r = await roundDots(v, ids); report(`Made ${plural(r.dots, 'dot')} round.`); } },
    ];
    const rows = entries.map((e) => mk('Looking…'));
    entries.forEach(async (e, i) => {
      let f = null;
      try { f = await e.find(); } catch { /* nothing to offer */ }
      if (!menu) return;
      if (!f || !e.n(f)) { rows[i].innerHTML = e.none; return; }
      rows[i].className = ''; rows[i].innerHTML = e.text(f);
      rows[i].onclick = async () => { close(); try { await e.go(); } catch (err) { say(`Could not do that: ${err.message}`, 'err'); } };
    });
  };

  const wire = (w) => {
    w.addEventListener('pointerup', () => setTimeout(refresh, 60), true);
    w.addEventListener('keyup', () => setTimeout(refresh, 60), true);
    w.addEventListener('contextmenu', (e) => {
      if (e.shiftKey) return;                                  // Shift: the editor's own menu
      e.preventDefault(); e.stopImmediatePropagation();
      const r = frame.getBoundingClientRect();
      open(r.left + e.clientX, r.top + e.clientY);
    }, true);
  };
  document.addEventListener('pointerdown', (e) => { if (menu && !menu.contains(e.target)) close(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); }, true);
  return wire;
};
