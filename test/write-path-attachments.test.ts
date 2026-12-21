import { afterEach, describe, expect, it } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "../src/core/attachments.js";
import type { FakeGitHub } from "./fake-github.js";
import { otherPng, png, pngChunk } from "./image-fixtures.js";
import { DEPLOY, writePathFixture } from "./write-path-fixture.js";
import { asPr } from "./helpers.js";

// Uploads through propose_edit's `attachments` (R7, R8, R9): committed in the page's `.assets/`
// in the same commit as the text that links them, each checked before GitHub is asked anything.

let gh: FakeGitHub;
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  expect(gh.violations).toEqual([]);
});
function setup(extra: Record<string, string> = {}) {
  const f = writePathFixture(extra);
  gh = f.gh;
  cleanups.push(f.cleanup);
  return f;
}
const refusal = (message: string, code = "invalid") => expect.objectContaining({ message, code });
const b64 = (b: Buffer) => b.toString("base64");
const ASSETS = "knowledge/runbooks/deploy-production.assets";
const addImage = (name: string) => [{ old: "Never `kubectl apply` by hand.", new: `Never \`kubectl apply\` by hand.\n\n![A screenshot](deploy-production.assets/${name})` }];

describe("an upload goes in with the text that links it (R7)", () => {
  it("commits the file beside the page, in the same commit as the edit", async () => {
    const { service } = setup();
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", edits: addImage("shot.png"), attachments: [{ name: "shot.png", data: b64(png()) }], reason: "Add the dashboard." }));
    expect(r).toMatchObject({ attached: ["shot.png"] });
    expect(gh.fileBytes(`${ASSETS}/shot.png`, r.branch)).toEqual(png());
    expect(gh.file(DEPLOY, r.branch)).toContain("![A screenshot](deploy-production.assets/shot.png)");
    expect(gh.commits.get(gh.heads.get(r.branch)!)!.parent).toBe(gh.heads.get("main"));
    expect(gh.pulls[0]).toMatchObject({ title: "Proposed edit: Deploy to production" });
    expect(gh.pulls[0]!.body).toContain("**Attached:** `shot.png`");
  });

  it("takes an upload alone when the page already links it", async () => {
    const { service, both } = setup();
    both(DEPLOY, `${gh.file(DEPLOY)!}\n![Missing](deploy-production.assets/missing.png)\n`);
    const before = gh.file(DEPLOY);
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", attachments: [{ name: "missing.png", data: b64(png()) }], reason: "r" }));
    expect(gh.file(DEPLOY, r.branch)).toBe(before);
    expect(gh.fileBytes(`${ASSETS}/missing.png`, r.branch)).toEqual(png());
    expect(gh.pulls[0]!.title).toBe("Attach files: Deploy to production");
  });

  it("strips a PNG's text chunks before committing it (R9)", async () => {
    const { service } = setup();
    const tagged = png(pngChunk("tEXt", Buffer.from("GPS\0somewhere", "latin1")));
    const r = asPr(await service("alice").proposeEdit({ id: "rb-deploy-prod", edits: addImage("shot.png"), attachments: [{ name: "shot.png", data: b64(tagged) }], reason: "r" }));
    expect(gh.fileBytes(`${ASSETS}/shot.png`, r.branch)).toEqual(png());
  });

  it("leaves a file that's already there byte for byte, and refuses a different one", async () => {
    const { service, both } = setup();
    both(DEPLOY, `${gh.file(DEPLOY)!}\n![x](deploy-production.assets/x.png)\n`);
    gh.push("main", `${ASSETS}/x.png`, png());
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", attachments: [{ name: "x.png", data: b64(png()) }], reason: "r" })).rejects.toThrow(refusal("the change is empty"));
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", attachments: [{ name: "x.png", data: b64(otherPng()) }], reason: "r" })).rejects.toThrow(
      refusal("`deploy-production.assets/x.png` already exists; give the file another name"),
    );
    expect(gh.createdBranches.size).toBe(0);
    // Told apart by the tree's blob ids: no file of the directory is read (the contents API reads none past 1 MB).
    expect(gh.requests.some((q) => q.path.includes("/contents/knowledge/runbooks/deploy-production.assets/"))).toBe(false);
  });
});

describe("a directory GitHub lists only in part (the merge gate's finding)", () => {
  it("refuses an upload rather than take a file it left out as absent", async () => {
    const { service, both } = setup();
    both(DEPLOY, `${gh.file(DEPLOY)!}\n![x](deploy-production.assets/x.png)\n`);
    gh.push("main", `${ASSETS}/x.png`, png());
    gh.hideFromTrees = "x.png";
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", attachments: [{ name: "x.png", data: b64(otherPng()) }], reason: "r" })).rejects.toThrow(
      refusal("GitHub listed `knowledge/runbooks/deploy-production.assets` only in part, so whether `x.png` is free there can't be told: try again, or attach it by hand", "unavailable"),
    );
    expect(gh.createdBranches.size).toBe(0);
  });
});

