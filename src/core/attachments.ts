import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join, posix } from "node:path";
import { crc32 } from "node:zlib";
import type { Page, Repo } from "./repo.js";

// A page's attachments: images and PDFs committed beside it, in `<stem>.assets/`, and served to
// the web app only through `ui_attachment`. Uploaded bytes are untrusted: a file is what its first
// bytes say, never what its name says, and only five types are taken. SVG never: it can carry
// script, and proving one safe needs a sanitizer. A photo's metadata can hold where it was taken,
// and git keeps it forever, so it never goes in: PNG's text chunks are dropped (losslessly), and a
// JPEG or WebP carrying any is refused (dropping a JPEG's EXIF would drop its orientation too).

export type AttachmentType = "png" | "jpeg" | "gif" | "webp" | "pdf";

/** An attachment's file name, as `propose_edit` takes it: the server puts it in the page's `.assets/`. */
export const ATTACHMENT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}\.(?:png|jpe?g|gif|webp|pdf)$/;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENTS_TOTAL = 10 * 1024 * 1024;

/** The MIME type each is served as: from this table only, never from a name or a caller. */
export const MIME: Readonly<Record<AttachmentType, string>> = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf" };
const BY_EXTENSION: Readonly<Record<string, AttachmentType>> = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".gif": "gif", ".webp": "webp", ".pdf": "pdf" };
const SHOWN: Readonly<Record<AttachmentType, string>> = { png: "a PNG", jpeg: "a JPEG", gif: "a GIF", webp: "a WebP", pdf: "a PDF" };
/** The extension each is named with. */
export const SUFFIX: Readonly<Record<AttachmentType, string>> = { png: ".png", jpeg: ".jpg", gif: ".gif", webp: ".webp", pdf: ".pdf" };

/** The type a path's extension names, or null for one that isn't taken. */
export function typeOfPath(path: string): AttachmentType | null {
  return BY_EXTENSION[posix.extname(path).toLowerCase()] ?? null;
}

/** Base64 as `btoa` writes it, or null: no whitespace, no URL alphabet, padding where it belongs. */
export function decodeBase64Strict(s: string): Buffer | null {
  if (s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  const bytes = Buffer.from(s, "base64");
  return bytes.toString("base64") === s ? bytes : null;
}

const startsWith = (b: Buffer, bytes: readonly number[], at = 0) => b.length >= at + bytes.length && bytes.every((x, i) => b[at + i] === x);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** What the first bytes say a file is: one of the five, or null. */
export function sniff(b: Buffer): AttachmentType | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a"))) return "gif";
  if (startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8)) return "webp";
  if (startsWith(b, ascii("%PDF-"))) return "pdf";
  return null;
}

/** Markup (SVG, HTML, XML) after an optional byte order mark and whitespace: for the refusal's wording only. */
const looksLikeMarkup = (b: Buffer) => /^(?:\ufeff)?\s*</.test(b.subarray(0, 512).toString("utf8"));

const METADATA = "carries metadata (EXIF, XMP or IPTC), which can say where a photo was taken: save it again without it (the web editor does this itself)";

/**
 * An upload, checked: its bytes as they'll be committed (metadata stripped, anything past the
 * format's end dropped) and its type, or why not. Refusals name the file, which has passed the name
 * rule by then (`name`, else its position).
 */
export function checkAttachment(name: unknown, data: unknown, position: number): { bytes: Buffer; type: AttachmentType; size: number } | { refused: string } {
  if (typeof name === "string" && /\.svg$/i.test(name)) return { refused: `attachment ${position} is SVG, which can carry script: upload a PNG instead` };
  if (typeof name !== "string" || !ATTACHMENT_NAME.test(name))
    return { refused: `attachment ${position}'s \`name\` must be lowercase letters, digits, \`-\` and \`_\` (at most 64), ending .png, .jpg, .jpeg, .gif, .webp or .pdf` };
  const raw = typeof data === "string" ? decodeBase64Strict(data) : null;
  if (!raw) return { refused: `attachment \`${name}\`: \`data\` isn't base64` };
  const checked = checkFile(raw, name);
  return "refused" in checked ? { refused: `attachment \`${name}\` ${checked.refused}` } : checked;
}

