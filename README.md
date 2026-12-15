![PGA: Production Grade Art](docs/banner.png)

# PGA: Production Grade Art

**Prepress software for screen printing, digital printing and decal shops.** PGA is a free-to-use (noncommercial),
source-available, no-AI tool that does the production artist's repetitive work: it rebuilds an engineer's drawing (PDF) or any
picture (PNG, JPG, WebP) as clean vector art on layers, then does **colour separations** and **trapping** (ink traps, overprint
spread, dot-pattern trapping on halftone and one-bit bitmaps) so the file is ready for films, plates or a digital cutter.

Keywords: prepress, print production, screen printing, trapping, colour separation, spot colours, die cut, kiss cut, decals,
nameplates, overlays, vector tracing, bitmap to vector, halftone dots, SVG, PDF, artwork clean-up.

PGA reads the drawing the way a production artist would and applies fixed rules, so the result is the same every time.

**From an engineer's drawing (PDF)**
- picks the sheet with the most detailed art, and finds the part's size and cut lines;
- keeps the drawing's vector art as it is, and places its high-resolution one-colour bitmaps untouched, each in its ink;
- takes out areas the drawing marks as die-cut by a pattern, knocks them out of the black with 6 pt of bleed, bleeds the
  outline outward and puts a cross in each window;
- separates one layer per ink and traps the flat-colour shapes and the drawing's one-colour grey bitmaps: the lighter grey
  spreads under the darker one, and a dot pattern is carried on under the darker grey as far as the normal trap.

**From a picture (PNG, JPG, WebP) or art that has to be traced**
- reads lettering, matches it to a font on your computer and, once you confirm each line, sets it as outlines of that font
  instead of tracing it (see Fonts below);
- traces it in flat colours, straightens what should be straight, squares up circles and corners;
- closes the seams where colours nearly meet, each step checked against the source and undone if it makes things worse;
- separates and traps. Changes are listed beside the editor, where they can be undone.

No AI model: plain geometry and fixed rules, so the result is the same every time and can be explained. The editor is
VectorCraft (MIT/Apache), so the finished file can be edited and exported straight away. Check every file before you make
films or plates from it.

The **PGA** menu beside the editor's menus runs each step by itself on whatever file is open: clean up, make colours
meet, straighten, round dots, separate and trap. It works on the layer called "art" and asks before renaming one.

Right-click in the editor to straighten jagged edges or make small blobs into round dots. Shift+right-click for the
editor's own menu.

## Run it
You need:
- **Node.js 18 or newer** ([nodejs.org](https://nodejs.org))
- **Python 3**
- **poppler**: `brew install poppler` on macOS, `sudo apt install poppler-utils` on Debian or Ubuntu
- `git`, `curl` and `unzip` (already there on macOS and most Linux systems)

The steps below are for macOS and Linux. On Windows, use WSL.

```
git clone <this repo> pga
cd pga
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
sh scripts/fetch-vectorcraft.sh          # downloads the editor into vc/ (once, about 40 MB)
cd app
npm install
npm start                                # http://localhost:4300
```
Open http://localhost:4300 and drag a PDF drawing or a picture onto the editor. A detailed drawing can take a few
minutes.

PGA only answers the computer it runs on. To share it with other computers on your network, start it with
`HOST=0.0.0.0 npm start`. It has no sign-in, so do that only on a network you trust.

Next time, from the `pga` folder:
```
. .venv/bin/activate
cd app && npm start
```

## Fonts
PGA ships no fonts. It matches lettering against the **fonts installed on your computer**, so the more you have, the better
the chance of finding the right one. Always check the font it picked.

- **Adobe Express is a good way to get a lot of fonts.** A paid plan lets you search for and download Adobe's licensed
  fonts. They don't install by themselves: search for the ones you need and add them to your computer.
- [Google Fonts](https://fonts.google.com) is a large free library. Download a family, unzip it, and install it (on macOS,
  double-click the font files, which opens Font Book).
- Fonts that came with a customer's job can be installed the same way, if their licence allows it.
- To match against your shop's own font folder only, start PGA with `PGA_FONTS=/path/to/fonts npm start`, or put the fonts
  in a `fonts/` folder inside `pga`. On Windows with WSL, `PGA_FONTS=/mnt/c/Windows/Fonts` reaches the Windows fonts.

The first read after fonts change takes longer.

## Contribute
See [CONTRIBUTING.md](CONTRIBUTING.md). Licence: PolyForm Noncommercial 1.0.0, free for noncommercial use; businesses need a commercial license: email Tom@aacf.dev ([COMMERCIAL.md](COMMERCIAL.md)). Third-party notices: [NOTICE.md](NOTICE.md).

## Layout
- `engine/` seams, clean-up, separations and traps (runs in the editor page)
- `tools/` Python readers for engineer drawings
- `app/` the server and the drop handler

Known limits (v1): for pictures, white connected to the edge is treated as the page and the art is sized to 400 pt on its
long side. Ink names are taken from the colours; check them against the job.
