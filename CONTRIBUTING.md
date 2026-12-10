# Contributing to PGA

PGA is free for noncommercial use (PolyForm Noncommercial 1.0.0) and is built for production artists at print shops. Anything that saves an artist
work is welcome.

## Ground rules
- **Deterministic.** Plain geometry and fixed rules. No AI models in the pipeline: an artist has to be able to see why
  a shape moved. Every change the clean-up makes must be listed, undoable and recorded (see `engine/tidy.js`).
- **Guarded steps.** A step that makes the art worse than before (more gaps, a lost colour, further from the source
  picture) is undone, not shipped. Keep that in anything new (`keepOrUndo` in `engine/seams.js`).
- **Never commit customer files.** No drawings, logos or art from a job, even to show a bug. Make a small synthetic
  picture that shows the same problem. `.gitignore` blocks PDFs; keep it that way.
- **No trademarked data.** Do not add Pantone or other licensed colour libraries.

## Where things are
- `engine/`  runs inside the editor page: seams, clean-up, separations, traps.
- `tools/`   Python helpers that read engineer drawings (find the art, the cut lines, the dimensions).
- `app/`     the small server and the page that handles drops.

## Sending a change
1. Fork, branch, make one change at a time (small commits).
2. Say what artist problem it fixes, and show before and after on a synthetic picture or drawing.
3. Open a pull request. Industry-specific work (sign, apparel, packaging, textile) belongs in its own module so the
   core stays general.

## License of contributions
By opening a pull request you agree that your contribution is licensed under the PolyForm Noncommercial License 1.0.0,
and you grant the maintainer a perpetual, worldwide, irrevocable right to also license it under other terms,
including commercial licenses. If you cannot agree to that, please do not send code.
