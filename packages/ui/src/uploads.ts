// Uploads in the editor: a file a person picks, pastes or drops, checked here before anything is
// sent, and shaped as `propose_edit`'s `attachments` takes them. The server checks every byte again
// (src/core/attachments.ts); this is so a person hears at once, and so a photo's metadata never
// leaves the browser: a JPEG or WebP is drawn on a canvas and saved again, which applies its
// orientation and keeps nothing else.

export type UploadKind = "png" | "jpeg" | "gif" | "webp" | "pdf";
export const UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
const SUFFIX: Readonly<Record<UploadKind, string>> = { png: ".png", jpeg: ".jpg", gif: ".gif", webp: ".webp", pdf: ".pdf" };
const MIME: Readonly<Record<UploadKind, string>> = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf" };

const starts = (b: Uint8Array, bytes: readonly number[], at = 0) => b.length >= at + bytes.length && bytes.every((x, i) => b[at + i] === x);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** What a file's first bytes say it is: one of the five, markup (SVG, HTML, XML), or neither. */
export function sniffUpload(b: Uint8Array): UploadKind | "markup" | null {
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (starts(b, [0xff, 0xd8, 0xff])) return "jpeg";
  if (starts(b, ascii("GIF87a")) || starts(b, ascii("GIF89a"))) return "gif";
  if (starts(b, ascii("RIFF")) && starts(b, ascii("WEBP"), 8)) return "webp";
  if (starts(b, ascii("%PDF-"))) return "pdf";
  const head = new TextDecoder().decode(b.subarray(0, 512));
  return /^\uFEFF?\s*</.test(head) ? "markup" : null;
}

/** A file name as the server takes it: lowercase letters, digits, `-` and `_`, the kind's suffix, and none of `taken`. */
export function uploadName(fileName: string, kind: UploadKind, taken: ReadonlySet<string>): string {
  const stem =
    fileName
      .replace(/\.[^.]*$/, "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "") // the marks NFKD takes off letters: ü is u
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[-_]+|[-_]+$/g, "")
      .slice(0, 48) || "file";
  for (let n = 1; ; n++) {
    const name = `${n === 1 ? stem : `${stem}-${n}`}${SUFFIX[kind]}`;
    if (!taken.has(name)) return name;
  }
}

/** A photo drawn on a canvas and saved again as `mime`: its orientation applied, its metadata gone. */
export type Reencode = (file: Blob, mime: string) => Promise<Uint8Array>;

export const canvasReencode: Reencode = async (file, mime) => {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Uint8Array(await (await canvas.convertToBlob({ type: mime, quality: 0.92 })).arrayBuffer());
};

export interface Upload {
  name: string;
  kind: UploadKind;
  bytes: Uint8Array;
}

/** A picked file, checked and ready to send, or why not, in words for the person. */
export async function prepareUpload(file: Blob & { name?: string }, taken: ReadonlySet<string>, reencode: Reencode = canvasReencode): Promise<Upload | { refused: string }> {
  if (file.size > UPLOAD_MAX_BYTES) return { refused: `${file.name ?? "That file"} is over 5 MiB` };
  let bytes: Uint8Array = new Uint8Array(await file.arrayBuffer());
  const kind = sniffUpload(bytes);
  if (kind === "markup") return { refused: "SVG and other markup can carry script, so they can't be attached: export a PNG instead" };
  if (!kind) return { refused: "Only PNG, JPEG, GIF, WebP and PDF files can be attached" };
  if (kind === "jpeg" || kind === "webp") {
    try {
      bytes = await reencode(file, MIME[kind]);
    } catch {
      return { refused: `${file.name ?? "That image"} couldn't be read as an image` };
    }
    if (sniffUpload(bytes) !== kind || bytes.length > UPLOAD_MAX_BYTES) return { refused: `${file.name ?? "That image"} couldn't be saved without its metadata` };
  }
  return { name: uploadName(file.name ?? "file", kind, taken), kind, bytes };
}

/**
 * The Markdown that links an upload beside the page `pagePath`: an image, or a link for a PDF. Its
 * text can't open markup; the page's name is written as a destination reads it (a space as `%20`,
 * parentheses encoded), as core's move writes a segment. Null for a page whose name holds `#` or
 * `?`, which no relative link can name.
 */
export function uploadMarkdown(upload: Pick<Upload, "name" | "kind">, pagePath: string, label: string): string | null {
  const stem = pagePath.split("/").pop()!.replace(/\.md$/, "");
  if (/[#?]/.test(stem)) return null;
  // As core's move writes a segment: `&` escaped, so `a&amp;b` isn't read as the entity it spells.
  const segment = encodeURI(`${stem}.assets`).replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/&/g, "\\&");
  const text = label.replace(/[\\`*_[\]<>!]/g, (c) => `\\${c}`).replace(/[\r\n]+/g, " ").trim() || upload.name;
  // A name like `a:b` would read as a URL's scheme: `./` keeps it a path.
  const path = /^[a-z][a-z0-9+.-]*:/i.test(segment) ? `./${segment}` : segment;
  return `${upload.kind === "pdf" ? "" : "!"}[${text}](${path}/${upload.name})`;
}

/** Bytes as base64, in pieces, so a large file doesn't overflow `String.fromCharCode`'s arguments. */
export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
