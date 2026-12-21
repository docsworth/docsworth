import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmdirSync, type Stats, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeAtomically } from "./atomic-write.js";
import { ID_RE } from "./schema.js";
import { readRegular } from "./regular-file.js";
import { gitBlobSha } from "./writes.js";

// A page's verified copy (local mode). When an agent's change makes a canonical page a draft (the
// draft rule), the same write keeps the bytes it read at `.knowledge/verified/<id>.md`, and agents
// are answered from them until a person verifies the change or discards it: the verified version
// stays cited, as the default branch's does on GitHub while a PR waits, and no agent text is cited
// first. What a copy means for its page is the loader's (repo.ts); this module only finds, reads,
// writes and removes copies. Every one of those goes through here, and acts only through
// directories of the folder's own and on regular files, never through a link: the standard
// `checkWritePath` holds a page's write to.

export const COPIES_DIR = ".knowledge/verified";
/** The longest file name most file systems take, in bytes. */
const NAME_MAX = 255;

/** A copy Docsworth won't write or remove: a link or something else in the way. */
export class CopyRefusal extends Error {}

/** Where page `id`'s copy is, or null when it can't have one: an id too long for a file name. */
export function copyPath(id: string): string | null {
  if (!ID_RE.test(id) || Buffer.byteLength(`${id}.md`) > NAME_MAX) return null;
  return `${COPIES_DIR}/${id}.md`;
}

const lstatAt = (abs: string): Stats | null => {
  try {
    return lstatSync(abs);
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return null;
    throw err;
  }
};

/**
 * Whether the copies' directory is one of the folder's own: `.knowledge` and `.knowledge/verified`
 * both directories, not links. "absent" when `.knowledge` is but `verified` isn't there yet.
 * Asked at every operation, so a directory swapped for a link since the last one is never used.
 */
function copiesDir(root: string): "own" | "absent" | "not own" {
  if (!lstatAt(join(root, ".knowledge"))?.isDirectory()) return "not own";
  const v = lstatAt(join(root, COPIES_DIR));
  if (!v) return "absent";
  return v.isDirectory() ? "own" : "not own";
}

/** A copy as a listing saw it: which file, so a read can refuse another one put in its place. */
export interface CopyFile {
  id: string;
  path: string;
  dev: number;
  ino: number;
}

/** Something in the copies' directory that isn't a copy Docsworth can read, for lint. */
export interface CopyProblem {
  path: string;
  problem: string;
}

/** Every copy in the folder, and whatever there isn't one. */
export function listCopies(root: string): { files: CopyFile[]; problems: CopyProblem[] } {
  const files: CopyFile[] = [];
  const problems: CopyProblem[] = [];
  const dir = copiesDir(root);
  if (dir === "absent") return { files, problems };
  if (dir === "not own") {
    // `.knowledge` itself not a directory isn't the copies' problem: there's no folder to speak of.
    if (lstatAt(join(root, ".knowledge"))?.isDirectory()) problems.push({ path: COPIES_DIR, problem: "isn't a directory of the folder's own, so no copy in it is read" });
    return { files, problems };
  }
  let names: string[];
  try {
    names = readdirSync(join(root, COPIES_DIR)).sort();
  } catch {
    problems.push({ path: COPIES_DIR, problem: "can't be listed" });
    return { files, problems };
  }
  for (const name of names) {
    const path = `${COPIES_DIR}/${name}`;
    const id = name.endsWith(".md") ? name.slice(0, -3) : "";
    if (copyPath(id) !== path) {
      problems.push({ path, problem: "isn't named for a page id" });
      continue;
    }
    const s = lstatAt(join(root, path));
    if (!s) continue; // gone since it was listed
    if (!s.isFile()) problems.push({ path, problem: "isn't a regular file" });
    else files.push({ id, path, dev: s.dev, ino: s.ino });
  }
  return { files, problems };
}

/**
 * Each copy file by page id, as it is now: its blob, or "other" where it's there but isn't one
 * Docsworth reads (not a regular file, or unreadable). A move compares this with its load's.
 */
export function copyBlobs(root: string): Map<string, string> {
  const blobs = new Map<string, string>();
  const listing = listCopies(root);
  for (const file of listing.files) {
    const bytes = readCopy(root, file);
    blobs.set(file.id, bytes ? gitBlobSha(bytes) : "other");
  }
  for (const p of listing.problems) {
    const id = copyIdOf(p.path);
    if (id) blobs.set(id, "other");
  }
  return blobs;
}

/** The page id a path in the copies' directory is named for, or null. */
export function copyIdOf(path: string): string | null {
  const name = path.startsWith(`${COPIES_DIR}/`) ? path.slice(COPIES_DIR.length + 1) : "";
  const id = name.endsWith(".md") ? name.slice(0, -3) : "";
  return copyPath(id) === path ? id : null;
}

