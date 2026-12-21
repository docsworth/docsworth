import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { UserError } from "../errors.js";

// A secret kept in this user's state directory, handled as the audit log's files are: a 0700
// directory that isn't a symlink, and a file opened without following links, refused if it
// isn't a regular file or others can read or write it. The serve token and the team's people
// file both live this way; what each is, and how to fix it, goes into the refusals.

export class PrivateFileError extends UserError {}

/** What a file is, for its refusals: "the serve token", say, and how to fix one others can read. */
export interface Kept {
  what: string;
  fix: string;
  /** The error to throw: the caller's own class, so it can tell these refusals apart. */
  error?: new (message: string) => Error;
}

const refuse = (kept: Kept, message: string): Error => new (kept.error ?? PrivateFileError)(message);

/** Makes `dir` (0700) if it's missing, tightens one others can read, and refuses a symlink. */
export function ensurePrivateDir(dir: string, kept: Kept): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw refuse(kept, `${dir} is a symlink or not a directory; refusing to keep ${kept.what} there`);
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/** The text of `file`, or null if there's none yet. Never read through a link. */
export function readPrivateFile(file: string, kept: Kept): string | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw refuse(kept, `${file} is a symlink; refusing to read ${kept.what} through it`);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw refuse(kept, `${file} is not a regular file; refusing to use it as ${kept.what}`);
    // A secret others could read is a secret others have: refuse it rather than quietly fix it.
    if ((st.mode & 0o077) !== 0) throw refuse(kept, `${file} can be read by other users; ${kept.fix}`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
