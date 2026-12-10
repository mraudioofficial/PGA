// Real type in place of a picture's lettering. tools/read-lettering.py says what each line reads, in which font, and
// where; this turns the lines the artist accepted into outlines (fontkit) at those places. Plain geometry only.
const fs = require('fs');
const path = require('path');
const fontkit = require('fontkit');

const SLANT = 0.2126;                       // 12 degrees, the same lean read-lettering.py gives a font with no italic
const bad = (message) => Object.assign(new Error(message), { status: 400 });

// PGA_FONTS (one or more folders), else the repo's fonts/ when it holds fonts, else this computer's own fonts ([]).
function fontDirs(root) {
  if (process.env.PGA_FONTS) return process.env.PGA_FONTS.split(path.delimiter).filter(Boolean);
  const shop = path.join(root, 'fonts');
  const has = (dir) => fs.existsSync(dir) && fs.readdirSync(dir, { withFileTypes: true }).some((e) => (e.isDirectory() ? has(path.join(dir, e.name)) : /\.(ttf|otf|ttc)$/i.test(e.name)));
  return has(shop) ? [shop] : [];
}

const open = new Map();
// A font is looked up by name in the list the reader wrote; a request never says which file to read.
function openFont(cache, name) {
  const index = JSON.parse(fs.readFileSync(path.join(cache, 'fonts.json'), 'utf8'));
  if (!Object.prototype.hasOwnProperty.call(index, name)) throw bad(`PGA does not have the font "${name}".`);
  const entry = index[name];
  const key = `${entry.path}#${entry.index}`;
  if (!open.has(key)) {
    let font = fontkit.openSync(entry.path);
    if (font.fonts) font = font.fonts[entry.index];
    open.set(key, font);
  }
  return { font: open.get(key), slant: entry.slant ? SLANT : 0 };
}

const num = (v) => { const n = Number(v); if (!Number.isFinite(n) || Math.abs(n) > 1e6) throw bad('A lettering line is damaged. Drop the file again.'); return n; };

// One line -> outline commands in the picture's own coordinates. size = [width, height] of that picture.
function lineCommands(cache, line, size) {
  const { font, slant } = openFont(cache, String(line.font));
  const [W, H] = size.map(num);
  const cap = num(line.cap), base = num(line.base), turn = Number(line.turn) || 0;
  const text = String(line.text == null ? '' : line.text).replace(/\s+/g, ' ').trim();
  if (text.length > 300) throw bad('A line of lettering is longer than 300 characters.');
  const measured = (line.words || []).map((w) => ({ x0: num(w.x0), x1: num(w.x1) }));
  if (!text || !measured.length) return [];
  const typed = text.split(' ');
  // as many words as were measured: each goes where it was; otherwise the whole line spans the measured line
  const words = typed.length === measured.length ? typed.map((t, i) => ({ t, ...measured[i] })) : [{ t: text, x0: measured[0].x0, x1: measured[measured.length - 1].x1 }];
  const capUnits = font.glyphForCodePoint(72).bbox.maxY;
  const s = cap / capUnits;
  // the second pass: a mark the picture shows leaning the other way (an upright "=" in italic lettering) is set that way,
  // but only while the line still says what was read, in the font it was read in, and the artist has not undone it
  const bare = text.replace(/ /g, '');
  const leans = Array.isArray(line.leans) && line.leanText === bare && line.leanFont === line.font && line.leans.length === [...bare].length ? line.leans : [];
  const undone = new Set((line.leansUndone || []).map(Number));
  const side = (i) => (leans[i] && !undone.has(i) ? leans[i] : null);
  // the turned view the line was read in -> the picture as it stands
  const upright = turn === 1 ? (x, y) => [y, H - x] : turn === 3 ? (x, y) => [W - y, x] : (x, y) => [x, y];
  const out = [];
  let seen = 0;
  for (const word of words) {
    const run = font.layout(word.t);
    const chars = [...word.t];
    const index = chars.map((ch) => (ch === ' ' ? -1 : seen++));        // each character's place among the line's marks
    // each glyph with its own face: the line's, unless the picture showed that mark leaning the other way
    const parts = run.glyphs.map((g, i) => {
      const other = run.glyphs.length === chars.length && index[i] >= 0 ? side(index[i]) : null;
      if (!other) return { g, lean: slant, u: 1 };
      const face = openFont(cache, other);
      const alt = face.font.glyphForCodePoint(chars[i].codePointAt(0));
      return alt && alt.id ? { g: alt, lean: face.slant, u: font.unitsPerEm / face.font.unitsPerEm } : { g, lean: slant, u: 1 };
    });
    let pen = 0, lo = Infinity, hi = -Infinity;
    const at = run.glyphs.map((g, i) => {
      const x = pen + run.positions[i].xOffset;
      pen += run.positions[i].xAdvance;
      const { g: gl, lean, u } = parts[i];
      for (const c of gl.path.commands) for (let j = 0; j < c.args.length; j += 2) {
        const px = x + c.args[j] * u + lean * c.args[j + 1] * u;
        lo = Math.min(lo, px); hi = Math.max(hi, px);
      }
      return x;
    });
    if (!(hi > lo)) continue;
    const k = run.glyphs.length > 1 ? (word.x1 - word.x0) / ((hi - lo) * s) : 1;   // the width the picture shows
    parts.forEach(({ g, lean, u }, i) => {
      for (const c of g.path.commands) {
        const args = [];
        for (let j = 0; j < c.args.length; j += 2) {
          const fx = c.args[j] * u, fy = c.args[j + 1] * u;
          args.push(...upright(word.x0 + (at[i] + fx + lean * fy - lo) * s * k, base - fy * s));
        }
        out.push({ command: c.command, args });
      }
    });
  }
  return out;
}

