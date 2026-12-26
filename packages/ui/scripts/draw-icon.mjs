// Docsworth's "D", white on a rounded square, as a PNG: the extension's icons, the Mac app's, and
// on the whole square a phone's home screen's.
// Drawn here from shapes, with no font and no image library, so a build gives the same bytes
// every time.

import { deflateSync } from "node:zlib";

/** The web app's accent (this package's --dw-accent). */
export const ACCENT = [0x2b, 0x5f, 0xa8];
/** How far in from each side the square is, of the whole. */
const MARGIN = 0.03;

/** How much of the square, in [0, 1] both ways, each shape covers at (x, y). */
const inRoundedSquare = (x, y) => {
  const lo = MARGIN, hi = 1 - MARGIN, r = 0.22;
  const cx = Math.min(Math.max(x, lo + r), hi - r);
  const cy = Math.min(Math.max(y, lo + r), hi - r);
  return x >= lo && x <= hi && y >= lo && y <= hi && (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
/** A "D": a stem and a half ellipse, `inset` in from the outline (0 for the outline itself). */
const inD = (x, y, inset) => {
  const x0 = 0.3 + inset, y0 = 0.24 + inset, y1 = 0.76 - inset, xc = 0.46, yc = 0.5;
  const rx = 0.26 - inset, ry = 0.26 - inset;
  if (y < y0 || y > y1 || x < x0) return false;
  return x <= xc || ((x - xc) / rx) ** 2 + ((y - yc) / ry) ** 2 <= 1;
};
const STROKE = 0.125;
const inGlyph = (x, y) => inD(x, y, 0) && !inD(x, y, STROKE);

/**
 * RGBA pixels of one icon, its square `margin` in from each side, each pixel sampled on an 8×8 grid for its
 * edges; `inSquare` is what isn't see-through.
 */
function pixels(size, [r, g, b], margin, inSquare) {
  // The shapes are drawn as at MARGIN; a wider one takes them all in with it.
  const scale = (1 - 2 * MARGIN) / (1 - 2 * margin);
  const shape = (at) => (margin === MARGIN ? at : MARGIN + (at - margin) * scale);
  const N = 8;
  const px = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++)
    for (let pxl = 0; pxl < size; pxl++) {
      let square = 0;
      let glyph = 0;
      for (let sy = 0; sy < N; sy++)
        for (let sx = 0; sx < N; sx++) {
          const x = shape((pxl + (sx + 0.5) / N) / size);
          const y = shape((py + (sy + 0.5) / N) / size);
          if (!inSquare(x, y)) continue;
          square++;
          if (inGlyph(x, y)) glyph++;
        }
      const at = (py * size + pxl) * 4;
      // White over the colour, by how much of what's covered is the glyph.
      const w = square ? glyph / square : 0;
      px[at] = Math.round(r + (255 - r) * w);
      px[at + 1] = Math.round(g + (255 - g) * w);
      px[at + 2] = Math.round(b + (255 - b) * w);
      px[at + 3] = Math.round((255 * square) / (N * N));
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

/** The icon, `size` pixels a side, its square in `colour` and `margin` in from each side. */
export const icon = (size, colour, margin = MARGIN) => png(size, pixels(size, colour, margin, inRoundedSquare));
/** The same, its colour over the whole square, to its corners. */
export const filled = (size, colour) => png(size, pixels(size, colour, MARGIN, () => true));
