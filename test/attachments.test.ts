import { afterEach, describe, expect, it } from "vitest";
import { assetsDir, assetsOwner, besidePages, checkAttachment, cleanMetadata, decodeBase64Strict, MAX_ATTACHMENT_BYTES, sniff, typeOfPath } from "../src/core/attachments.js";
import { makeRepo, page } from "./helpers.js";
import { IDAT, IEND, IHDR, PNG_SIG, png, pngChunk as chunk } from "./image-fixtures.js";

// Uploads are untrusted bytes: what each refusal says, what the sniffer takes, and the metadata a
// photo must not carry into git (R8, R9). Fixtures are built here from bytes, so every header and
// segment is visible in the test.

const u32be = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const u32le = (n: number) => Buffer.from([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);
const u16be = (n: number) => Buffer.from([(n >>> 8) & 255, n & 255]);

/** A JPEG segment: marker, then a length that counts itself. */
const seg = (marker: number, data: Buffer) => Buffer.concat([Buffer.from([0xff, marker]), u16be(data.length + 2), data]);
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const APP0 = seg(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"));
const SOF = seg(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0]));
const SOS = seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0]));
// Coded data with a stuffed 0xFF00 and a restart marker in it.
const SCAN = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]);
const EXIF = seg(0xe1, Buffer.from("Exif\0\0MM\0*\0\0\0\x08", "latin1"));
const XMP = seg(0xe1, Buffer.from("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>", "latin1"));
const IPTC = seg(0xed, Buffer.from("Photoshop 3.0\0", "latin1"));
const DHT = seg(0xc4, Buffer.from([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
const jpeg = (...parts: Buffer[]) => Buffer.concat([SOI, APP0, SOF, ...parts]);

/** A WebP: RIFF size, then chunks padded to even sizes. */
const riffChunk = (fourcc: string, data: Buffer) => Buffer.concat([Buffer.from(fourcc, "latin1"), u32le(data.length), data, data.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)]);
const webp = (...chunks: Buffer[]) => {
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]);
  return Buffer.concat([Buffer.from("RIFF", "latin1"), u32le(body.length), body]);
};
const VP8L = riffChunk("VP8L", Buffer.from([0x2f, 0, 0, 0, 0, 0x07]));

const GIF = Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.from([1, 0, 1, 0, 0, 0, 0, 0x3b])]);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n", "latin1");
const b64 = (b: Buffer) => b.toString("base64");
const check = (name: unknown, bytes: Buffer | string) => checkAttachment(name, typeof bytes === "string" ? bytes : b64(bytes), 1);