/**
 * A file's bytes, checked as an upload's are, whoever holds them (`docsworth import` too): its type
 * by its first bytes, which a `name` given must agree with, or why not, as said after the file's name.
 */
export function checkFile(raw: Buffer, name?: string): { bytes: Buffer; type: AttachmentType; size: number } | { refused: string } {
  if (raw.length === 0) return { refused: "is empty" };
  if (raw.length > MAX_ATTACHMENT_BYTES) return { refused: `is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB` };
  const type = sniff(raw);
  if (!type) return { refused: looksLikeMarkup(raw) ? "is markup (SVG, HTML or XML), which can carry script: upload a PNG instead" : "isn't a PNG, JPEG, GIF, WebP or PDF" };
  if (name !== undefined && typeOfPath(name) !== type) return { refused: `is ${SHOWN[type]}: name it ${SUFFIX[type]}` };
  const cleaned = cleanMetadata(type, raw);
  if ("refused" in cleaned) return cleaned;
  // `size` is the upload as sent (decoded), which the caps count; `bytes` what's committed.
  return { bytes: cleaned.bytes, type, size: raw.length };
}

/**
 * A file's bytes without metadata and without anything past its format's end, after walking it to
 * that end (a file that doesn't walk is refused): PNG chunk by chunk, each CRC checked, to IEND,
 * dropping text and time chunks; JPEG segment by segment and through every scan's coded data to
 * EOI, refusing APP1 (EXIF, XMP) and APP13 (IPTC) wherever they stand; WebP by its RIFF chunks,
 * refusing EXIF and XMP. GIF and PDF are kept as given.
 */
export function cleanMetadata(type: AttachmentType, b: Buffer): { bytes: Buffer } | { refused: string } {
  if (type === "png") return cleanPng(b);
  if (type === "jpeg") return checkJpeg(b);
  if (type === "webp") return checkWebp(b);
  return { bytes: b };
}

const PNG_DROPPED = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);
const notWhole = (what: string) => ({ refused: `isn't a whole ${what}` });

function cleanPng(b: Buffer): { bytes: Buffer } | { refused: string } {
  const kept: Buffer[] = [b.subarray(0, 8)];
  for (let i = 8, first = true; ; first = false) {
    if (i + 12 > b.length) return notWhole("PNG");
    const length = b.readUInt32BE(i);
    const type = b.subarray(i + 4, i + 8).toString("latin1");
    const end = i + 12 + length;
    if (length > 0x7fffffff || end > b.length || !/^[A-Za-z]{4}$/.test(type) || (first && type !== "IHDR")) return notWhole("PNG");
    if (crc32(b.subarray(i + 4, i + 8 + length)) !== b.readUInt32BE(i + 8 + length)) return notWhole("PNG");
    if (!PNG_DROPPED.has(type)) kept.push(b.subarray(i, end));
    if (type === "IEND") return { bytes: Buffer.concat(kept) };
    i = end;
  }
}

function checkJpeg(b: Buffer): { bytes: Buffer } | { refused: string } {
  let i = 2; // after SOI
  for (;;) {
    if (i >= b.length || b[i] !== 0xff) return notWhole("JPEG");
    while (b[i] === 0xff) i++; // fill bytes
    if (i >= b.length) return notWhole("JPEG");
    const marker = b[i]!;
    i++;
    if (marker === 0xd9) return { bytes: b.subarray(0, i) }; // EOI: anything after it goes
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue; // RSTn, TEM: no length
    if (marker === 0xd8 || marker === 0x00) return notWhole("JPEG");
    if (i + 2 > b.length) return notWhole("JPEG");
    const length = b.readUInt16BE(i);
    if (length < 2 || i + length > b.length) return notWhole("JPEG");
    if (marker === 0xe1 || marker === 0xed) return { refused: METADATA };
    i += length;
    if (marker !== 0xda) continue;
    // A scan's entropy-coded data: to the next marker that isn't a stuffed 0xFF00 or a restart.
    for (;;) {
      if (i + 1 >= b.length) return notWhole("JPEG");
      if (b[i] !== 0xff) i++;
      else if (b[i + 1] === 0x00 || (b[i + 1]! >= 0xd0 && b[i + 1]! <= 0xd7)) i += 2;
      else if (b[i + 1] === 0xff) i++;
      else break;
    }
  }
}

