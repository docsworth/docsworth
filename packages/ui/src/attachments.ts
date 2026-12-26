// The page's attachments in the web app: the images renderMarkdown marked (`data-dw-att`, an index
// into its list of destinations) drawn from `ui_attachment`'s bytes, and the files it marked as
// downloads saved. A `src` only ever gets a `data:` URL of one of four image types this file names,
// with base64 checked: never page text, never a type the server said.

/** What `ui_attachment` answers. */
export interface AttachmentResponse {
  id: string;
  path: string;
  mime: string;
  size: number;
  data: string;
}

/** Loads one of the page's attachments by its destination as the page writes it; null when it can't. */
export type LoadAttachment = (src: string) => Promise<Pick<AttachmentResponse, "path" | "mime" | "data"> | null>;

const IMAGE_MIME: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** A `data:` URL for an image, or null for anything but the four types and base64. */
export function imageDataUrl(mime: string, data: string): string | null {
  return IMAGE_MIME.has(mime) && data.length % 4 === 0 && BASE64.test(data) ? `data:${mime};base64,${data}` : null;
}

/**
 * Each image's latest request, a token of its own: an answer to any other (a slower, older one) is
 * dropped. Not the destination: two pages can write the same one (`logo.png`) for two files.
 */
const asked = new WeakMap<HTMLImageElement, object>();

/**
 * Draw each marked image under `root` from `load`. One that can't be drawn keeps its alt text and
 * gets `dw-attachment-missing`, so a reader sees what was meant without anything being fetched.
 */
export function drawAttachments(root: ParentNode, attachments: readonly string[], load: LoadAttachment): void {
  for (const img of root.querySelectorAll<HTMLImageElement>("img[data-dw-att]")) {
    const src = attachments[Number(img.getAttribute("data-dw-att"))];
    if (src === undefined) continue;
    // Nothing of what it showed before: an image whose destination changed shows the new file or none.
    img.removeAttribute("src");
    img.classList.remove("dw-attachment-missing");
    const request = {};
    asked.set(img, request);
    const current = () => asked.get(img) === request;
    const missing = () => current() && img.classList.add("dw-attachment-missing");
    load(src).then((r) => {
      if (!current()) return;
      const url = r && imageDataUrl(r.mime, r.data);
      if (url) img.src = url;
      else missing();
    }, missing);
  }
}

/**
 * Save a marked link's attachment: its bytes in a Blob of no type a browser shows inline, under the
 * file's own name. False when it can't be loaded.
 */
export async function downloadAttachment(src: string, load: LoadAttachment, doc: Document = document): Promise<boolean> {
  const r = await load(src).catch(() => null);
  if (!r || r.data.length % 4 !== 0 || !BASE64.test(r.data)) return false;
  const bytes = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0));
  saveBlob(new Blob([bytes], { type: "application/octet-stream" }), r.path.split("/").pop() || "attachment", doc);
  return true;
}

/** Saves `blob` as a file named `name`, through the browser's own download. */
export function saveBlob(blob: Blob, name: string, doc: Document = document): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = doc.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    doc.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
