import { crc32, deflateSync } from "node:zlib";

// Small, real images built from their bytes, so every header and chunk is visible in the tests
// that read uploads (attachments, the write path, ui_attachment).

const u32be = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

/** A PNG chunk with its real CRC. */
export const pngChunk = (type: string, data: Buffer = Buffer.alloc(0)) => {
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  return Buffer.concat([u32be(data.length), td, u32be(crc32(td))]);
};
export const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const IHDR = pngChunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]));
export const IDAT = pngChunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0, 255])));
export const IEND = pngChunk("IEND");
/** A 1×1 PNG, with any chunks given between its header and its data. */
export const png = (...middle: Buffer[]) => Buffer.concat([PNG_SIG, IHDR, ...middle, IDAT, IEND]);
/** A valid PNG that differs from `png()` by one ancillary chunk. */
export const otherPng = () => png(pngChunk("gAMA", u32be(45455)));
