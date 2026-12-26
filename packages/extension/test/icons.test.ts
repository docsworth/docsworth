import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ICONS } from "../src/worker.js";

// The icons the build draws (scripts/icons.mjs), read back as Chrome reads them: every one the
// manifest and the worker name is drawn, each a PNG of its size, the D white on its colour.

const EXT = process.env.DOCSWORTH_EXTENSION_ROOT!;
const manifest = JSON.parse(readFileSync(join(EXT, "public/manifest.json"), "utf8"));

/** Runs the build's step into a new directory. */
function draw(...set: string[]): string {
  const out = mkdtempSync(join(tmpdir(), "docsworth-icons-"));
  const r = spawnSync(process.execPath, [join(EXT, "scripts/icons.mjs"), ...set, out], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`icons.mjs failed:\n${r.stdout}${r.stderr}`);
  return out;
}

/** A PNG's size and RGBA pixels: the shape icons.mjs writes (8-bit RGBA, no filter, one IDAT). */
function decode(bytes: Buffer): { width: number; height: number; at(x: number, y: number): number[] } {
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  let off = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (off < bytes.length) {
    const len = bytes.readUInt32BE(off);
    const type = bytes.toString("latin1", off + 4, off + 8);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      expect([data[8], data[9], data[12]]).toEqual([8, 6, 0]); // 8 bits, RGBA, not interlaced
    }
    if (type === "IDAT") idat.push(data);
    off += 12 + len;
  }
  const rows = inflateSync(Buffer.concat(idat));
  const stride = width * 4 + 1;
  for (let y = 0; y < height; y++) expect(rows[y * stride]).toBe(0); // no filter
  return { width, height, at: (x, y) => [...rows.subarray(y * stride + 1 + x * 4, y * stride + 1 + x * 4 + 4)] };
}

describe("the icons", () => {
  let out = "";
  beforeAll(() => void (out = draw()));
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it("draws every icon the manifest and the worker name, and nothing else", () => {
    const named = new Set<string>([
      ...Object.values<string>(manifest.icons),
      ...Object.values<string>(manifest.action.default_icon),
      ...Object.values(ICONS.on.path),
      ...Object.values(ICONS.off.path),
    ]);
    const drawn = readdirSync(join(out, "icons")).map((f) => `icons/${f}`);
    for (const path of named) expect(drawn).toContain(path);
    expect(drawn.sort()).toEqual([16, 32, 48, 128].flatMap((s) => [`icons/off-${s}.png`, `icons/on-${s}.png`]).sort());
  });

  it("shows the toolbar grey until the worker says a token is kept, and the extension in colour", () => {
    expect(manifest.action.default_icon).toEqual(ICONS.off.path);
    expect(manifest.action.default_title).toBe(ICONS.off.title);
    expect(Object.values(manifest.icons).every((p) => String(p).startsWith("icons/on-"))).toBe(true);
  });

  it("names each file by its size, and draws the D white on the colour, in a square with rounded corners", () => {
    for (const f of readdirSync(join(out, "icons"))) {
      const [, state, size] = /^(on|off)-(\d+)\.png$/.exec(f)!;
      const png = decode(readFileSync(join(out, "icons", f)));
      expect([png.width, png.height]).toEqual([Number(size), Number(size)]);
      const s = Number(size);
      const colour = state === "on" ? [0x2b, 0x5f, 0xa8, 255] : [0x80, 0x80, 0x7b, 255];
      expect(png.at(0, 0)[3]).toBe(0); // the corner, outside the rounded square
      expect(png.at(Math.floor(s * 0.15), Math.floor(s * 0.5))).toEqual(colour); // left of the D
      expect(png.at(Math.floor(s * 0.34), Math.floor(s * 0.5))).toEqual([255, 255, 255, 255]); // the D's stem
      expect(png.at(Math.floor(s * 0.5), Math.floor(s * 0.5))).toEqual(colour); // inside the D's bowl
    }
  });

  it("draws them from a checkout whose path a URL escapes (a space, a #), or reached through a symlink", () => {
    // A check that the script was run, not imported, compared import.meta.url with argv: where a
    // URL escapes the path, or Node resolved a symlink in it (macOS's temp dir is under /var, a
    // link to /private/var), it drew nothing and exited 0, and Chrome refused the build.
    const dir = mkdtempSync(join(tmpdir(), "docsworth icons #"));
    try {
      const [script, drawing] = ["extension/scripts/icons.mjs", "ui/scripts/draw-icon.mjs"].map((f) => join(dir, f));
      for (const to of [script!, drawing!]) mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(EXT, "scripts/icons.mjs"), script!);
      copyFileSync(join(EXT, "../ui/scripts/draw-icon.mjs"), drawing!);
      const r = spawnSync(process.execPath, [script!, join(dir, "out")], { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(readdirSync(join(dir, "out", "icons")).sort()).toEqual(readdirSync(join(out, "icons")).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("draws the same bytes every time", () => {
    const again = draw();
    try {
      for (const f of readdirSync(join(out, "icons"))) expect(readFileSync(join(again, "icons", f)).equals(readFileSync(join(out, "icons", f)))).toBe(true);
    } finally {
      rmSync(again, { recursive: true, force: true });
    }
  });

  it("draws a phone's home screen set, for the web app: the same D, on a square with no corner cut off or see-through", () => {
    const home = draw("--home");
    try {
      expect(readdirSync(join(home, "icons")).sort()).toEqual(["home-180.png", "home-192.png", "home-512.png"]);
      for (const s of [180, 192, 512]) {
        const png = decode(readFileSync(join(home, "icons", `home-${s}.png`)));
        expect([png.width, png.height]).toEqual([s, s]);
        const accent = [0x2b, 0x5f, 0xa8, 255];
        let seeThrough = 0;
        // What a phone may cut off, outside a circle 80% as wide, holds none of the D.
        let cut = 0;
        for (let y = 0; y < s; y++)
          for (let x = 0; x < s; x++) {
            const at = png.at(x, y);
            if (at[3] !== 255) seeThrough++;
            if (Math.hypot(x + 0.5 - s / 2, y + 0.5 - s / 2) > s * 0.4 && at[0] !== accent[0]) cut++;
          }
        expect([seeThrough, cut]).toEqual([0, 0]);
        expect(png.at(0, 0)).toEqual(accent);
        expect(png.at(Math.floor(s * 0.34), Math.floor(s * 0.5))).toEqual([255, 255, 255, 255]);
        expect(png.at(Math.floor(s * 0.5), Math.floor(s * 0.5))).toEqual(accent);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
