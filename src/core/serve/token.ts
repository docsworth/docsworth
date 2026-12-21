import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, linkSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { writeAll } from "../audit-log.js";
import { join } from "node:path";
import { UserError } from "../errors.js";
import { ensurePrivateDir, type Kept, readPrivateFile } from "./private-file.js";

// The bearer token `docsworth serve` checks on every /mcp request. It persists in this
// user's state directory (outside the repo, never committable), so a paired browser
// extension keeps working across restarts; `--rotate-token` replaces it. The file is
// handled like the audit log's: a 0700 directory that isn't a symlink, a 0600 file opened
// without following links, and writes that are atomic.

export const TOKEN_FILE = "serve-token";
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

export class TokenError extends UserError {}

const KEPT: Kept = { what: "the serve token", fix: "run `docsworth serve --rotate-token` to replace it", error: TokenError };

/** The token in `file`, or null if there is none yet. */
function readToken(file: string): string | null {
  const text = readPrivateFile(file, KEPT);
  if (text === null) return null;
  const token = text.trim();
  if (!TOKEN_SHAPE.test(token)) throw new TokenError(`${file} doesn't hold a serve token; run \`docsworth serve --rotate-token\``);
  return token;
}

type Write = (fd: number, buf: Buffer, off: number, len: number) => number;

/**
 * Write a new token to `file` through a fresh 0600 file in the same directory. When the
 * token is first created, the new file is linked into place, so of two servers starting
 * at once only one token wins and both read it; a rotation renames over the old one. The
 * token is written whole before either, or the temporary file is removed and nothing moves.
 */
function writeToken(dir: string, file: string, replace: boolean, write: Write): void {
  const tmp = join(dir, `.${TOKEN_FILE}.${process.pid}.${randomBytes(4).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeAll(fd, `${randomBytes(32).toString("base64url")}\n`, write);
  } catch (err) {
    closeSync(fd);
    unlinkSync(tmp);
    throw err;
  }
  closeSync(fd);
  if (replace) return renameSync(tmp, file); // replaces a symlink itself, never its target
  try {
    linkSync(tmp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; // another start won
  } finally {
    unlinkSync(tmp);
  }
}

/**
 * The serve token kept in `dir`, created on first use, or replaced with `rotate`. `write`
 * stands in for `writeSync` in tests.
 */
export function loadToken(dir: string, opts: { rotate?: boolean; write?: Write } = {}): string {
  ensurePrivateDir(dir, KEPT);
  const file = join(dir, TOKEN_FILE);
  const write = opts.write ?? writeSync;
  if (opts.rotate) writeToken(dir, file, true, write);
  else if (readToken(file) === null) writeToken(dir, file, false, write);
  return readToken(file)!;
}

/** Constant-time comparison of a presented token with the expected one. */
export function tokenMatches(expected: string, presented: string | undefined): boolean {
  if (typeof presented !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}
