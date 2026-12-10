// A stepped layout keeps each ink apart: an "Art" layer with one sublayer per ink, and the traps on a "Traps" layer of their
// own under it (one sublayer per ink that grows). Opening it, each ink is given its own spot swatch again and set to
// overprint (the SVG the stepping goes through carries neither), so plates output by colour come out one film per spot colour,
// each with its trap. The Traps layer is the one switch: off for digital, on for screen.

const runner = (v) => (id, params) => v.execute(id, params || {});
const childrenOf = (n) => (n.kind && n.kind.children) || n.children || [];
const topLayers = async (v) => (await v.request('document.inspect', {})).layers || [];
const shortName = (swatch) => swatch.replace(/^PANTONE /i, 'PMS ').replace(/ C$/, '');
const leavesOf = async (v, id, out = []) => {
  const n = await v.execute('document.node', { id });
  const kids = childrenOf(n);
  if (!kids.length || (n.kind && n.kind.type === 'compound')) out.push(n);
  else for (const c of kids) await leavesOf(v, c.id, out);
  return out;
};

// The Traps layer of a stepped layout: { id, on } or null
export const readStepTraps = async (v) => {
  const tl = (await topLayers(v)).find((l) => /^traps$/i.test(l.name));
  if (!tl) return null;
  const subs = childrenOf(await v.execute('document.node', { id: tl.id }));
  return subs.length && subs.every((c) => c.kind && c.kind.type === 'layer') ? { id: tl.id, on: tl.visible !== false, inks: subs.map((s) => s.name) } : null;
};

export const setStepTraps = async (v, on) => {
  const t = await readStepTraps(v);
  if (t) await v.execute('layer.setProps', { id: t.id, visible: on });
};

// -> a note, or ''
export const restoreInks = async (v) => {
  const run = runner(v);
  const layers = (await topLayers(v)).filter((l) => /^(art|traps)$/i.test(l.name));
  const swatches = ((await run('swatch.list')).swatches || []).filter((s) => s.hex);
  const lost = new Set();
  let inks = 0;
  for (const layer of layers) {
    const wasHidden = layer.visible === false;
    if (wasHidden) await run('layer.setProps', { id: layer.id, visible: true });
    try {
      for (const sub of childrenOf(await v.execute('document.node', { id: layer.id }))) {
        if (!(sub.kind && sub.kind.type === 'layer')) continue;
        const kids = childrenOf(await v.execute('document.node', { id: sub.id }));
        const instances = kids.filter((c) => c.kind && c.kind.type === 'symbolinstance').map((c) => c.id);
        if (!instances.length) continue;           // already real objects (a saved layout reopened)
        await run('symbol.breakLink', { ids: instances });
        const ids = (await leavesOf(v, sub.id)).map((n) => n.id);
        const swatch = swatches.find((s) => shortName(s.name) === sub.name);
        if (swatch) await run('paint.setFill', { ids, swatch: swatch.name });
        else if (!/^(black|white)$/i.test(sub.name)) lost.add(sub.name);
        if (!/^white$/i.test(sub.name)) await run('attributes.set', { ids, overprintFill: true });
        inks += 1;
      }
    } finally {
      if (wasHidden) await run('layer.setProps', { id: layer.id, visible: false });
    }
  }
  await run('select.none');
  if (!inks) return '';
  return `Each ink is its own spot colour again (overprinting, except white).${lost.size ? ` No swatch was found for ${[...lost].join(', ')}.` : ''}`;
};
