import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { AuditLog, type AuditEvent, type AuditSink } from "../src/core/audit-log.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { pageLinks } from "../src/core/links.js";
import { startServer } from "../src/core/serve/server.js";
import { KnowledgeService, type ToolError } from "../src/core/service.js";
import { asPr, copyAcme, fixedIdentity, NOW, page } from "./helpers.js";
import { otherPng, png } from "./image-fixtures.js";
import { DEPLOY, writePathFixture } from "./write-path-fixture.js";

// ui_attachment (R10): an image or PDF a page links to, served only to a reader who may see the
// page and every page the file sits beside, and only what the page shows them. ui_pr_page (R14):
// a page as the caller's own open PR has it. And serve takes the requests uploads make (R8).

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const who = (teams: string[]): Identity => ({ mode: "github", login: "alice", teams: new Set(teams), repoAccess: true, canWrite: true });

/** A copy of acme with `files` (a Buffer for bytes) added, and a service for an identity. */
function repoWith(files: Record<string, string | Buffer>) {
  const acme = copyAcme();
  cleanups.push(acme.cleanup);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(acme.root, path)), { recursive: true });
    writeFileSync(join(acme.root, path), content);
  }
  return { root: acme.root, as: (id: Identity) => new KnowledgeService(acme.root, fixedIdentity(id), () => NOW) };
}
const linking = (id: string, body: string, extra: Record<string, unknown> = {}) => page({ id, title: id, owner_team: "platform", ...extra }, `# ${id}\n\n${body}\n`);
const tainted = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
const notFound = (src: string, id: string) => expect.objectContaining({ code: "not_found", message: `no attachment \`${src}\` on \`${id}\`` });