/** A listed copy's bytes, or null when it can't be read as the very file the listing saw. */
export function readCopy(root: string, file: CopyFile): Buffer | null {
  if (copiesDir(root) !== "own") return null;
  try {
    return readRegular(join(root, file.path), { expect: { dev: file.dev, ino: file.ino } })?.bytes ?? null;
  } catch {
    return null; // swapped since the listing, or unreadable: no copy
  }
}

/**
 * Page `id`'s copy as it is now, for a write to compare: none (`seen` null), something Docsworth
 * won't read as one ("other": a link, a directory, its directory not the folder's own), or its
 * bytes and their blob.
 */
export function copyNow(root: string, id: string): { seen: null } | { seen: "other" } | { seen: string; bytes: Buffer } {
  const path = copyPath(id);
  if (!path) return { seen: null };
  const dir = copiesDir(root);
  if (dir === "absent") return { seen: null };
  if (dir === "not own") return { seen: "other" };
  const s = lstatAt(join(root, path));
  if (!s) return { seen: null };
  if (!s.isFile()) return { seen: "other" };
  const bytes = readCopy(root, { id, path, dev: s.dev, ino: s.ino });
  return bytes ? { seen: gitBlobSha(bytes), bytes } : { seen: "other" };
}

/**
 * Write page `id`'s copy, making the copies' directory if it isn't there. Refused when the id can't
 * have one, or when the directory or the file's place isn't the folder's own. Returns whether it
 * made the directory, so an undo can take it away again.
 */
export function writeCopy(root: string, id: string, bytes: Buffer): { madeDir: boolean } {
  const path = copyPath(id);
  if (!path) throw new CopyRefusal(`\`${id}\`'s id is too long for a file name, so its verified version can't be kept`);
  let dir = copiesDir(root);
  let madeDir = false;
  if (dir === "absent") {
    mkdirSync(join(root, COPIES_DIR));
    madeDir = true;
    dir = copiesDir(root);
  }
  if (dir !== "own") throw new CopyRefusal(`\`${COPIES_DIR}\` isn't a directory of the folder's own, so Docsworth won't write a verified copy there`);
  const abs = join(root, path);
  const there = lstatAt(abs);
  if (there && !there.isFile()) throw new CopyRefusal(`\`${path}\` isn't a regular file, so Docsworth won't write a verified copy there`);
  writeAtomically(abs, bytes, there ? there.mode : null, !there);
  return { madeDir };
}

/**
 * Remove page `id`'s copy, if there's one. Only a regular file in a directory of the folder's own
 * is removed; anything else is left for lint to report. `expect`: the blob a write read, refused if
 * the file now holds another. Returns whether a copy was removed.
 */
export function removeCopy(root: string, id: string, expect?: string): boolean {
  const path = copyPath(id);
  if (!path || copiesDir(root) !== "own") return false;
  const abs = join(root, path);
  const s = lstatAt(abs);
  if (!s?.isFile()) return false;
  if (expect !== undefined) {
    const now = copyNow(root, id);
    if (now.seen !== expect) throw new CopyRefusal(`\`${path}\` changed while it was being removed`);
  }
  // The file the lstat saw, still: a link put in its place since is removed as a link, never followed.
  unlinkSync(abs);
  return true;
}

/** Remove the copies' directory if it's empty; whether it was. */
export function removeCopiesDirIfEmpty(root: string): boolean {
  if (copiesDir(root) !== "own") return false;
  try {
    rmdirSync(join(root, COPIES_DIR));
    return true;
  } catch {
    return false;
  }
}

/**
 * The copies as stat sees them: `.knowledge`, the copies' directory and each entry in it, by name,
 * kind, mode, size, inode and modification and change times. Any copy added, removed, written or
 * re-permissioned changes it. `count`: the entries, so a load with none can skip the rest.
 */
export function copiesStamp(root: string): { stamp: string; count: number } {
  const h = createHash("sha256");
  // `.knowledge` by what it is only (kind, permissions, inode): everything Docsworth keeps there (the
  // lock, the usage log, the history) changes its times, which say nothing of the copies.
  const line = (rel: string, times = true) => {
    try {
      const s = lstatSync(join(root, rel), { bigint: true });
      h.update(`${rel}\0${s.mode}\0${s.ino}\0${times ? `${s.size}\0${s.mtimeNs}\0${s.ctimeNs}` : ""}\0`);
    } catch {
      h.update(`${rel}\0gone\0`);
    }
  };
  line(".knowledge", false);
  line(COPIES_DIR);
  let count = 0;
  if (copiesDir(root) === "own") {
    let names: string[] = [];
    try {
      names = readdirSync(join(root, COPIES_DIR)).sort();
    } catch {
      h.update("unlisted\0");
    }
    for (const name of names) line(`${COPIES_DIR}/${name}`);
    count = names.length;
  }
  return { stamp: h.digest("hex"), count };
}
