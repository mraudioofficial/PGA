// Puts the PGA mark where VectorCraft draws its own dragon.
//
// VectorCraft's web build has its 128 px app icon compiled into the .wasm (include_bytes), so the dragon in the editor's
// top bar cannot be changed by swapping a file. Rebuilding the editor needs the Rust toolchain, so instead the server
// swaps the icon's bytes as it serves the .wasm: the PNG inside is found by its signature, and brand/pga-128.png
// (a 128 px PNG) is padded with a comment chunk to exactly the same length, so nothing else in the file moves.
// Only the original vendored files on disk stay untouched, and a newer VectorCraft release is patched the same way.
// If the editor has no single 128 px PNG inside (a release that changed that), the file is served as it came.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MARK = path.join(__dirname, 'brand', 'pga-128.png');

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** Where the PNGs of the given size sit in the file: [{at, length}] (a signature in compressed data is skipped). */
function pngsOfSize(buf, size) {
  const found = [];
  for (let at = buf.indexOf(SIGNATURE); at >= 0; at = buf.indexOf(SIGNATURE, at + 8)) {
    if (at + 33 > buf.length) break;
    const wide = buf.readUInt32BE(at + 16), high = buf.readUInt32BE(at + 20);
    let end = at + 8, ok = false;
    while (end + 12 <= buf.length && end - at < 1 << 20) {
      const length = buf.readUInt32BE(end), type = buf.toString('latin1', end + 4, end + 8);
      end += 12 + length;
      if (type === 'IEND') { ok = true; break; }
      if (!/^[A-Za-z]{4}$/.test(type)) break;
    }
    if (ok && wide === size && high === size) found.push({ at, length: end - at });
  }
  return found;
}

/** The mark as a PNG exactly `length` bytes long, or null if it does not fit. */
function markOfLength(length) {
  const png = fs.readFileSync(MARK);
  const iend = png.length - 12;                         // the last chunk of a PNG is its 12-byte IEND
  const room = length - png.length;
  if (room < 0) return null;
  if (room === 0) return png;
  if (room < 13) return null;                           // a chunk is at least 12 bytes; a 13th byte leaves a keyword
  const pad = chunk('tEXt', Buffer.concat([Buffer.from('Comment\0'), Buffer.alloc(room - 12 - 8, 0x20)]));
  return Buffer.concat([png.subarray(0, iend), pad, png.subarray(iend)]);
}

// The editor's own name where an artist reads it: menu items and the welcome screen. These strings are packed into the .wasm
// with nothing between them, so each phrase is replaced by one of exactly the same length (trailing spaces), which changes
// nothing else. Only whole phrases are touched, never the name inside file-format markers or identifiers.
const NAME = process.env.EDITOR_BRAND_NAME || 'PGA';
const PHRASES = ['Welcome to VectorCraft', 'About VectorCraft', 'Quit VectorCraft', 'Hide VectorCraft', 'VectorCraft Help'];
function renamePhrases(buffer) {
  let count = 0;
  for (const phrase of PHRASES) {
    const from = Buffer.from(phrase, 'latin1');
    const to = Buffer.from(phrase.replace('VectorCraft', NAME).padEnd(phrase.length, ' ').slice(0, phrase.length), 'latin1');
    for (let at = buffer.indexOf(from); at >= 0; at = buffer.indexOf(from, at + from.length)) {
      const next = buffer[at + from.length];
      if (!phrase.endsWith('VectorCraft') && next >= 0x61 && next <= 0x7a) continue;   // 'VectorCraft Help' inside a longer word
      to.copy(buffer, at); count += 1;
    }
  }
  return count;
}

const cache = new Map();   // file path -> {buffer, hash} | null

/** The editor's .wasm with the PGA mark in place of the dragon: {buffer, hash (sha384, base64)}; null = leave it. */
function brandedWasm(file) {
  if (cache.has(file)) return cache.get(file);
  let out = null;
  try {
    const original = fs.readFileSync(file);
    const spots = pngsOfSize(original, 128);
    const mark = spots.length === 1 ? markOfLength(spots[0].length) : null;
    if (mark) {
      const buffer = Buffer.from(original);
      mark.copy(buffer, spots[0].at);
      renamePhrases(buffer);
      out = { buffer, hash: crypto.createHash('sha384').update(buffer).digest('base64') };
    } else {
      console.warn('PGA mark not put into the editor: expected one 128 px icon in', path.basename(file), 'found', spots.length);
    }
  } catch (e) {
    console.warn('PGA mark not put into the editor:', e.message);
  }
  cache.set(file, out);
  return out;
}

/** Express handlers for the editor's folder. `patchDir` (optional, not in git) holds a rebuilt editor (the .js glue and the _bg.wasm,
 *  same file names as in `dir`): when a file is there it is served instead of the downloaded one. index.html gets the new hashes. */
function serve(dir, patchDir) {
  const pick = (name) => { const p = patchDir && path.join(patchDir, name); return p && fs.existsSync(p) ? p : path.join(dir, name); };
  const wasmFile = () => fs.readdirSync(dir).find((f) => f.endsWith('_bg.wasm'));
  const jsFile = () => fs.readdirSync(dir).find((f) => /^vectorcraft-web-[0-9a-f]+\.js$/.test(f));
  const jsCache = new Map();
  const script = (file) => { if (!jsCache.has(file)) { const buffer = fs.readFileSync(file); jsCache.set(file, { buffer, hash: crypto.createHash('sha384').update(buffer).digest('base64') }); } return jsCache.get(file); };
  const withHash = (html, name, hash) => html.replace(new RegExp('(href="\\./' + name.replace(/\./g, '\\.') + '"[^>]*integrity=")sha384-[^"]*"'), `$1sha384-${hash}"`);
  return {
    page(req, res, next) {
      const name = wasmFile(), js = jsFile();
      const wasm = name && brandedWasm(pick(name));
      if (!wasm) return next();
      // the page preloads the .wasm and the glue with integrity hashes; they have to match the files as served
      let html = withHash(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'), name, wasm.hash);
      if (js) html = withHash(html, js, script(pick(js)).hash);
      res.type('html').send(html.replace(/<title>VectorCraft<\/title>/, `<title>${NAME}</title>`).replace('content="VectorCraft"', `content="${NAME}"`).replace('Loading VectorCraft', `Loading ${NAME}`));
    },
    wasm(req, res, next) {
      const wasm = brandedWasm(pick(path.basename(req.path)));
      if (!wasm) return next();
      res.type('application/wasm').send(wasm.buffer);
    },
    script(req, res, next) {
      const file = pick(path.basename(req.path));
      if (!fs.existsSync(file)) return next();
      res.type('text/javascript').send(script(file).buffer);
    },
  };
}

module.exports = { renamePhrases, serve, brandedWasm, pngsOfSize, markOfLength };
