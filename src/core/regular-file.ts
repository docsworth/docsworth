import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

/**
 * A snapshot that couldn't be made: a git step, or a file that couldn't be read. Its message is
 * logged, never shown to a reader, since git's or the system's words may name a page they can't
 * see; history then reads the last snapshot. A `StoreError` is a store Docsworth won't use at all.
 */
export class SnapshotFailed extends Error {}

/**
 * A regular file's bytes and stat, read once through a descriptor that refuses a link (O_NOFOLLOW)
 * and doesn't wait on a FIFO (O_NONBLOCK). Null when it isn't a regular file now, or is gone.
 * - `expect`: the file the walk saw (device and inode). O_NOFOLLOW covers the name's last part only,
 *   so a directory swapped for a link since would read another file: that refuses (`SnapshotFailed`).
 * - `cap`: a file larger is stat'ed but not read (`bytes` null).
 */
export function readRegular(
  abs: string,
  opts: { expect?: { dev: number; ino: number }; cap?: number } = {},
): { bytes: Buffer | null; size: number; mtimeMs: number; ctimeMs: number; dev: number; ino: number; exec: boolean } | null {
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (["ELOOP", "ENOENT", "ENOTDIR", "EMLINK"].includes((err as NodeJS.ErrnoException).code ?? "")) return null;
    throw err;
  }
  try {
    const s = fstatSync(fd);
    if (!s.isFile()) return null;
    if (opts.expect && (s.dev !== opts.expect.dev || s.ino !== opts.expect.ino)) throw new SnapshotFailed(`a file changed while it was read (${abs})`);
    const bytes = opts.cap !== undefined && s.size > opts.cap ? null : readFileSync(fd);
    return { bytes, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, dev: s.dev, ino: s.ino, exec: (s.mode & 0o111) !== 0 };
  } finally {
    closeSync(fd);
  }
}
