import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadAttachment, drawAttachments, imageDataUrl } from "../src/attachments.js";
import { prepareUpload, sniffUpload, toBase64, uploadMarkdown, uploadName } from "../src/uploads.js";

// The web app's side of attachments (R11, R21): what an upload is before it's sent, and how a
// marked image or download is filled from ui_attachment's bytes. The server checks every byte
// again; these are what a person sees at once.

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 8, 0x45, 0x78, 0x69, 0x66]); // starts with EXIF
const file = (bytes: Uint8Array | string, name: string) => Object.assign(new Blob([bytes as BlobPart]), { name });

describe("an upload, before it's sent (R21)", () => {
  it.each([
    [PNG, "png"],
    [JPEG, "jpeg"],
    [new TextEncoder().encode("GIF89a..."), "gif"],
    [new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8L"), "webp"],
    [new TextEncoder().encode("%PDF-1.7"), "pdf"],
    [new TextEncoder().encode('  <svg xmlns="http://www.w3.org/2000/svg"/>'), "markup"],
    [new TextEncoder().encode("\uFEFF<?xml version='1.0'?>"), "markup"],
    [new TextEncoder().encode("PK\u0003\u0004"), null],
  ] as const)("sniffs %#", (bytes, kind) => {
    expect(sniffUpload(bytes)).toBe(kind);
  });

  it("names a file as the server takes it, and not as one already taken", () => {
    expect(uploadName("Screen Shot 2026-12-10 at 09.41.PNG", "png", new Set())).toBe("screen-shot-2026-12-10-at-09-41.png");
    expect(uploadName("Ünïcode Diagram.jpeg", "jpeg", new Set())).toBe("unicode-diagram.jpg");
    expect(uploadName("...", "pdf", new Set())).toBe("file.pdf");
    expect(uploadName("shot.png", "png", new Set(["shot.png", "shot-2.png"]))).toBe("shot-3.png");
    expect(uploadName(`${"a".repeat(80)}.png`, "png", new Set())).toMatch(/^a{48}\.png$/);
  });

  it("re-encodes a photo through the canvas, so its metadata never leaves the browser", async () => {
    const clean = new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0, 4, 0, 0]);
    const reencode = vi.fn(async () => clean);
    const r = await prepareUpload(file(JPEG, "IMG_0001.JPG"), new Set(), reencode);
    expect(reencode).toHaveBeenCalledWith(expect.any(Blob), "image/jpeg");
    expect(r).toEqual({ name: "img_0001.jpg", kind: "jpeg", bytes: clean });
  });

  it("sends a PNG, GIF or PDF as it is (the server drops a PNG's text chunks)", async () => {
    const reencode = vi.fn();
    expect(await prepareUpload(file(PNG, "a.png"), new Set(), reencode)).toEqual({ name: "a.png", kind: "png", bytes: PNG });
    expect(reencode).not.toHaveBeenCalled();
  });

  it.each([
    ["SVG", file('<svg onload="alert(1)"/>', "d.svg"), "SVG and other markup can carry script, so they can't be attached: export a PNG instead"],
    ["HTML named .png", file("<!doctype html><script>", "x.png"), "SVG and other markup can carry script, so they can't be attached: export a PNG instead"],
    ["a zip", file("PK\u0003\u0004", "a.zip"), "Only PNG, JPEG, GIF, WebP and PDF files can be attached"],
    ["a big file", file(new Uint8Array(5 * 1024 * 1024 + 1), "big.png"), "big.png is over 5 MiB"],
  ])("refuses %s, saying why", async (_, f, refused) => {
    expect(await prepareUpload(f, new Set(), async () => new Uint8Array())).toEqual({ refused });
  });

  it("refuses a photo the canvas can't read, or can't save as itself", async () => {
    expect(await prepareUpload(file(JPEG, "a.jpg"), new Set(), async () => Promise.reject(new Error("decode")))).toEqual({ refused: "a.jpg couldn't be read as an image" });
    expect(await prepareUpload(file(JPEG, "a.jpg"), new Set(), async () => PNG)).toEqual({ refused: "a.jpg couldn't be saved without its metadata" });
  });

  it("links it beside the page, its text unable to open markup", () => {
    expect(uploadMarkdown({ name: "shot.png", kind: "png" }, "knowledge/runbooks/deploy-production.md", "The dashboard")).toBe("![The dashboard](deploy-production.assets/shot.png)");
    expect(uploadMarkdown({ name: "form.pdf", kind: "pdf" }, "knowledge/services/payments/index.md", "")).toBe("[form.pdf](index.assets/form.pdf)");
    expect(uploadMarkdown({ name: "a.png", kind: "png" }, "k/p.md", "x](javascript:alert(1)) <b>\n*")).toBe("![x\\](javascript:alert(1)) \\<b\\> \\*](p.assets/a.png)");
  });

  // The self-review's finding: a page named with a space wrote a link CommonMark reads as text.
  it("writes the page's name as a destination reads it, and refuses one no link can name", () => {
    expect(uploadMarkdown({ name: "shot.png", kind: "png" }, "knowledge/runbooks/on call (old).md", "x")).toBe("![x](on%20call%20%28old%29.assets/shot.png)");
    expect(uploadMarkdown({ name: "shot.png", kind: "png" }, "knowledge/runbooks/q#h.md", "x")).toBeNull();
    expect(uploadMarkdown({ name: "shot.png", kind: "png" }, "knowledge/runbooks/q?s.md", "x")).toBeNull();
    // An entity a name spells stays its characters (round 3's nit).
    expect(uploadMarkdown({ name: "shot.png", kind: "png" }, "knowledge/runbooks/a&amp;b.md", "x")).toBe("![x](a\\&amp;b.assets/shot.png)");
    // A name that would read as a URL's scheme stays a path.
    expect(uploadMarkdown({ name: "shot.png", kind: "png" }, "knowledge/runbooks/a:b.md", "x")).toBe("![x](./a:b.assets/shot.png)");
  });

  it("base64 round-trips bytes larger than one argument list", () => {
    const big = Uint8Array.from({ length: 200_000 }, (_, i) => i % 251);
    expect(Uint8Array.from(atob(toBase64(big)), (c) => c.charCodeAt(0))).toEqual(big);
  });
});