describe("checkAttachment: only the five types, by their bytes (R8)", () => {
  it.each([
    ["diagram.png", png(), "png"],
    ["photo.jpg", jpeg(SOS, SCAN, EOI), "jpeg"],
    ["photo.jpeg", jpeg(SOS, SCAN, EOI), "jpeg"],
    ["anim.gif", GIF, "gif"],
    ["shot.webp", webp(VP8L), "webp"],
    ["runbook.pdf", PDF, "pdf"],
  ] as const)("takes %s", (name, bytes, type) => {
    expect(check(name, bytes)).toEqual({ bytes, type, size: bytes.length });
  });

  it.each([
    ["SVG by name", "diagram.svg", png(), "attachment 1 is SVG, which can carry script: upload a PNG instead"],
    ["SVG by name, upper case", "Diagram.SVG", png(), "attachment 1 is SVG, which can carry script: upload a PNG instead"],
    ["SVG by its bytes", "diagram.png", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "attachment `diagram.png` is markup (SVG, HTML or XML), which can carry script: upload a PNG instead"],
    ["SVG after a byte order mark", "diagram.png", `${String.fromCodePoint(0xfeff)}  <?xml version="1.0"?><svg/>`, "attachment `diagram.png` is markup (SVG, HTML or XML), which can carry script: upload a PNG instead"],
    ["HTML", "page.pdf", "<!doctype html><script>alert(1)</script>", "attachment `page.pdf` is markup (SVG, HTML or XML), which can carry script: upload a PNG instead"],
    ["some other type", "data.png", Buffer.from("PK\x03\x04zip", "latin1"), "attachment `data.png` isn't a PNG, JPEG, GIF, WebP or PDF"],
    ["a lying extension", "photo.png", jpeg(SOS, SCAN, EOI), "attachment `photo.png` is a JPEG: name it .jpg"],
    ["a PNG named as a PDF", "x.pdf", png(), "attachment `x.pdf` is a PNG: name it .png"],
    ["a PNG-headed SVG polyglot", "x.png", Buffer.concat([PNG_SIG, Buffer.from("<svg onload=alert(1)>", "latin1")]), "attachment `x.png` isn't a whole PNG"],
  ])("refuses %s", (_, name, bytes, message) => {
    expect(check(name, typeof bytes === "string" ? Buffer.from(bytes) : bytes)).toEqual({ refused: message });
  });

  it.each([
    ["no name", undefined],
    ["upper case", "Diagram.png"],
    ["a path", "../x.png"],
    ["a dot first", ".x.png"],
    ["a space", "my diagram.png"],
    ["no extension", "diagram"],
    ["a page", "notes.md"],
    ["an executable", "run.exe"],
    ["too long", `${"a".repeat(65)}.png`],
  ])("refuses a name with %s", (_, name) => {
    expect(check(name, png())).toEqual({
      refused: "attachment 1's `name` must be lowercase letters, digits, `-` and `_` (at most 64), ending .png, .jpg, .jpeg, .gif, .webp or .pdf",
    });
  });

  it("refuses data that isn't strict base64, an empty file and one over the cap", () => {
    for (const data of ["iVBOR w0K", "iVBORw0K\n", "iVBORw0-", "iVBORw0", 42])
      expect(checkAttachment("x.png", data, 1)).toEqual({ refused: "attachment `x.png`: `data` isn't base64" });
    expect(check("x.png", Buffer.alloc(0))).toEqual({ refused: "attachment `x.png` is empty" });
    const big = Buffer.concat([png(), Buffer.alloc(MAX_ATTACHMENT_BYTES)]);
    expect(check("x.png", big)).toEqual({ refused: "attachment `x.png` is over 5 MiB" });
  });

  it("strict base64 is what btoa writes, and nothing else", () => {
    expect(decodeBase64Strict("aGk=")).toEqual(Buffer.from("hi"));
    expect(decodeBase64Strict("aGk")).toBeNull();
    expect(decodeBase64Strict("aGl=")).toBeNull(); // non-canonical padding bits
    expect(decodeBase64Strict("")).toEqual(Buffer.alloc(0));
  });

  it("sniffs only the first bytes, and names types by extension", () => {
    expect(sniff(Buffer.from("RIFF\0\0\0\0WAVE", "latin1"))).toBeNull();
    expect(sniff(Buffer.from("GIF88a", "latin1"))).toBeNull();
    expect(typeOfPath("a/b.JPG")).toBe("jpeg");
    expect(typeOfPath("a/b.svg")).toBeNull();
  });
});