/**
 * A JPEG without its metadata, for one stored the way up it's shown; null for one whose EXIF says to
 * turn it, or says nothing this can read, since taking that off would show it wrong. For files nobody
 * is there to save again (`docsworth import`): an upload is refused instead. What's left is `checkFile`'s to check.
 */
export function uprightJpeg(b: Buffer): Buffer | null {
  if (sniff(b) !== "jpeg") return null;
  const kept: Buffer[] = [b.subarray(0, 2)];
  for (let i = 2; ; ) {
    if (i + 4 > b.length || b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    const end = i + 2 + b.readUInt16BE(i + 2);
    if (marker === 0xda) return Buffer.concat([...kept, b.subarray(i)]);
    if (end > b.length) return null;
    if (marker !== 0xe1 && marker !== 0xed) kept.push(b.subarray(i, end));
    else if (marker === 0xe1 && !uprightExif(b.subarray(i + 4, end))) return null;
    i = end;
  }
}

/** Whether an APP1 segment's EXIF leaves the picture as stored: orientation 1, or none. One that isn't EXIF says nothing of it. */
function uprightExif(s: Buffer): boolean {
  if (s.subarray(0, 6).toString("latin1") !== "Exif\0\0") return true;
  const t = s.subarray(6);
  const le = t.subarray(0, 2).toString("latin1") === "II";
  const u16 = (at: number) => (le ? t.readUInt16LE(at) : t.readUInt16BE(at));
  try {
    const at = le ? t.readUInt32LE(4) : t.readUInt32BE(4);
    for (let n = 0; n < u16(at); n++) if (u16(at + 2 + n * 12) === 0x112) return u16(at + 10 + n * 12) === 1;
    return true;
  } catch {
    return false; // cut short: a read past its end
  }
}

function checkWebp(b: Buffer): { bytes: Buffer } | { refused: string } {
  if (b.length < 12) return notWhole("WebP");
  const end = 8 + b.readUInt32LE(4);
  if (end > b.length || end < 12) return notWhole("WebP");
  for (let i = 12; i < end; ) {
    if (i + 8 > end) return notWhole("WebP");
    const fourcc = b.subarray(i, i + 4).toString("latin1");
    const size = b.readUInt32LE(i + 4);
    const next = i + 8 + size + (size % 2);
    if (next > end) return notWhole("WebP");
    if (fourcc === "EXIF" || fourcc === "XMP ") return { refused: METADATA };
    i = next;
  }
  return { bytes: b.subarray(0, end) };
}

/** Where a page's attachments live: `<dir>/<stem>.assets`, beside `<dir>/<stem>.md`. */
export function assetsDir(pagePath: string): string {
  return posix.join(posix.dirname(pagePath), `${posix.basename(pagePath, ".md")}.assets`);
}

/** The page path whose `.assets/` directory holds `path` (the nearest enclosing one), or null. */
export function assetsOwner(path: string): string | null {
  for (let d = posix.dirname(path); d !== "." && d !== "/" && d !== ""; d = posix.dirname(d)) {
    const base = posix.basename(d);
    if (base.endsWith(".assets") && base.length > ".assets".length) return posix.join(posix.dirname(d), `${base.slice(0, -".assets".length)}.md`);
  }
  return null;
}

/**
 * The page an attachment belongs to: the one whose `.assets/` is the nearest around it (as
 * `assetsOwner` finds it), or null for a Markdown file (a page, wherever it stands, as the loader
 * reads it) or a file in no `.assets/`. The one rule a move, an upload, adding to your own PR,
 * `ui_page_prs` and `check_pr` all go by, so none can carry or take what another gives no page.
 */
export function attachmentOwner(path: string): string | null {
  return path.endsWith(".md") ? null : assetsOwner(path);
}

/** Whether `path` is one of the page at `pagePath`'s own attachments, by `attachmentOwner`'s rule. */
export function ownsAttachment(pagePath: string, path: string): boolean {
  return attachmentOwner(path) === pagePath;
}

/**
 * The pages a file sits beside, for `ui_attachment`: the pages in its own directory, and, for each
 * enclosing `<stem>.assets` directory, `<stem>.md` beside it. `unreadable` when one of those paths
 * is a page that didn't load: it has no ACL to trust, so it counts as hidden.
 */
export function besidePages(repo: Repo, path: string): { pages: Page[]; unreadable: boolean } {
  const dir = posix.dirname(path);
  const owners = new Set<string>();
  for (let d = dir; d !== "." && d !== "/" && d !== ""; d = posix.dirname(d)) {
    const base = posix.basename(d);
    if (base.endsWith(".assets") && base.length > ".assets".length) owners.add(posix.join(posix.dirname(d), `${base.slice(0, -".assets".length)}.md`));
  }
  const pages = repo.pages.filter((p) => posix.dirname(p.path) === dir || owners.has(p.path));
  const unreadable = repo.invalid.some((p) => posix.dirname(p.path) === dir || owners.has(p.path));
  return { pages, unreadable };
}

/**
 * Where the attachment at `path` (repo-relative, under `knowledgeRoot`) is in the checkout, with no
 * symbolic link followed anywhere below the knowledge root, as the loader reads no page through
 * one: each directory below the root and the file itself are checked with lstat. Null for anything
 * else (missing, a link, not a regular file).
 *
 * And each segment must be a name its directory lists, byte for byte, as the loader names pages
 * (readdir): macOS's file system ignores case and Unicode normalization, so `Vault.assets` or a
 * `cafe` with a combining accent would otherwise open a hidden page's file while matching none of the page
 * paths `besidePages` compared (the security review, 2026-12-10).
 */
export function attachmentFile(repoRoot: string, knowledgeRoot: string, path: string): string | null {
  const root = knowledgeRoot.replace(/\/+$/, "");
  if (!path.startsWith(`${root}/`)) return null;
  const below = path.slice(root.length + 1).split("/");
  let abs = join(repoRoot, root);
  for (let i = 0; i < below.length; i++) {
    let listed: string[];
    try {
      listed = readdirSync(abs);
    } catch {
      return null;
    }
    if (!listed.includes(below[i]!)) return null;
    abs = join(abs, below[i]!);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      return null;
    }
    // lstat reads a link as itself: neither a directory nor a file, so it ends here.
    if (i < below.length - 1 ? !st.isDirectory() : !st.isFile()) return null;
  }
  return abs;
}