describe("drawing and saving what ui_attachment sends (R11)", () => {
  afterEach(() => vi.restoreAllMocks());
  const page = (html: string) => {
    const root = document.createElement("div");
    root.innerHTML = html;
    return root;
  };

  it("puts only a data: URL of one of four image types, with base64, in a src", async () => {
    const root = page('<img data-dw-att="0" alt="a"><img data-dw-att="1" alt="b"><img data-dw-att="2" alt="c"><img data-dw-att="3" alt="d">');
    const answers: Record<string, { path: string; mime: string; data: string } | null> = {
      "a.png": { path: "k/a.png", mime: "image/png", data: "iVBORw0KGgo=" },
      "b.svg": { path: "k/b.svg", mime: "image/svg+xml", data: "PHN2Zy8+" },
      "c.png": { path: "k/c.png", mime: "image/png", data: '" onerror="alert(1)' },
      "d.png": null,
    };
    drawAttachments(root, ["a.png", "b.svg", "c.png", "d.png"], async (src) => answers[src]!);
    await new Promise((r) => setTimeout(r, 0));
    const imgs = [...root.querySelectorAll("img")];
    expect(imgs.map((i) => i.getAttribute("src"))).toEqual(["data:image/png;base64,iVBORw0KGgo=", null, null, null]);
    expect(imgs.map((i) => i.classList.contains("dw-attachment-missing"))).toEqual([false, true, true, true]);
    expect(imageDataUrl("text/html", "PGI+")).toBeNull();
  });

  it("saves a download as untyped bytes under the file's own name", async () => {
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => (blobs.push(b as Blob), "blob:x"));
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.download);
    });
    expect(await downloadAttachment("form.pdf", async () => ({ path: "knowledge/a/form.pdf", mime: "application/pdf", data: btoa("%PDF-1.4") }))).toBe(true);
    expect(clicked).toEqual(["form.pdf"]);
    expect(blobs[0]!.type).toBe("application/octet-stream");
    expect(await downloadAttachment("x.pdf", async () => null)).toBe(false);
  });
});