describe("ui_attachment serves what a page shows, to whom may see it (R10)", () => {
  it("serves an image a visible page links to, from its .assets, with the MIME of its bytes", async () => {
    const { as } = repoWith({
      "knowledge/runbooks/shots.md": linking("rb-shots", "![Dashboard](shots.assets/dash.png)"),
      "knowledge/runbooks/shots.assets/dash.png": png(),
    });
    const s = as(who(["platform"]));
    expect(await s.uiAttachment({ id: "rb-shots", src: "shots.assets/dash.png" })).toEqual({
      id: "rb-shots",
      path: "knowledge/runbooks/shots.assets/dash.png",
      mime: "image/png",
      size: png().length,
      data: png().toString("base64"),
    });
  });

  // The renderer records a destination as commonmark.js reads it (a space as %20, non-ASCII
  // encoded) and sends that: the same string pageLinks gives here.
  it("serves a file by its destination as CommonMark reads it, a space or a non-ASCII name included", async () => {
    const name = `${String.fromCodePoint(0x65, 0x301)}t\u00e9 shot.png`.normalize("NFC");
    const { as } = repoWith({
      "knowledge/runbooks/shots.md": linking("rb-shots", `![A](<shots.assets/my shot.png>) ![B](<shots.assets/${name}>)`),
      "knowledge/runbooks/shots.assets/my shot.png": png(),
      [`knowledge/runbooks/shots.assets/${name}`]: otherPng(),
    });
    const s = as(who(["platform"]));
    const dests = pageLinks(`![A](<shots.assets/my shot.png>) ![B](<shots.assets/${name}>)`);
    expect(dests[0]).toBe("shots.assets/my%20shot.png");
    expect(await s.uiAttachment({ id: "rb-shots", src: dests[0]! })).toMatchObject({ data: png().toString("base64") });
    expect(await s.uiAttachment({ id: "rb-shots", src: dests[1]! })).toMatchObject({ data: otherPng().toString("base64") });
  });

  it("serves a PDF a link names, and taints with the page and every page beside it", async () => {
    const { as } = repoWith({
      "knowledge/security/guide.md": linking("sec-guide", "[The form](forms/form.pdf)", { owner_team: "security", acl: "security" }),
      "knowledge/security/forms/form.pdf": "%PDF-1.4\n%%EOF\n",
    });
    const s = as(who(["security"]));
    expect(await s.uiAttachment({ id: "sec-guide", src: "forms/form.pdf" })).toMatchObject({ mime: "application/pdf" });
    expect(tainted(s)).toEqual(["security"]);
  });

  const REFUSED: [string, Record<string, string | Buffer>, string, string, string[]?][] = [
    ["a destination the page doesn't hold", { "knowledge/runbooks/a.md": linking("rb-a", "![x](a.assets/x.png)"), "knowledge/runbooks/a.assets/y.png": png() }, "rb-a", "a.assets/y.png"],
    ["a file that isn't there", { "knowledge/runbooks/a.md": linking("rb-a", "![x](a.assets/x.png)") }, "rb-a", "a.assets/x.png"],
    ["a type that isn't taken", { "knowledge/runbooks/a.md": linking("rb-a", "![x](a.assets/x.svg)"), "knowledge/runbooks/a.assets/x.svg": "<svg/>" }, "rb-a", "a.assets/x.svg"],
    ["a file outside the knowledge root", { "knowledge/runbooks/a.md": linking("rb-a", "![x](../../logo.png)"), "logo.png": png() }, "rb-a", "../../logo.png"],
    // A sibling whose name starts as the root's does: read as if under it, it would be knowledge/old/x.png.
    [
      "a file in a sibling of the knowledge root",
      { "knowledge/runbooks/a.md": linking("rb-a", "![x](../../knowledge-old/x.png)"), "knowledge-old/x.png": png(), "knowledge/old/x.png": otherPng() },
      "rb-a",
      "../../knowledge-old/x.png",
    ],
    ["a dot directory", { "knowledge/runbooks/a.md": linking("rb-a", "![x](.hidden/x.png)"), "knowledge/runbooks/.hidden/x.png": png() }, "rb-a", ".hidden/x.png"],
    [
      "a file beside a page the reader can't see",
      { "knowledge/runbooks/a.md": linking("rb-a", "![x](img.png)"), "knowledge/runbooks/img.png": png(), "knowledge/runbooks/b.md": linking("rb-b", "x", { owner_team: "security", acl: "security" }) },
      "rb-a",
      "img.png",
    ],
    [
      "a file in the .assets of a page the reader can't see",
      {
        "knowledge/runbooks/a.md": linking("rb-a", "![x](../security/vault.assets/x.png)"),
        "knowledge/security/vault.md": linking("sec-vault", "x", { owner_team: "security", acl: "security" }),
        "knowledge/security/vault.assets/x.png": png(),
      },
      "rb-a",
      "../security/vault.assets/x.png",
    ],
    ["a file beside a page that didn't load", { "knowledge/guides/a.md": linking("g-a", "![x](img.png)"), "knowledge/guides/img.png": png(), "knowledge/guides/broken.md": "---\nid: [\n---\n" }, "g-a", "img.png"],
  ];
  it.each(REFUSED)("refuses %s with the one not-found, and taints nothing", async (_, files, id, src) => {
    const { as } = repoWith(files);
    const s = as(who(["platform"]));
    await expect(s.uiAttachment({ id, src })).rejects.toThrow(notFound(src, id));
    expect(tainted(s)).toEqual([]);
  });

  // The security review's finding: macOS's file system ignores case and Unicode normalization, so a
  // path written another way reaches a hidden page's file while matching none of the page paths
  // the check compares. Only a path whose every segment is a name its directory lists is read.
  // (On a case-sensitive file system the variant is simply missing: the same not-found.)
  const composed = `caf${String.fromCodePoint(0xe9)}`; // e-acute as one code point
  const decomposed = `cafe${String.fromCodePoint(0x301)}`; // e and a combining accent
  it.each([
    [
      "a case variant of a hidden page's .assets directory",
      { "knowledge/security/vault.md": linking("sec-vault", "x", { owner_team: "security", acl: "security" }), "knowledge/security/vault.assets/x.png": png() },
      "../security/Vault.assets/x.png",
    ],
    ["a case variant of the directory a hidden page is in", { "knowledge/security/img.png": png() }, "../Security/img.png"],
    [
      "a normalization variant of a hidden page's .assets directory",
      { [`knowledge/security/${composed}.md`]: linking("sec-cafe", "x", { owner_team: "security", acl: "security" }), [`knowledge/security/${composed}.assets/x.png`]: png() },
      `../security/${encodeURI(decomposed)}.assets/x.png`,
    ],
  ])("refuses %s, as a reader can't see what it is beside", async (_, files, src) => {
    const { as } = repoWith({ ...files, "knowledge/runbooks/a.md": linking("rb-a", `![x](${src})`) });
    const s = as(who(["platform"]));
    await expect(s.uiAttachment({ id: "rb-a", src })).rejects.toThrow(notFound(src, "rb-a"));
    expect(tainted(s)).toEqual([]);
  });

  it("refuses a link to a page the reader can't see: redacted, it's no destination they're shown", async () => {
    const { as } = repoWith({
      "knowledge/runbooks/a.md": linking("rb-a", "![x](../security/rotate-db-credentials.md)"),
    });
    await expect(as(who(["platform"])).uiAttachment({ id: "rb-a", src: "../security/rotate-db-credentials.md" })).rejects.toThrow(notFound("../security/rotate-db-credentials.md", "rb-a"));
  });

  it("follows no symbolic link below the knowledge root, to a file or through a directory", async () => {
    // Both link targets in a directory of this test's own, removed whole after it: nothing shared.
    const away = mkdtempSync(join(tmpdir(), "docsworth-outside-"));
    cleanups.push(() => rmSync(away, { recursive: true, force: true }));
    const outside = join(away, "x.png");
    writeFileSync(outside, png());
    const { root, as } = repoWith({ "knowledge/runbooks/a.md": linking("rb-a", "![x](a.assets/x.png) ![y](linked/y.png)") });
    mkdirSync(join(root, "knowledge/runbooks/a.assets"), { recursive: true });
    symlinkSync(outside, join(root, "knowledge/runbooks/a.assets/x.png"));
    symlinkSync(away, join(root, "knowledge/runbooks/linked"));
    const s = as(who(["platform"]));
    await expect(s.uiAttachment({ id: "rb-a", src: "a.assets/x.png" })).rejects.toThrow(notFound("a.assets/x.png", "rb-a"));
    writeFileSync(join(away, "y.png"), png());
    await expect(s.uiAttachment({ id: "rb-a", src: "linked/y.png" })).rejects.toThrow(notFound("linked/y.png", "rb-a"));
  });

  it("says a file isn't what its name says, or is too big, only once the reader may see it", async () => {
    const { as } = repoWith({
      "knowledge/runbooks/a.md": linking("rb-a", "![x](a.assets/x.png) ![b](a.assets/big.png)"),
      "knowledge/runbooks/a.assets/x.png": Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]),
      "knowledge/runbooks/a.assets/big.png": Buffer.concat([png(), Buffer.alloc(5 * 1024 * 1024)]),
    });
    const s = as(who(["platform"]));
    await expect(s.uiAttachment({ id: "rb-a", src: "a.assets/x.png" })).rejects.toThrow(expect.objectContaining({ code: "invalid", message: "`a.assets/x.png` isn't the PNG its name says" }));
    await expect(s.uiAttachment({ id: "rb-a", src: "a.assets/big.png" })).rejects.toThrow(expect.objectContaining({ code: "invalid", message: "`a.assets/big.png` is over 5 MiB" }));
  });

  it("a hidden page and an unknown one are the same not-found", async () => {
    const { as } = repoWith({});
    const s = as(who(["platform"]));
    const errs = await Promise.all(["rb-rotate-db-creds", "no-such-page"].map((id) => s.uiAttachment({ id, src: "x.png" }).catch((e: ToolError) => [e.code, e.message.replace(id, "<id>")])));
    expect(errs[0]).toEqual(errs[1]);
    expect(errs[0]).toEqual(["not_found", "no page with id `<id>`"]);
  });
});

