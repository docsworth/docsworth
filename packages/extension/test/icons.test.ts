import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ICONS } from "../src/worker.js";

// The icons the build draws (scripts/icons.mjs), read back as Chrome reads them: every one the
// manifest and the worker name is drawn, each a PNG of its size, the logo in its colours or in grey.

const EXT = process.env.DOCSWORTH_EXTENSION_ROOT!;
const REPO = join(EXT, "../..");
const manifest = JSON.parse(readFileSync(join(EXT, "public/manifest.json"), "utf8"));
const NAVY = [0x1e, 0x2a, 0x4a, 255], PAGE = [0xfb, 0xf7, 0xee, 255], FOLD = [0xd3, 0xc8, 0xb1, 255], TIE = [0xa6, 0x2b, 0x40, 255];
const GREY = [0x80, 0x80, 0x7b, 255], WHITE = [255, 255, 255, 255], GREY_FOLD = [0xd2, 0xd2, 0xce, 255];

/** Runs the build's step into a new directory. */
function draw(...set: string[]): string {
  const out = mkdtempSync(join(tmpdir(), "docsworth-icons-"));
  const r = spawnSync(process.execPath, [join(EXT, "scripts/icons.mjs"), ...set, out], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`icons.mjs failed:\n${r.stdout}${r.stderr}`);
  return out;
}

