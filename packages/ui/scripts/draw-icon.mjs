// The logo as a PNG, from src/logo.svg and src/logo-small.svg: the extension's icons, the Mac app's, a
// phone's home screen's, and the pictures of it kept in the repository.
// Filled here from the files' own paths, with no image library, so a build gives the same pixels every time.

import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

/** Each way is sampled this many times a pixel, for the edges. */
const N = 8;
/** What a curve is cut into: at 1024 px, less than a tenth of a pixel from it. */
const STEPS = 48;
/** How much of its size the page keeps on a square with no corners, so that a phone that cuts a circle out of it cuts none of the page. */
const INSIDE_A_CIRCLE = 0.9;

/**
 * A path's outline, as points: one M, then absolute L, H, V, C and Q, then Z, which is all our files use. Where a browser would
 * read more in it, this stops. An outline that crosses itself isn't told, and is filled as it isn't in a browser: don't draw one.
 */
function outline(d) {
  const tokens = d.match(/[A-Za-z]|-?[\d.]+/g);
  const points = [];
  let [x, y, command] = [0, 0, ""];
  const next = () => {
    const n = Number(tokens.shift());
    if (!Number.isFinite(n)) throw new Error(`draw-icon: a number is missing after ${command} in "${d}"`);
    return n;
  };
  const to = (px, py) => void points.push([(x = px), (y = py)]);
  while (tokens.length) {
    if (/[A-Za-z]/.test(tokens[0])) command = tokens.shift();
    if (command === "M" && !points.length) to(next(), next());
    else if (command === "L") to(next(), next());
    else if (command === "H") to(next(), y);
    else if (command === "V") to(x, next());
    else if (command === "Z" && !tokens.length) return points;
    else if (command === "C" || command === "Q") {
      // From here through its handles; a Q is the C whose handles are two thirds of the way to its one.
      const at = [[x, y], ...Array.from({ length: command === "C" ? 3 : 2 }, () => [next(), next()])];
      const [a, b, c, e] = at.length === 4 ? at : [at[0], ...[at[0], at[2]].map((p) => p.map((v, i) => v + ((at[1][i] - v) * 2) / 3)), at[2]];
      for (let i = 1; i <= STEPS; i++) {
        const t = i / STEPS, u = 1 - t;
        to(...[0, 1].map((k) => u ** 3 * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t ** 3 * e[k]));
      }
    } else throw new Error(`draw-icon: "${command}" isn't drawn here, in "${d}"`);
  }
  throw new Error(`draw-icon: no Z ends "${d}"`);
}

/** A drawing of ours: its square's colour and corner, and what's on it, back to front. All in 0 to 1. */
function read(file) {
  const svg = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8").replace(/<!--[\s\S]*?-->/g, "");
  const square = /<rect width="100" height="100" rx="([\d.]+)" fill="(#[\da-f]{6})"\/>/.exec(svg);
  const paths = [...svg.matchAll(/<path d="([^"]+)" fill="(#[\da-f]{6})"\/>/g)];
  // Whatever else is in the file would be missing from every icon.
  if (!square || svg.match(/<(?!\/|svg\b)/g).length !== paths.length + 1) throw new Error(`draw-icon: ${file} holds more than a square and filled paths`);
  return { corner: square[1] / 100, colour: square[2], paths: paths.map(([, d, fill]) => ({ fill, outline: outline(d).map((p) => p.map((v) => v / 100)) })) };
}
const LARGE = read("logo.svg");
const SMALL = read("logo-small.svg");

/** The logo in grey, for what isn't connected. */
export const GREY = { "#1e2a4a": "#80807b", "#a62b40": "#80807b", "#fbf7ee": "#ffffff", "#d3c8b1": "#d2d2ce" };

/** RGBA pixels of the logo. `margin` is see-through on each side; `full` has the square's colour to the corners instead. */
function pixels(size, { margin = 0, full = false, colours = {} }) {
  const { corner, colour, paths } = size <= 32 ? SMALL : LARGE;
  const inks = [colour, ...paths.map((p) => p.fill)].map((c) => (colours[c] ?? c).match(/[\da-f]{2}/g).map((h) => parseInt(h, 16)));
  const wide = size * N;
  const [lo, hi] = full ? [0, 1] : [margin, 1 - margin];
  // Where a point of the drawing is on the icon: in the square, and on a full one a little in from it.
  const scale = full ? INSIDE_A_CIRCLE : hi - lo;
  const onIcon = (v) => 0.5 + (v - 0.5) * scale;
  const edges = paths.map(({ outline: o }) => o.map((a, i) => [a, o[(i + 1) % o.length]].map((q) => q.map(onIcon))));
  const px = Buffer.alloc(size * size * 4);
  // Each sample is the number of the topmost ink there, or 0 for none.
  const row = new Uint8Array(wide);
  const sums = new Float64Array(size * 4);
  const fill = (from, to, ink) => row.fill(ink, Math.max(0, Math.ceil(from * wide - 0.5)), Math.max(0, Math.ceil(to * wide - 0.5)));
  for (let sy = 0; sy < wide; sy++) {
    const y = (sy + 0.5) / wide;
    row.fill(0);
    if (y >= lo && y < hi) {
      const r = full ? 0 : corner * (hi - lo);
      const up = Math.max(lo + r - y, y - (hi - r), 0);
      const inset = r - Math.sqrt(Math.max(r * r - up * up, 0));
      fill(lo + inset, hi - inset, 1);
    }
    edges.forEach((of, i) => {
      const at = of.filter(([a, b]) => a[1] <= y !== b[1] <= y).map(([a, b]) => a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
      at.sort((a, b) => a - b);
      for (let k = 0; k < at.length; k += 2) fill(at[k], at[k + 1], i + 2);
    });
    for (let sx = 0; sx < wide; sx++) {
      if (!row[sx]) continue;
      const ink = inks[row[sx] - 1];
      const p = Math.floor(sx / N) * 4;
      for (let k = 0; k < 3; k++) sums[p + k] += ink[k];
      sums[p + 3]++;
    }
    if (sy % N < N - 1) continue;
    // A row of pixels is done: each is the mean of its inks, and as see-through as it's empty.
    const from = Math.floor(sy / N) * size * 4;
    for (let p = 0; p < sums.length; p += 4) {
      const inked = sums[p + 3];
      for (let k = 0; k < 3; k++) px[from + p + k] = inked ? Math.round(sums[p + k] / inked) : 0;
      px[from + p + 3] = Math.round((255 * inked) / (N * N));
    }
    sums.fill(0);
  }
  return px;
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
};

/** A PNG of RGBA pixels: 8 bits a channel, no filter, no interlace. */
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** The logo, `size` pixels a side, on its rounded square: `margin` in from each side, and in other `colours` if it's to be. */
export const icon = (size, { margin, colours } = {}) => png(size, pixels(size, { margin, colours }));
/** The same with the square's colour to its corners, for what cuts a shape of its own out of it: a phone, or an account's picture. */
export const filled = (size) => png(size, pixels(size, { full: true }));