describe("metadata never goes in (R9)", () => {
  it("drops a PNG's text and time chunks, keeps the rest, and the result walks again", () => {
    const withText = png(chunk("tEXt", Buffer.from("Author\0Someone", "latin1")), chunk("eXIf", Buffer.from("MM\0*")), chunk("iTXt", Buffer.from("x")), chunk("zTXt", Buffer.from("y")), chunk("tIME", Buffer.alloc(7)), chunk("gAMA", u32be(45455)));
    const r = check("x.png", withText);
    // `size` is the upload as sent, which the caps count; `bytes` what's committed.
    expect(r).toEqual({ bytes: png(chunk("gAMA", u32be(45455))), type: "png", size: withText.length });
    expect(cleanMetadata("png", (r as { bytes: Buffer }).bytes)).toEqual({ bytes: (r as { bytes: Buffer }).bytes });
  });

  it("drops anything after a PNG's IEND", () => {
    const sent = Buffer.concat([png(), Buffer.from("<script>alert(1)</script>")]);
    expect(check("x.png", sent)).toEqual({ bytes: png(), type: "png", size: sent.length });
  });

  it.each([
    ["no IEND", Buffer.concat([PNG_SIG, IHDR, IDAT])],
    ["a bad CRC", Buffer.concat([PNG_SIG, IHDR, IDAT.subarray(0, -1), Buffer.from([0]), IEND])],
    ["a chunk before IHDR", Buffer.concat([PNG_SIG, chunk("gAMA", u32be(1)), IHDR, IDAT, IEND])],
    ["a length past the end", Buffer.concat([PNG_SIG, IHDR, u32be(1000), Buffer.from("IDAT")])],
  ])("refuses a PNG with %s", (_, bytes) => {
    expect(check("x.png", bytes)).toEqual({ refused: "attachment `x.png` isn't a whole PNG" });
  });

  const METADATA = "attachment `x.jpg` carries metadata (EXIF, XMP or IPTC), which can say where a photo was taken: save it again without it (the web editor does this itself)";
  it.each([
    ["EXIF", jpeg(EXIF, SOS, SCAN, EOI)],
    ["XMP", jpeg(XMP, SOS, SCAN, EOI)],
    ["IPTC", jpeg(IPTC, SOS, SCAN, EOI)],
    ["EXIF after the first scan", jpeg(SOS, SCAN, EXIF, SOS, SCAN, EOI)],
  ])("refuses a JPEG carrying %s", (_, bytes) => {
    expect(check("x.jpg", bytes)).toEqual({ refused: METADATA });
  });

  it("takes a progressive JPEG of several scans, and drops what follows EOI", () => {
    const multi = jpeg(DHT, SOS, SCAN, DHT, SOS, SCAN, SOS, SCAN, EOI);
    expect(check("x.jpg", multi)).toEqual({ bytes: multi, type: "jpeg", size: multi.length });
    const sent = Buffer.concat([multi, Buffer.from("<script>alert(1)</script>")]);
    expect(check("x.jpg", sent)).toEqual({ bytes: multi, type: "jpeg", size: sent.length });
  });

  it.each([
    ["truncated inside its scan data", jpeg(SOS, SCAN)],
    ["truncated inside a segment", Buffer.concat([SOI, APP0, Buffer.from([0xff, 0xc0, 0, 20, 8])])],
    ["truncated after a marker", Buffer.concat([SOI, APP0, Buffer.from([0xff])])],
    ["a second SOI", jpeg(SOI, SOS, SCAN, EOI)],
    ["no marker where one belongs", Buffer.concat([SOI, APP0, Buffer.from([0x00, 0x11]), EOI])],
  ])("refuses a JPEG %s", (_, bytes) => {
    expect(check("x.jpg", bytes)).toEqual({ refused: "attachment `x.jpg` isn't a whole JPEG" });
  });

  it("refuses a WebP carrying EXIF or XMP, or truncated; drops what follows its RIFF", () => {
    const metadata = "attachment `x.webp` carries metadata (EXIF, XMP or IPTC), which can say where a photo was taken: save it again without it (the web editor does this itself)";
    expect(check("x.webp", webp(VP8L, riffChunk("EXIF", Buffer.from("MM\0*"))))).toEqual({ refused: metadata });
    expect(check("x.webp", webp(VP8L, riffChunk("XMP ", Buffer.from("<x/>"))))).toEqual({ refused: metadata });
    expect(check("x.webp", webp(VP8L).subarray(0, 20))).toEqual({ refused: "attachment `x.webp` isn't a whole WebP" });
    const sent = Buffer.concat([webp(VP8L), Buffer.from("tail")]);
    expect(check("x.webp", sent)).toEqual({ bytes: webp(VP8L), type: "webp", size: sent.length });
  });
});

describe("where attachments live, and the pages a file sits beside", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));

  it("a page's attachments directory, and the page that owns a path", () => {
    expect(assetsDir("knowledge/runbooks/deploy.md")).toBe("knowledge/runbooks/deploy.assets");
    expect(assetsDir("knowledge/services/payments/index.md")).toBe("knowledge/services/payments/index.assets");
    expect(assetsOwner("knowledge/runbooks/deploy.assets/a.png")).toBe("knowledge/runbooks/deploy.md");
    expect(assetsOwner("knowledge/runbooks/deploy.assets/sub/a.png")).toBe("knowledge/runbooks/deploy.md");
    expect(assetsOwner("knowledge/runbooks/img/a.png")).toBeNull();
    expect(assetsOwner("knowledge/.assets/a.png")).toBeNull();
  });

  it("the pages in its directory and each enclosing .assets directory's page; an invalid one there is unreadable", () => {
    const repo = makeRepo({
      "knowledge/runbooks/deploy.md": page({ id: "rb-deploy" }),
      "knowledge/runbooks/rotate.md": page({ id: "rb-rotate", acl: "security" }),
      "knowledge/runbooks/deploy.assets/notes.md": page({ id: "rb-nested" }),
      "knowledge/guides/g.md": page({ id: "g" }),
      "knowledge/broken/x.md": "---\nid: [\n---\n",
    });
    cleanups.push(repo.cleanup);
    const ids = (path: string) => besidePages(repo, path).pages.map((p) => p.id).sort();
    expect(ids("knowledge/runbooks/a.png")).toEqual(["rb-deploy", "rb-rotate"]);
    expect(ids("knowledge/runbooks/deploy.assets/a.png")).toEqual(["rb-deploy", "rb-nested"]);
    expect(ids("knowledge/runbooks/img/a.png")).toEqual([]);
    expect(besidePages(repo, "knowledge/broken/a.png")).toEqual({ pages: [], unreadable: true });
    expect(besidePages(repo, "knowledge/guides/a.png").unreadable).toBe(false);
  });
});