/** A PNG's size and RGBA pixels: the shape icons.mjs writes (8-bit RGBA, no filter, one IDAT). */
function decode(bytes: Buffer): { width: number; height: number; rows: Buffer; at(x: number, y: number): number[] } {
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
  return { width, height, rows, at: (x, y) => [...rows.subarray(y * stride + 1 + x * 4, y * stride + 1 + x * 4 + 4)] };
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

  it("names each file by its size, and draws a page in a bow tie, in a square with rounded corners", () => {
    for (const f of readdirSync(join(out, "icons"))) {
      const [, state, size] = /^(on|off)-(\d+)\.png$/.exec(f)!;
      const png = decode(readFileSync(join(out, "icons", f)));
      expect([png.width, png.height]).toEqual([Number(size), Number(size)]);
      const s = Number(size);
      const at = (x: number, y: number) => png.at(Math.floor(s * x), Math.floor(s * y));
      const [square, page, fold, tie] = state === "on" ? [NAVY, PAGE, FOLD, TIE] : [GREY, WHITE, GREY_FOLD, GREY];
      expect(at(0, 0)[3], f).toBe(0); // the corner, outside the rounded square
      expect(at(0.1, 0.5), f).toEqual(square); // left of the page
      expect(at(0.95, 0.5), f).toEqual(square); // and right of it
      expect(at(0.5, 0.25), f).toEqual(page); // over the tie
      expect(at(0.5, 0.75), f).toEqual(page); // and under it
      expect(at(0.5, 0.53), f).toEqual(tie); // its knot
      expect(at(0.36, 0.53), f).toEqual(tie); // and its wings
      expect(at(0.65, 0.53), f).toEqual(tie);
      // The corner is folded where there's room to see it, and in the small drawing is page.
      expect(at(0.35, 0.3), f).toEqual(s > 32 ? fold : page);
    }
  });

  it("draws them from a checkout whose path a URL escapes (a space, a #), or reached through a symlink", () => {
    // A check that the script was run, not imported, compared import.meta.url with argv: where a
    // URL escapes the path, or Node resolved a symlink in it (macOS's temp dir is under /var, a
    // link to /private/var), it drew nothing and exited 0, and Chrome refused the build.
    const dir = mkdtempSync(join(tmpdir(), "docsworth icons #"));
    try {
      for (const f of ["extension/scripts/icons.mjs", "ui/scripts/draw-icon.mjs", "ui/src/logo.svg", "ui/src/logo-small.svg"]) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        copyFileSync(join(EXT, "..", f), join(dir, f));
      }
      const r = spawnSync(process.execPath, [join(dir, "extension/scripts/icons.mjs"), join(dir, "out")], { encoding: "utf8" });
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

  it("draws a phone's home screen set, for the web app: the same logo, on a square with no corner cut off or see-through", () => {
    const home = draw("--home");
    try {
      expect(readdirSync(join(home, "icons")).sort()).toEqual(["home-180.png", "home-192.png", "home-512.png"]);
      for (const s of [180, 192, 512]) {
        const png = decode(readFileSync(join(home, "icons", `home-${s}.png`)));
        expect([png.width, png.height]).toEqual([s, s]);
        let seeThrough = 0;
        // What a phone may cut off, outside a circle 80% as wide, holds none of the page.
        let cut = 0;
        for (let y = 0; y < s; y++)
          for (let x = 0; x < s; x++) {
            const at = png.at(x, y);
            if (at[3] !== 255) seeThrough++;
            if (Math.hypot(x + 0.5 - s / 2, y + 0.5 - s / 2) > s * 0.4 && at[0] !== NAVY[0]) cut++;
          }
        expect([seeThrough, cut]).toEqual([0, 0]);
        expect(png.at(0, 0)).toEqual(NAVY);
        expect(png.at(Math.floor(s * 0.5), Math.floor(s * 0.25))).toEqual(PAGE);
        expect(png.at(Math.floor(s * 0.5), Math.floor(s * 0.53))).toEqual(TIE);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("has the plugin's and the README's pictures as the logo is now: after a change to it, `node packages/extension/scripts/icons.mjs --repo .` draws them again", () => {
    const drawn = draw("--repo");
    try {
      for (const [path, size] of [["plugin/.claude-plugin/icon.png", 1024], ["docs/logo.png", 256]] as const) {
        // By pixel: another Node may compress the same ones to other bytes.
        const [kept, now] = [REPO, drawn].map((dir) => decode(readFileSync(join(dir, path))));
        expect([kept!.width, kept!.height]).toEqual([size, size]);
        expect(kept!.rows.equals(now!.rows), path).toBe(true);
      }
    } finally {
      rmSync(drawn, { recursive: true, force: true });
    }
  });

  it("stops at a drawing it can't read whole, where an icon would be missing what it skipped", () => {
    const dir = mkdtempSync(join(tmpdir(), "docsworth-logo-"));
    try {
      const say = (change: (svg: string) => string): string => {
        for (const f of ["extension/scripts/icons.mjs", "ui/scripts/draw-icon.mjs", "ui/src/logo.svg", "ui/src/logo-small.svg"]) {
          mkdirSync(dirname(join(dir, f)), { recursive: true });
          const text = readFileSync(join(EXT, "..", f), "utf8");
          writeFileSync(join(dir, f), f === "ui/src/logo.svg" ? change(text) : text);
        }
        const r = spawnSync(process.execPath, [join(dir, "extension/scripts/icons.mjs"), join(dir, "out")], { encoding: "utf8" });
        return r.status === 0 ? "drawn" : r.stderr;
      };
      expect(say((svg) => svg)).toBe("drawn");
      expect(say((svg) => svg.replace("</svg>", '<circle cx="50" cy="50" r="9" fill="#a62b40"/></svg>'))).toContain("logo.svg holds more than a square and filled paths");
      expect(say((svg) => svg.replace('fill="#d3c8b1"', 'fill="#d3c8b1" opacity="0.5"'))).toContain("logo.svg holds more than a square and filled paths");
      expect(say((svg) => svg.replace("M40 16 H49 C67.8", "M40 16 H49 S67.8"))).toContain('"S" isn\'t drawn here');
      // Read in part, each of these would be an icon with a shape missing: a line with no letter of its own, a second outline, an open one.
      expect(say((svg) => svg.replace("M40 16 V31", "M40 16 40 31"))).toContain('"M" isn\'t drawn here');
      expect(say((svg) => svg.replace("H20 Z", "H20 Z M50 50 H60 V60 Z"))).toContain('"Z" isn\'t drawn here');
      expect(say((svg) => svg.replace("H20 Z", "H20"))).toContain("no Z ends");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