describe("a page whose name needs encoding", () => {
  const ON_CALL = "knowledge/runbooks/on call.md";
  it("takes the upload linked as a destination reads it, and its hint says so", async () => {
    const { service } = setup({ [ON_CALL]: `---\ntitle: On call\nid: rb-on-call\ntype: runbook\nstatus: canonical\nowner_team: platform\nlast_verified: 2026-10-20\nreview_every: 90d\n---\n# On call\n` });
    await expect(service("alice").proposeEdit({ id: "rb-on-call", append: "No image yet.", attachments: [{ name: "a.png", data: b64(png()) }], reason: "r" })).rejects.toThrow(
      refusal("attachment `a.png` isn't linked from the page: add `![…](on%20call.assets/a.png)`"),
    );
    const r = asPr(await service("alice").proposeEdit({ id: "rb-on-call", append: "![A](on%20call.assets/a.png)", attachments: [{ name: "a.png", data: b64(png()) }], reason: "r" }));
    expect(gh.fileBytes("knowledge/runbooks/on call.assets/a.png", r.branch)).toEqual(png());
  });
});

describe("each refusal, before GitHub is asked anything (R8)", () => {
  it.each([
    ["one not linked from the page", { attachments: [{ name: "shot.png", data: b64(png()) }], edits: addImage("other.png") }, "attachment `shot.png` isn't linked from the page: add `![…](deploy-production.assets/shot.png)`", "late"],
    ["SVG", { attachments: [{ name: "d.svg", data: b64(Buffer.from("<svg/>")) }] }, "attachment 1 is SVG, which can carry script: upload a PNG instead", "early"],
    ["markup named .png", { attachments: [{ name: "d.png", data: b64(Buffer.from("<svg onload=alert(1)>")) }] }, "attachment `d.png` is markup (SVG, HTML or XML), which can carry script: upload a PNG instead", "early"],
    ["a name given twice", { attachments: [{ name: "a.png", data: b64(png()) }, { name: "a.png", data: b64(png()) }] }, "attachment `a.png` is given twice", "early"],
    ["eleven", { attachments: Array.from({ length: 11 }, (_, i) => ({ name: `a${i}.png`, data: b64(png()) })) }, "at most 10 attachments in one change", "early"],
    ["none", { attachments: [] }, "`attachments` is empty", "early"],
    ["a polish", { attachments: [{ name: "a.png", data: b64(png()) }], polish: true, edits: [{ old: "a", new: "a" }] }, "a polish adds no files, so it can't go with `attachments`", "early"],
  ])("refuses %s", async (_, extra, message, when) => {
    const { service } = setup();
    const n = gh.requests.length;
    await expect(service("alice").proposeEdit({ id: "rb-deploy-prod", reason: "r", ...extra })).rejects.toThrow(refusal(message));
    expect(gh.createdBranches.size).toBe(0);
    // A file's own checks come before any request at all.
    if (when === "early") expect(gh.requests.length).toBe(n);
  });

  it("counts the cap of all as sent, before a PNG's text chunks are stripped (round 3's nit)", async () => {
    const { service } = setup();
    // Each 3.4 MiB of pixels-to-be plus 0.4 MiB of text: 11.4 MiB as sent, 10.2 MiB once cleaned.
    const tagged = png(pngChunk("zzZz", Buffer.alloc(3.4 * 1024 * 1024)), pngChunk("tEXt", Buffer.alloc(0.4 * 1024 * 1024, 65)));
    await expect(
      service("alice").proposeEdit({ id: "rb-deploy-prod", reason: "r", attachments: ["a", "b", "c"].map((n) => ({ name: `${n}.png`, data: b64(tagged) })) }),
    ).rejects.toThrow(refusal("attachments over 10 MiB in all"));
  });

  it("refuses more than 10 MiB in all", async () => {
    const { service } = setup();
    // Each under the cap of one (bytes after IEND are dropped, so the padding is a chunk), three over the cap of all.
    const padded = png(pngChunk("zzZz", Buffer.alloc(4 * 1024 * 1024)));
    expect(padded.length).toBeLessThan(MAX_ATTACHMENT_BYTES);
    await expect(
      service("alice").proposeEdit({ id: "rb-deploy-prod", reason: "r", attachments: ["a", "b", "c"].map((n) => ({ name: `${n}.png`, data: b64(padded) })) }),
    ).rejects.toThrow(refusal("attachments over 10 MiB in all"));
    expect(gh.createdBranches.size).toBe(0);
  });
});