/** `use` on the attachment at `path`, opened by `attachmentFile`'s rule and with O_NOFOLLOW; null where there's none. */
function withAttachment<T>(repoRoot: string, knowledgeRoot: string, path: string, use: (fd: number, size: number) => T): T | null {
  const abs = attachmentFile(repoRoot, knowledgeRoot, path);
  if (!abs) return null;
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    return st.isFile() ? use(fd, st.size) : null;
  } finally {
    closeSync(fd);
  }
}

/** The first `size` bytes of `fd`, or what there is of them. */
function readUpTo(fd: number, size: number): Buffer {
  const buf = Buffer.alloc(size);
  let got = 0;
  while (got < size) {
    const n = readSync(fd, buf, got, size - got, got);
    if (n === 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}

/** The bytes `sniff` needs to tell a type. */
const SNIFFED = 16;

/** The size of the attachment at `path` where `ui_attachment` would serve it: within the cap, and what its name says. Else null. */
export function servableSize(repoRoot: string, knowledgeRoot: string, path: string): number | null {
  return withAttachment(repoRoot, knowledgeRoot, path, (fd, size) => (size <= MAX_ATTACHMENT_BYTES && sniff(readUpTo(fd, Math.min(size, SNIFFED))) === typeOfPath(path) ? size : null));
}

/** An attachment's bytes from the checkout, for `ui_attachment`: null where there's none, "too big" past the cap, unread. */
export function readAttachment(repoRoot: string, knowledgeRoot: string, path: string): Buffer | "too big" | null {
  return withAttachment(repoRoot, knowledgeRoot, path, (fd, size) => (size > MAX_ATTACHMENT_BYTES ? ("too big" as const) : readUpTo(fd, size)));
}