const LETTER = { moveTo: 'M', lineTo: 'L', quadraticCurveTo: 'Q', bezierCurveTo: 'C', closePath: 'Z' };
const pathData = (commands, to) => commands.map((c) => {
  const pts = [];
  for (let j = 0; j < c.args.length; j += 2) pts.push(to(c.args[j], c.args[j + 1]).map((v) => +v.toFixed(3)).join(' '));
  return `${LETTER[c.command]}${pts.join(' ')}`;
}).join('');

// For the check screen: each line's outlines over the picture itself.
function previews(cache, size, lines) {
  const paths = {};
  for (const line of lines) paths[line.id] = pathData(lineCommands(cache, line, size), (x, y) => [x, y]);
  return paths;
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(String(hex).slice(i, i + 2), 16));
// the line's colour, taken to the art's own flat colour when one is close, so both trace to the same swatch
const snap = (hex, palette) => {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return '#000000';
  const a = rgb(hex);
  const near = (palette || []).filter((c) => /^#[0-9a-f]{6}$/i.test(c)).map((c) => ({ c, d: Math.max(...rgb(c).map((v, i) => Math.abs(v - a[i]))) })).sort((x, y) => x.d - y.d)[0];
  return near && near.d < 90 ? near.c : hex;
};

// The accepted lines, in the drawing's page points (where the die lines and the art already are), plus the boxes on the
// die-fitted picture that the old lettering fills, to be painted out of it before tracing.
function forProof(cache, { size, lines, toFlat, flatSize, artBounds, colors }) {
  const m = toFlat.map(num), A = artBounds.map(num), [fw, fh] = flatSize.map(num);
  const flat = (x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const page = (x, y) => { const [u, v] = flat(x, y); return [A[0] + (u * (A[2] - A[0])) / fw, A[1] + (v * (A[3] - A[1])) / fh]; };
  const paths = [], boxes = [];
  for (const line of lines) {
    const d = pathData(lineCommands(cache, line, size), page);
    if (!d) continue;
    paths.push(`<path fill="${snap(line.color, colors)}" d="${d}"/>`);
    for (const letter of line.letters || []) {
      const [x0, y0, x1, y1] = letter.map(num);
      const pts = [flat(x0, y0), flat(x1, y0), flat(x1, y1), flat(x0, y1)];
      boxes.push({ box: [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))], color: /^#[0-9a-f]{6}$/i.test(line.color) ? line.color : '#000000' });
    }
  }
  const w = A[2] + 20, h = A[3] + 20;
  const svg = paths.length ? `<svg xmlns="http://www.w3.org/2000/svg" width="${w}pt" height="${h}pt" viewBox="0 0 ${w} ${h}">${paths.join('')}</svg>` : null;
  return { svg, boxes };
}

module.exports = { fontDirs, previews, forProof, lineCommands };
