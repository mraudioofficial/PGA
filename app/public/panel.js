// The side panel that opens on the right when PGA is done: everything it changed or made, in plain words. Click a line to see
// it in the drawing; every change has an Undo (and then a Redo). Nothing is changed quietly.
// All the words an artist reads are in TEXT, so a translation is one object.
import { TRAP_IN, readSeparations, separate, showArt, flipTrap, setTrap, setAllTraps, showTrap, hideTrap } from '/engine/separations.js';
import { readChanges, setChange, showChange, hideChange } from '/engine/tidy.js';

export const TEXT = {
  title: 'What PGA changed', close: 'Close', whole: 'Back to the whole drawing',
  separations: 'Separations and traps', again: 'Separate again', make: 'Separate colours', working: 'Working…', reading: 'Reading…',
  confirmAgain: 'Separate again from the art? Edits made on the separation layers are replaced. Flipped and undone traps are kept.',
  inksNote: 'The inks are on the "separations" layer, one sublayer per ink. The traps are a layer of their own, "traps", under it: the lighter ink reaches under the darker one.',
  inksOrder: 'Inks, light to dark:', trapsOn: 'Traps on', grows: 'grows under', flip: 'Flip', undo: 'Undo', redo: 'Redo',
  closeCall: 'These two are nearly as dark as each other: check which way it should go.',
  cleanup: 'Art clean-up', none: 'No clean-up changes were made.', showHint: 'Show where this is', showChange: 'Show it: the outline as it was is drawn in orange',
};
const CLOSE_CALL = 10;   // inks this close in lightness (CIE L*) do not say clearly which should spread

const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (k === 'class') n.className = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v); }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(c));
  return n;
};

export const openPanel = (editor, { notes = [] } = {}) => {
  document.getElementById('panel')?.remove();
  const root = el('aside', { id: 'panel' });
  document.body.append(root);
  document.body.classList.add('with-panel');
  let changes = [], seps, shown = '', busy = '', extra = [...notes];

  const refresh = async (v) => { changes = await readChanges(v); seps = await readSeparations(v); };
  const run = async (label, work) => {
    busy = label || 'working'; draw();
    try { const v = await editor(); await work(v); await refresh(v); } catch (e) { extra = [e.message]; } finally { busy = ''; draw(); }
  };
  const unlight = async (v) => { await hideTrap(v); await hideChange(v); };
  const close = async () => { try { await unlight(await editor()); } catch { /* editor gone */ } root.remove(); document.body.classList.remove('with-panel'); };

  const make = () => {
    if (seps && !confirm(TEXT.confirmAgain)) return;
    run('separate', async (v) => { shown = ''; extra = []; await hideChange(v); extra = (await separate(v, { traps: seps ? seps.on : true })).notes; });
  };
  const showC = (c) => run('', async (v) => { await hideTrap(v); await showChange(v, c.id); shown = `c${c.id}`; });
  const undo = (c) => run('undo', async (v) => {
    shown = ''; const had = await readSeparations(v);
    if (had) await showArt(v);
    await setChange(v, c.id, !c.on);
    if (had) extra = (await separate(v, { traps: had.on })).notes;
  });
  const showT = (t) => run('', async (v) => { await hideChange(v); await showTrap(v, t); shown = `t${t.id}`; });
  const flip = (t) => run('flip', async (v) => { const made = await flipTrap(v, t); await showTrap(v, made); shown = `t${made.id}`; });
  const toggle = (t) => run('trap', async (v) => { await setTrap(v, t, !t.on); });
  const allOn = () => run('traps', async (v) => { await setAllTraps(v, !seps.on); });
  const whole = () => run('', async (v) => { await unlight(v); await v.execute('view.fitArtboard', {}); shown = ''; });

  const btn = (label, onclick, alt = true) => el('button', { class: `btn${alt ? ' alt' : ''}`, onclick, disabled: !!busy }, label);
  const dot = (name) => { const ink = seps && seps.inks.find((i) => i.name === name); const i = el('i', { class: 'ink' }); if (ink) i.style.background = ink.hex; return i; };
  const close_call = (t) => { const a = seps.inks.find((i) => i.name === t.from), b = seps.inks.find((i) => i.name === t.into); return !!a && !!b && Math.abs(a.light - b.light) < CLOSE_CALL; };

  function draw() {
    const parts = [
      el('div', { class: 'trhead' }, el('strong', {}, TEXT.title), el('button', { class: 'x', onclick: close, 'aria-label': TEXT.close }, '✕')),
      shown && btn(TEXT.whole, whole),
      el('div', { class: 'trsect' }, TEXT.separations),
      btn(busy === 'separate' ? TEXT.working : seps ? TEXT.again : TEXT.make, make, !!seps),
      ...extra.map((n) => el('div', { class: 'cmsg warn' }, n)),
      seps && [
        el('div', { class: 'note' }, TEXT.inksNote),
        el('div', { class: 'note' }, `${TEXT.inksOrder} ${[...seps.inks].sort((a, b) => b.light - a.light).map((i) => i.name).join(', ')}.`),
        seps.traps.length > 0 && el('label', { class: 'tron' }, el('input', { type: 'checkbox', checked: seps.on, disabled: !!busy, onchange: allOn }), ` ${TEXT.trapsOn} (${String(TRAP_IN).replace(/^0/, '')}")`),
        seps.traps.map((t) => [
          el('div', { class: `trrow${shown === `t${t.id}` ? ' on' : ''}${t.on && seps.on ? '' : ' off'}` },
            el('button', { class: 'trname', disabled: !!busy, onclick: () => showT(t), title: TEXT.showHint }, dot(t.from), `${t.from} `, el('span', { class: 'note' }, TEXT.grows), ' ', dot(t.into), t.into),
            btn(TEXT.flip, () => flip(t)), btn(t.on ? TEXT.undo : TEXT.redo, () => toggle(t))),
          close_call(t) && el('div', { class: 'note' }, TEXT.closeCall),
        ]),
      ],
      el('div', { class: 'trsect' }, TEXT.cleanup),
      !changes.length && el('div', { class: 'note' }, busy ? TEXT.reading : TEXT.none),
      changes.map((c) => el('div', { class: `trrow${shown === `c${c.id}` ? ' on' : ''}${c.on ? '' : ' off'}` },
        el('button', { class: 'trname', disabled: !!busy, onclick: () => showC(c), title: TEXT.showChange }, c.words),
        c.kind !== 'seams-open' && btn(c.on ? TEXT.undo : TEXT.redo, () => undo(c)))),
    ];
    root.replaceChildren(...parts.flat(Infinity).filter(Boolean));
  }
  run('', async () => {});
  return { close, refresh: () => run('', async () => {}) };
};
