// Draws the extension's icons into <out>/icons: the logo in its colours while the extension keeps a
// connection (`on-*`), and in grey without one (`off-*`). The worker switches the toolbar between
// them (worker.ts's ICONS).
//
// With `--home`, the web app's for a phone's home screen instead (`home-*`; packages/web's
// scripts/home-screen.mjs): the logo on the whole square, since a phone rounds the corners itself
// and shows see-through ones black. The page is inside the circle Android never cuts into.
//
// With `--repo`, the two pictures of it that are kept in the repository, where <out> is the
// repository: the plugin's icon, and the README's. Run it after a change to the logo
// (packages/ui/src/logo.svg); icons.test.ts says when they're out of date.
//
//   node scripts/icons.mjs [--home | --repo] <out>

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { filled, GREY, icon } from "../../ui/scripts/draw-icon.mjs";

const SIZES = [16, 32, 48, 128];
/** An iPhone's, then the two Android asks for. */
const HOME_SIZES = [180, 192, 512];

/** Every set's icons, by path under the output directory. */
const SETS = {
  "--extension": () => SIZES.flatMap((size) => [[`icons/on-${size}.png`, icon(size)], [`icons/off-${size}.png`, icon(size, { colours: GREY })]]),
  "--home": () => HOME_SIZES.map((size) => [`icons/home-${size}.png`, filled(size)]),
  "--repo": () => [["plugin/.claude-plugin/icon.png", filled(1024)], ["docs/logo.png", icon(256)]],
};

// A script, never imported: it runs whenever node loads it. (A check that it was run, not
// imported, compared its own URL with argv, and missed wherever the two differ: a path with a
// space or a #, which the URL escapes, or one through a symlink, which Node resolves.)
const set = process.argv[2]?.startsWith("--") ? process.argv[2] : "--extension";
const out = process.argv[2] === set ? process.argv[3] : process.argv[2];
if (!out || !Object.hasOwn(SETS, set)) throw new Error("usage: node scripts/icons.mjs [--home | --repo] <out>");
const files = SETS[set]();
for (const [path, bytes] of files) {
  mkdirSync(dirname(join(out, path)), { recursive: true });
  writeFileSync(join(out, path), bytes);
}
console.log(`icons: ${set === "--repo" ? files.map(([path]) => path).join(" and ") : join(out, "icons")}, ${files.length} PNGs`);