describe("ui_pr_page: the page as your own open PR has it (R14)", () => {
  it("shows the PR's version, redacted as ui_page is, and refuses another person's PR with the one not-found", async () => {
    const f = writePathFixture();
    cleanups.push(f.cleanup);
    const opened = asPr(await f.service("alice").proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes ([vault](../security/rotate-db-credentials.md))" }], reason: "r" }));
    const s = f.service("alice");
    const r = await s.uiPrPage({ id: "rb-deploy-prod", pr_number: opened.pr_number });
    expect(r).toMatchObject({ id: "rb-deploy-prod", path: DEPLOY, title: "Deploy to production", pr: { number: opened.pr_number, url: opened.pr_url } });
    expect(r.content).toContain("for at least 45 minutes ([restricted page])");
    expect(r.content).not.toContain("rotate-db-credentials");
    expect(r.links).toMatchObject({ "knowledge/runbooks/hotfix-branch.md": "rb-hotfix" });
    expect(tainted(s)).toEqual([]);
    await expect(f.service("bob").uiPrPage({ id: "rb-deploy-prod", pr_number: opened.pr_number })).rejects.toThrow(
      expect.objectContaining({ code: "not_found", message: `no open Docsworth PR #${opened.pr_number} of yours changes only \`rb-deploy-prod\`` }),
    );
  });

  it("refuses a head whose page another push restricted, before showing or tainting anything", async () => {
    const f = writePathFixture();
    cleanups.push(f.cleanup);
    const opened = asPr(await f.service("alice").proposeEdit({ id: "rb-deploy-prod", append: "More.", reason: "r" }));
    f.gh.push(opened.branch, DEPLOY, f.gh.file(DEPLOY, opened.branch)!.replace("owner_team: platform", "owner_team: platform\nacl: security"));
    const s = f.service("alice");
    await expect(s.uiPrPage({ id: "rb-deploy-prod", pr_number: opened.pr_number })).rejects.toThrow(expect.objectContaining({ code: "not_found" }));
    expect(tainted(s)).toEqual([]);
  });
});

// The merge gate's findings on ui_attachment: a knowledge root that is a dot-directory, and the
// files of the caller's own PR, which the editor shows as that PR has them.
describe("ui_attachment under a dot-directory knowledge root", () => {
  it("serves a page's file under `.docs`, and still no file in a dot-directory below the root", async () => {
    const { as } = repoWith({
      ".knowledge/config.yaml": "format: 1\nknowledge_root: .docs\ngithub:\n  org: acme\n",
      ".docs/runbooks/shots.md": linking("rb-shots", "![Dashboard](shots.assets/dash.png) ![x](.hidden/x.png)"),
      ".docs/runbooks/shots.assets/dash.png": png(),
      ".docs/runbooks/.hidden/x.png": png(),
    });
    const s = as(who(["platform"]));
    expect(await s.uiAttachment({ id: "rb-shots", src: "shots.assets/dash.png" })).toMatchObject({ path: ".docs/runbooks/shots.assets/dash.png", data: png().toString("base64") });
    await expect(s.uiAttachment({ id: "rb-shots", src: ".hidden/x.png" })).rejects.toThrow(notFound(".hidden/x.png", "rb-shots"));
  });
});

describe("ui_attachment on your own PR's version (pr_number)", () => {
  const FLOW = "knowledge/runbooks/deploy-production.assets/flow.png";
  const NOT_YOURS = (n: number) => expect.objectContaining({ code: "not_found", message: `no open Docsworth PR #${n} of yours changes only \`rb-deploy-prod\`` });
  async function alicesUpload() {
    const f = writePathFixture();
    cleanups.push(f.cleanup);
    const opened = asPr(await f.service("alice").proposeEdit({
      id: "rb-deploy-prod",
      append: "![Flow](deploy-production.assets/flow.png)",
      attachments: [{ name: "flow.png", data: otherPng().toString("base64") }],
      reason: "r",
    }));
    return { f, opened };
  }

  it("serves a file your PR added, from its head, where the checkout has none", async () => {
    const { f, opened } = await alicesUpload();
    const s = f.service("alice");
    expect(await s.uiAttachment({ id: "rb-deploy-prod", src: "deploy-production.assets/flow.png", pr_number: opened.pr_number })).toEqual({
      id: "rb-deploy-prod",
      path: FLOW,
      mime: "image/png",
      size: otherPng().length,
      data: otherPng().toString("base64"),
    });
    // Not in the checkout: without pr_number, the same destination is no file.
    await expect(f.service("alice").uiAttachment({ id: "rb-deploy-prod", src: "deploy-production.assets/flow.png" })).rejects.toThrow(notFound("deploy-production.assets/flow.png", "rb-deploy-prod"));
  });

  it("serves a file as the head has it, not as the checkout does", async () => {
    const { f, opened } = await alicesUpload();
    // The checkout and main have one version, the PR's head another.
    f.gh.push("main", FLOW, png());
    mkdirSync(dirname(join(f.root, FLOW)), { recursive: true });
    writeFileSync(join(f.root, FLOW), png());
    f.gh.push(opened.branch, FLOW, otherPng());
    expect((await f.service("alice").uiAttachment({ id: "rb-deploy-prod", src: "deploy-production.assets/flow.png", pr_number: opened.pr_number })).data).toBe(otherPng().toString("base64"));
  });

  it("refuses another person's PR, or none, with the one not-found, tainting nothing", async () => {
    const { f, opened } = await alicesUpload();
    const bob = f.service("bob");
    for (const n of [opened.pr_number, 99]) await expect(bob.uiAttachment({ id: "rb-deploy-prod", src: "deploy-production.assets/flow.png", pr_number: n })).rejects.toThrow(NOT_YOURS(n));
    expect(tainted(bob)).toEqual([]);
  });

  it("serves only a destination the head's page shows, and only a file (no link)", async () => {
    const { f, opened } = await alicesUpload();
    const s = f.service("alice");
    await expect(s.uiAttachment({ id: "rb-deploy-prod", src: "deploy-production.assets/other.png", pr_number: opened.pr_number })).rejects.toThrow(notFound("deploy-production.assets/other.png", "rb-deploy-prod"));
    f.gh.push(opened.branch, FLOW, "../../../.knowledge/config.yaml", "120000");
    await expect(s.uiAttachment({ id: "rb-deploy-prod", src: "deploy-production.assets/flow.png", pr_number: opened.pr_number })).rejects.toThrow(notFound("deploy-production.assets/flow.png", "rb-deploy-prod"));
    expect(tainted(s)).toEqual([]);
  });

  it("serves a file of exactly 5 MiB from the head, though GitHub's base64 of it comes wrapped (Codex's review)", async () => {
    const { f, opened } = await alicesUpload();
    const full = Buffer.concat([png(), Buffer.alloc(5 * 1024 * 1024 - png().length)]);
    f.gh.push(opened.branch, FLOW, full);
    const r = await f.service("alice").uiAttachment({ id: "rb-deploy-prod", src: "deploy-production.assets/flow.png", pr_number: opened.pr_number });
    expect(r.size).toBe(5 * 1024 * 1024);
    expect(r.data).toBe(full.toString("base64"));
  });

  it("says a file at the head is too big, or isn't what its name says", async () => {
    const { f, opened } = await alicesUpload();
    const s = f.service("alice");
    f.gh.push(opened.branch, FLOW, Buffer.concat([png(), Buffer.alloc(5 * 1024 * 1024)]));
    await expect(s.uiAttachment({ id: "rb-deploy-prod", src: "deploy-production.assets/flow.png", pr_number: opened.pr_number })).rejects.toThrow(
      expect.objectContaining({ code: "invalid", message: "`deploy-production.assets/flow.png` is over 5 MiB" }),
    );
    f.gh.push(opened.branch, FLOW, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
    await expect(s.uiAttachment({ id: "rb-deploy-prod", src: "deploy-production.assets/flow.png", pr_number: opened.pr_number })).rejects.toThrow(
      expect.objectContaining({ code: "invalid", message: "`deploy-production.assets/flow.png` isn't the PNG its name says" }),
    );
  });
});

describe("serve takes an upload's request (R8)", () => {
  class MemorySink implements AuditSink {
    readonly name = "memory";
    readonly required = true;
    readonly events: AuditEvent[] = [];
    async write(e: AuditEvent): Promise<void> {
      this.events.push(e);
    }
  }
  const TOKEN = "u".repeat(43);

  it("serves an attachment over HTTP, takes a 6 MB call, and answers 413 past 16 MiB", async () => {
    const { root } = repoWith({
      "knowledge/guides/shots.md": linking("g-shots", "![Dashboard](shots.assets/dash.png)", { owner_team: "devex" }),
      "knowledge/guides/shots.assets/dash.png": otherPng(),
    });
    const audit = new AuditLog([new MemorySink()], { session: "s", server: { version: "test", repo: null, commit: null } }, () => NOW, () => {});
    const s = await startServer({ root, audit, includeQueries: false, now: () => NOW, port: 0, token: TOKEN, extensions: new Set(), webRoot: null, log: () => {}, identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY });
    cleanups.push(() => s.close());
    const client = new Client({ name: "docsworth-web", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${s.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
    cleanups.push(() => client.close());
    const att = await client.callTool({ name: "ui_attachment", arguments: { id: "g-shots", src: "shots.assets/dash.png" } });
    expect(att.structuredContent).toMatchObject({ mime: "image/png", data: otherPng().toString("base64") });
    // The bytes once: the text content says what came.
    expect((att.content as { text: string }[])[0]!.text).not.toContain(otherPng().toString("base64"));
    // 6 MB of base64: past the SDK's 4 MiB default, under serve's cap. Local mode then refuses the write itself.
    const six = { name: "big.png", data: "A".repeat(6 * 1024 * 1024) };
    const r = await client.callTool({ name: "propose_edit", arguments: { id: "g-shots", attachments: [six], reason: "r" } });
    expect(r.structuredContent).toMatchObject({ error: { code: "invalid" } }); // too big a file, read and refused by the tool
    const seventeen = { name: "huge.png", data: "A".repeat(17 * 1024 * 1024) };
    await expect(client.callTool({ name: "propose_edit", arguments: { id: "g-shots", attachments: [seventeen], reason: "r" } })).rejects.toThrow(/413|Payload Too Large/);
  });
});
