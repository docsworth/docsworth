// Draws the extension's icons into <out>/icons: Docsworth's "D", white on a rounded square, in
// the web app's accent while the extension keeps a connection (`on-*`) and in grey without one
// (`off-*`). The worker switches the toolbar between them (worker.ts's ICONS).
//
// With `--home`, the web app's for a phone's home screen instead (`home-*`; packages/web's
// scripts/home-screen.mjs): the same D on the whole square, since a phone rounds the corners itself
// and shows see-through ones black. The D is inside the circle Android never cuts into.
//
//   node scripts/icons.mjs [--home] <out>

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACCENT, filled, icon } from "../../ui/scripts/draw-icon.mjs";

/** The accent, and a grey that reads on light and dark toolbars. */
const COLOURS = { on: ACCENT, off: [0x80, 0x80, 0x7b] };
const SIZES = [16, 32, 48, 128];
/** An iPhone's, then the two Android asks for. */
const HOME_SIZES = [180, 192, 512];

/** Every icon of the set, by its path under the output directory. */
function icons(home) {
  const files = {};
  if (home) for (const size of HOME_SIZES) files[`icons/home-${size}.png`] = filled(size, COLOURS.on);
  else for (const [state, colour] of Object.entries(COLOURS)) for (const size of SIZES) files[`icons/${state}-${size}.png`] = icon(size, colour);
  return files;
}

// A script, never imported: it runs whenever node loads it. (A check that it was run, not
// imported, compared its own URL with argv, and missed wherever the two differ: a path with a
// space or a #, which the URL escapes, or one through a symlink, which Node resolves.)
const home = process.argv[2] === "--home";
const out = process.argv[home ? 3 : 2];
if (!out) throw new Error("usage: node scripts/icons.mjs [--home] <out>");
mkdirSync(join(out, "icons"), { recursive: true });
const files = icons(home);
for (const [path, bytes] of Object.entries(files)) writeFileSync(join(out, path), bytes);
console.log(`icons: ${join(out, "icons")}, ${Object.keys(files).length} PNGs`);
