import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { createDocument } from "@mixmark-io/domino";
import { HtmlRenderer, Parser } from "commonmark";
import { decodeHTMLStrict } from "entities";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canSee, type Identity, RESTRICTED, redactLinks } from "../src/core/acl.js";
import { GitHubClient } from "../src/core/github.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { MIRRORED_NOTE } from "../src/core/mcp/text.js";
import { ADDRESS_HOST, BARE_HOST, hostTests, type MirrorPage, redactHiddenLinks, redactMirror, tinyId } from "../src/core/mirror-view.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService, MIRROR_LIMIT } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, asPr, bestInTurns, NOW, numbered } from "./helpers.js";
import { ALL_SPACES, ENG_OTHER, ENG_PAGE, mirrorPage, PAY_PAGE, SEC_PAGE, serveMirror, writeMirror } from "./mirror-helpers.js";

// v0.2 L2: mirrored pages served to agents as non-citable context, behind mirror.serve,
// to exactly the audience their space's acl allows.

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(async () => {
  acme = acmeOnGitHub();
  await writeMirror(acme.root, ALL_SPACES);
  gh = new FakeGitHub("acme/knowledge", "acme", { tok: { login: "u", teams: [], push: true } }, acme.root);
});
afterEach(() => {
  acme.cleanup();
  expect(gh.violations).toEqual([]);
});

const user = (login: string, teams: string[]): Identity => ({ mode: "github", login, teams: new Set(teams), repoAccess: true, canWrite: true });
const service = (who: Identity) => new KnowledgeService(acme.root, { get: async () => who, fresh: async () => who, github: new GitHubClient("tok", { fetch: gh.fetch }) }, () => NOW);
// A URL only the sweep reads: an id it reads past its digits (`/pages/900x`), which the pass
// in place doesn't. A tiny link was one until the pass in place read it (2026-11-30).
const SWEEP_ONLY = `${SEC_PAGE.url.slice(0, SEC_PAGE.url.indexOf("/pages/900"))}/pages/900x`;
const settle = (p: Promise<unknown>) => p.catch((e: { code?: string; message: string }) => ({ error: `${e.code}: ${e.message}` }));

describe("mirror.serve off (the default)", () => {
  it("serves no mirrored page: none in search, and a mirror id reads like an unknown one", async () => {
    const s = service(user("pat", ["platform"]));
    const r = await s.search({ query: "deploy checklist canary jenkins" });
    expect(r).not.toHaveProperty("mirrored");
    expect(JSON.stringify(r)).not.toContain("mirror:");
    const a = (await settle(s.read({ id: ENG_PAGE.id }))) as { error: string };
    const b = (await settle(s.read({ id: "mirror:confluence:ENG:999" }))) as { error: string };
    expect(a.error.replace(ENG_PAGE.id, "X")).toBe(b.error.replace("mirror:confluence:ENG:999", "X"));
    expect(a.error).toMatch(/^not_found: /);
  });
});

describe("mirror.serve on", () => {
  beforeEach(() => serveMirror(acme.root));

  it("lists matching mirrored pages apart from results, never citable, with a note", async () => {
    const r = await service(user("pat", ["platform"])).search({ query: "deploy checklist canary jenkins" });
    expect(r.mirrored?.map((m) => m.id)).toEqual([ENG_PAGE.id, ENG_OTHER.id]);
    expect(r.mirrored?.every((m) => m.citable === false)).toBe(true);
    expect(r.mirrored?.[0]).toMatchObject({ title: ENG_PAGE.title, source: "confluence", source_url: ENG_PAGE.url, owner_team: "platform", last_edited: ENG_PAGE.last_edited });
    expect(r.results.some((p) => p.id.startsWith("mirror:"))).toBe(false);
    expect(r.note).toContain(MIRRORED_NOTE);
  });

  it("caps the list, and leaves it out when the filters are page-only", async () => {
    const many = Array.from({ length: 6 }, (_, i) => mirrorPage("ENG", String(200 + i), `Canary note ${i}`, "canary canary rollout"));
    await writeMirror(acme.root, { ENG: [...ALL_SPACES.ENG, ...many] });
    const s = service(user("pat", ["platform"]));
    expect((await s.search({ query: "canary rollout" })).mirrored).toHaveLength(MIRROR_LIMIT);
    expect(await s.search({ query: "canary rollout", type: "runbook" })).not.toHaveProperty("mirrored");
    expect((await s.search({ query: "canary rollout", owner_team: "platform" })).mirrored?.map((m) => m.id)).toEqual([ENG_PAGE.id]);
  });

  it("reads a mirrored page as context: citable false, flagged, with its source", async () => {
    const r = await service(user("pat", ["platform"])).read({ id: ENG_OTHER.id });
    expect(r).toMatchObject({ id: ENG_OTHER.id, citable: false, flags: ["mirrored"], source_url: ENG_OTHER.url, content: ENG_OTHER.markdown });
    expect((r as { gate_reason: string }).gate_reason).toMatch(/^mirrored from Confluence/);
  });

  it("serves a team space only to that team, and redacts links to it from pages others can see", async () => {
    const pat = service(user("pat", ["platform"]));
    const seen = (await pat.search({ query: "payroll key rotation vault" })).mirrored ?? [];
    expect(seen.map((m) => m.id)).not.toContain(SEC_PAGE.id);
    expect(JSON.stringify(seen)).not.toContain("Payroll key rotation");
    const eng = (await pat.read({ id: ENG_PAGE.id })) as { content: string };
    expect(eng.content).toBe(`Before a deploy, check the canary dashboard and the Jenkins job. For keys see ${RESTRICTED}, ${RESTRICTED} or ${RESTRICTED} directly.`);
    const sam = service(user("sam", ["security"]));
    expect((await sam.search({ query: "payroll key rotation vault" })).mirrored?.map((m) => m.id)[0]).toBe(SEC_PAGE.id);
    expect(((await sam.read({ id: ENG_PAGE.id })) as { content: string }).content).toBe(ENG_PAGE.markdown);
  });

  it("redacts every form of link to a hidden mirrored page (review round 1)", async () => {
    const forms = mirrorPage(
      "ENG",
      "150",
      "Link forms",
      [
        `[Payroll key rotation](${SEC_PAGE.url} 'legacy')`,
        `[Payroll key rotation](${SEC_PAGE.url} (legacy))`,
        `See ${SEC_PAGE.url.replace("https://acme.atlassian.net", "HTTPS://ACME.ATLASSIAN.NET")}, then continue.`,
        "And _Payroll key rotation_ by native id.",
        `[Payroll \\] key](${SEC_PAGE.url}) and [nested [Payroll] key](${SEC_PAGE.url} "Payroll key rotation") then [visible](https://example.com/ok).`,
        "[rel](/wiki/spaces/SEC/pages/900/Payroll+key+rotation) [noslug](https://acme.atlassian.net/wiki/spaces/SEC/pages/900) [old](https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=900)",
        "Bare: /wiki/spaces/SEC/pages/900/Payroll+key+rotation and https://acme.atlassian.net/wiki/spaces/SEC/pages/900 and /wiki/pages/viewpage.action?pageId=900.",
        `Ref: [Payroll key rotation][sec], [sec][] and [sec].\n\n[sec]: ${SEC_PAGE.url} "Payroll key rotation"`,
      ].join("\n\n"),
      { links_to: [SEC_PAGE.native_id] },
    );
    await writeMirror(acme.root, { ...ALL_SPACES, ENG: [...ALL_SPACES.ENG, forms] });
    const { content } = (await service(user("pat", ["platform"])).read({ id: forms.id })) as { content: string };
    expect(content).toBe(
      `${RESTRICTED}\n\n${RESTRICTED}\n\nSee ${RESTRICTED}, then continue.\n\nAnd ${RESTRICTED} by native id.\n\n${RESTRICTED} and ${RESTRICTED} then [visible](https://example.com/ok).\n\n${RESTRICTED} ${RESTRICTED} ${RESTRICTED}\n\nBare: ${RESTRICTED} and ${RESTRICTED} and ${RESTRICTED}.\n\nRef: ${RESTRICTED}, ${RESTRICTED} and ${RESTRICTED}.\n\n`,
    );
  });

  it("redacts a repo page's links to mirrored pages the reader can't see (merge gate, PR 5, round 4)", async () => {
    const path = join(acme.root, "knowledge/runbooks/deploy-production.md");
    writeFileSync(path, readFileSync(path, "utf8").replace("## Checks", `Keys: [Payroll key rotation](${SEC_PAGE.url}), or ${SEC_PAGE.url}.\n\n## Checks`));
    const pat = service(user("pat", ["platform"]));
    const seen = (await pat.read({ id: "rb-deploy-prod" })) as { content: string };
    expect(seen.content).toContain(`Keys: ${RESTRICTED}, or ${RESTRICTED}.`);
    expect(seen.content).not.toContain("Payroll");
    const hits = await pat.search({ query: "keys payroll rotation deploy production", include_stale: true });
    expect(JSON.stringify(hits)).not.toContain("SEC/pages/900");
    expect(JSON.stringify(hits)).not.toContain("Payroll key rotation");
    // Nor does the hidden link's text rank the page: "payroll" appears nowhere else in it.
    const ranked = await pat.search({ query: "payroll", include_stale: true });
    expect([...ranked.results, ...ranked.excluded].map((p) => p.id)).not.toContain("rb-deploy-prod");
    const sam = service(user("sam", ["security"]));
    expect(((await sam.read({ id: "rb-deploy-prod" })) as { content: string }).content).toContain(SEC_PAGE.url);
  });

  it("taints a ui_page session with a team space's page its body links to (the frontmatter form's reviews)", async () => {
    const path = join(acme.root, "knowledge/runbooks/deploy-production.md");
    writeFileSync(path, readFileSync(path, "utf8").replace("## Checks", `Keys: ${SEC_PAGE.url}.\n\n## Checks`));
    const sam = service(user("sam", ["security"]));
    expect((await sam.uiPage({ id: "rb-deploy-prod" })).content).toContain(SEC_PAGE.url);
    await expect(sam.proposeEdit({ id: "rb-rollback-deploy", append: "More.", reason: "r" })).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringMatching(/^this session read pages restricted to @acme\/security;/),
    });
  });

  it("lets that page itself be edited, but not to say what its link does where others would read it", async () => {
    const path = join(acme.root, "knowledge/runbooks/deploy-production.md");
    writeFileSync(path, readFileSync(path, "utf8").replace("## Checks", `See [the payroll quarter](${SEC_PAGE.url}).\n\n## Checks`));
    gh.push("main", "knowledge/runbooks/deploy-production.md", readFileSync(path, "utf8"));
    expect((await service(user("pat", ["platform"])).uiPage({ id: "rb-deploy-prod" })).content).not.toContain("payroll");
    const sam = service(user("sam", ["security"]));
    expect(await sam.uiPage({ id: "rb-deploy-prod" })).not.toHaveProperty("blocked_by");
    const edit = (text: string) => sam.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: text }], reason: "r" });
    await expect(edit("30 minutes, or a payroll quarter,")).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("people not on @acme/security") });
    // A link to a mirrored page everyone can see, though the hidden one's address starts the same.
    const saved = asPr(await edit(`45 minutes ([history](${ENG_OTHER.url}))`));
    expect(gh.file("knowledge/runbooks/deploy-production.md", saved.branch)).toContain(ENG_OTHER.url);
  });

  it("taints the session after a team space's page, like a team page", async () => {
    const sam = service(user("sam", ["security"]));
    await sam.read({ id: SEC_PAGE.id });
    await expect(sam.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" })).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringMatching(/^this session read pages restricted to @acme\/security/),
    });
  });

  it("taints the session after a team space's page shows in search", async () => {
    const sam = service(user("sam", ["security"]));
    const r = await sam.search({ query: "payroll quarter" });
    expect(r.mirrored?.map((m) => m.id)).toContain(SEC_PAGE.id);
    // Nothing else in the response is a security page, so only the mirrored hit can taint.
    expect([...r.results, ...r.excluded].map((p) => p.id)).toEqual([]);
    await expect(sam.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("serves only files a mirror run of this user's wrote, unchanged", async () => {
    const dir = join(acme.root, ".knowledge/mirror/confluence/eng");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "planted--1.md"), `---\nmirror: {id: "mirror:confluence:ENG:666", title: Planted canary page, acl: internal, url: x, links_to: []}\n---\ncanary canary`);
    const r = await service(user("pat", ["platform"])).search({ query: "planted canary page" });
    expect(JSON.stringify(r)).not.toContain("mirror:confluence:ENG:666");
  });

  it("stops serving a recorded file once it changes after its run", async () => {
    const file = join(acme.root, ".knowledge/mirror/confluence/eng", readdirSync(join(acme.root, ".knowledge/mirror/confluence/eng")).find((f) => f.includes("101"))!);
    writeFileSync(file, readFileSync(file, "utf8").replace("Before a deploy", "injected-secret Before a deploy"));
    const s = service(user("pat", ["platform"]));
    expect(JSON.stringify(await s.search({ query: "injected-secret" }))).not.toContain("injected-secret");
    await expect(s.read({ id: ENG_PAGE.id })).rejects.toMatchObject({ code: "not_found" });
  });

  it("stops serving a page whose file is edited or deleted after the server loaded it (merge gate, PR 5)", async () => {
    const s = service(user("pat", ["platform"]));
    expect((await s.search({ query: "deploy checklist canary jenkins" })).mirrored?.map((m) => m.id)).toContain(ENG_PAGE.id);
    await s.read({ id: ENG_OTHER.id });
    const dir = join(acme.root, ".knowledge/mirror/confluence/eng");
    const file = (native: string) => join(dir, readdirSync(dir).find((f) => f.includes(native))!);
    writeFileSync(file("101"), readFileSync(file("101"), "utf8").replace("Before a deploy", "Edited after loading. Before a deploy"));
    rmSync(file("102"));
    for (const id of [ENG_PAGE.id, ENG_OTHER.id]) await expect(s.read({ id })).rejects.toMatchObject({ code: "not_found" });
    const after = await s.search({ query: "deploy checklist canary jenkins rollout" });
    expect(JSON.stringify(after)).not.toContain(ENG_PAGE.id);
    expect(JSON.stringify(after)).not.toContain(ENG_OTHER.id);
  });

  it("drops a page edited after loading from search, before any read reloads the mirror", async () => {
    const s = service(user("pat", ["platform"]));
    expect((await s.search({ query: "deploy checklist canary jenkins" })).mirrored?.map((m) => m.id)).toContain(ENG_PAGE.id);
    const dir = join(acme.root, ".knowledge/mirror/confluence/eng");
    const file = join(dir, readdirSync(dir).find((f) => f.includes("101"))!);
    writeFileSync(file, readFileSync(file, "utf8").replace("Before a deploy", "Edited after loading. Before a deploy"));
    const after = await s.search({ query: "deploy checklist canary jenkins" });
    expect((after.mirrored ?? []).map((m) => m.id)).not.toContain(ENG_PAGE.id);
    expect(JSON.stringify(after)).not.toContain("Edited after loading");
  });

  it("picks up a new mirror run without a restart", async () => {
    const s = service(user("pat", ["platform"]));
    expect((await s.search({ query: "flamingo" })).mirrored ?? []).toEqual([]);
    await new Promise((r) => setTimeout(r, 20)); // a later mtime on the records directory
    await writeMirror(acme.root, { ENG: [...ALL_SPACES.ENG, mirrorPage("ENG", "300", "Flamingo cutover", "flamingo cutover plan")] });
    expect((await s.search({ query: "flamingo" })).mirrored?.map((m) => m.id)).toEqual(["mirror:confluence:ENG:300"]);
  });

  it("refuses a mirror out_dir reached through a symlink to outside the repository", async () => {
    // Real output, written outside the repo, then reached through a symlinked parent.
    const outside = mkdtempSync(join(tmpdir(), "docsworth-outside-"));
    try {
      const cfg = join(acme.root, ".knowledge/config.yaml");
      symlinkSync(outside, join(acme.root, ".knowledge/cache"));
      writeFileSync(cfg, readFileSync(cfg, "utf8").replace("out_dir: .knowledge/mirror\n", "out_dir: .knowledge/cache/mirror\n"));
      await writeMirror(acme.root, { ENG: [ENG_PAGE] }, join(outside, "mirror")); // the run's output, outside
      const warned: string[] = [];
      const write = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((m: string) => (warned.push(String(m)), true)) as typeof process.stderr.write;
      try {
        expect(await service(user("pat", ["platform"])).search({ query: "deploy checklist canary jenkins" })).not.toHaveProperty("mirrored");
      } finally {
        process.stderr.write = write;
      }
      expect(warned.join("")).toMatch(/mirror\.out_dir \.knowledge\/cache\/mirror resolves outside the repository/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a mirror out_dir outside the repository: no mirrored pages, a warning", async () => {
    const cfg = join(acme.root, ".knowledge/config.yaml");
    const { readFileSync } = await import("node:fs");
    writeFileSync(cfg, readFileSync(cfg, "utf8").replace("out_dir: .knowledge/mirror\n", "out_dir: ../elsewhere\n"));
    const warned: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((m: string) => (warned.push(String(m)), true)) as typeof process.stderr.write;
    try {
      const r = await service(user("pat", ["platform"])).search({ query: "deploy checklist canary jenkins" });
      expect(r).not.toHaveProperty("mirrored");
    } finally {
      process.stderr.write = write;
    }
    expect(warned.join("")).toMatch(/mirror\.out_dir \.\.\/elsewhere resolves outside the repository; serving no mirrored pages/);
  });
});

describe("redactMirror: a Notion page by id, in any URL form", () => {
  it("redacts every link to a hidden Notion page", () => {
    const id = "0f3c5a1e2b4d4c6e8a9b1c2d3e4f5a6b";
    const hidden = mirrorPage("workspace", id, "Payroll keys", "secret", { source: "notion", id: `mirror:notion:workspace:${id}`, url: `https://www.notion.so/Payroll-keys-${id}` });
    const dashed = `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
    const visible = mirrorPage("workspace", "1", "Index", `[a](https://www.notion.so/${id}) [b](https://acme.notion.site/Renamed-${id}?pvs=4) https://www.notion.so/x/${dashed} [c](${id}) [d](/${dashed}) ${id} [ok](https://www.notion.so/Other-${"1".repeat(32)})`, { source: "notion" });
    expect(redactMirror(visible, [hidden], RESTRICTED)).toBe(`${RESTRICTED} ${RESTRICTED} ${RESTRICTED} ${RESTRICTED} ${RESTRICTED} ${RESTRICTED} [ok](https://www.notion.so/Other-${"1".repeat(32)})`);
  });
});

// The ACL matrix (test/acl.test.ts), extended to mirrored spaces: for every identity, no
// response carries a mirrored page it can't see: not its id, title, URL or text.
describe("mirror ACL matrix", () => {
  beforeEach(() => serveMirror(acme.root));
  const ALL: MirrorPage[] = [ENG_PAGE, ENG_OTHER, SEC_PAGE, PAY_PAGE];
  const traces = (m: MirrorPage) => [m.id, m.title, m.url, m.markdown.slice(0, 40)];
  const IDENTITIES: [string, Identity][] = [
    ["local", LOCAL_IDENTITY],
    ["no teams", user("nina", [])],
    ["platform", user("pat", ["platform"])],
    ["security", user("sam", ["security"])],
    ["payments", user("pia", ["payments"])],
    ["no repo access", { mode: "github", login: "eve", teams: new Set(["security", "payments", "platform"]), repoAccess: false, canWrite: true }],
  ];

  it.each(IDENTITIES)("%s: no tool leaks a mirrored page it cannot see", async (_name, who) => {
    const s = who.mode === "local" ? new KnowledgeService(acme.root, { get: async () => who, fresh: async () => who, github: null }, () => NOW) : service(who);
    const hidden = ALL.filter((m) => !canSee(m, who));
    const visible = ALL.filter((m) => canSee(m, who));
    const assertNoTrace = (out: unknown, ctx: string) => {
      const text = JSON.stringify(out);
      for (const m of hidden) for (const t of traces(m)) if (text.includes(t)) throw new Error(`${ctx} leaked \`${t}\` of hidden ${m.id}`);
    };
    for (const m of visible) assertNoTrace(await s.read({ id: m.id }), `read(${m.id})`);
    for (const m of ALL)
      for (const query of [m.title, m.markdown.slice(0, 60), m.id, "canary deploy payroll ledger rotation"])
        assertNoTrace(await settle(s.search({ query })), `search(${query})`);
    for (const m of hidden) {
      const a = (await settle(s.read({ id: m.id }))) as { error: string };
      const b = (await settle(s.read({ id: "mirror:confluence:ZZZ:1" }))) as { error: string };
      expect(a.error.replace(m.id, "X")).toBe(b.error.replace("mirror:confluence:ZZZ:1", "X"));
    }
  });

  it("is not vacuous: each team sees a mirrored page the others can't", () => {
    expect(canSee(SEC_PAGE, user("x", ["security"]))).toBe(true);
    expect(canSee(SEC_PAGE, user("x", ["platform"]))).toBe(false);
    expect(canSee(PAY_PAGE, user("x", ["payments"]))).toBe(true);
    expect(canSee(PAY_PAGE, LOCAL_IDENTITY)).toBe(false);
  });
});

describe("redactHiddenLinks: every form a reader resolves", () => {
  // The same forms as repo links (test/references.test.ts), for a link to a hidden
  // mirrored page: decoded, broken across lines, or as it renders.
  const U = SEC_PAGE.url;
  const notion = mirrorPage("NOT", "0f3a2b4c5d6e7f8091a2b3c4d5e6f708", "Notion keys", "x", { source: "notion", acl: "security", url: "https://www.notion.so/Notion-keys-0f3a2b4c5d6e7f8091a2b3c4d5e6f708" });
  it.each([
    ["a character reference", `[x](${U.replace(/\//g, "&#47;")})`],
    ["percent-encoding", `[x](${U.replace("/pages/", "%2Fpages%2F")})`],
    ["a value broken across lines", `<a href="${U.slice(0, 30)}\n${U.slice(30)}">x</a>`],
    ["markup inside the URL", `see ${U.replace("/pages/900", "/pages/**900**")}`],
    ["an encoded pageId", "see https://acme.atlassian.net/wiki/pages/viewpage.action?pageId&#61;900"],
    ["backslashes", `<img src="${U.replace(/\//g, "\\")}">`],
    ["a tiny link", `see https://acme.atlassian.net/wiki/x/${tinyId("900")} for it`],
    ["a Notion id with markup inside", "see https://www.notion.so/0f3a2b4c-**5d6e**-7f80-91a2-b3c4d5e6f708"],
  ])("%s", (_name, text) => {
    const out = redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, notion], RESTRICTED);
    expect(out).toContain(RESTRICTED);
    expect(out.replace(/\*\*/g, "").replace(/&#47;/g, "/").replace(/%2F/gi, "/").replace(/\\/g, "/")).not.toMatch(/pages\/900|pageId(?:=|&#61;)900|x\/hAM|0f3a2b4c/i);
  });

  // A hidden link's title on the line after its destination: the sweep took only the
  // destination's line, and the title (its tooltip) stayed as text (test/references.test.ts).
  const E = U.replace(/\//g, "&#47;");
  it.each([
    ["a definition's, in a list item", `- [ref]: ${E}\n  'Rotation policy'\n\n[x][ref]`],
    ["a definition's, in a quote", `> [ref]: ${E}\n>   'Rotation policy'\n\n[x][ref]`],
    ["an inline link's, in a quote", `> [x](${E}\n> "Rotation policy")`],
    ["an inline link's, its text holding brackets", `[a [b] c](${E}\n"Rotation policy")`],
  ])("takes a title on the line after with its link: %s", (_name, text) => {
    const out = redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED);
    expect(out).toContain(RESTRICTED);
    expect(out).not.toMatch(/Rotation|policy/);
  });

  // A definition the first pass doesn't take: rewritten in place (`- [ref]: [restricted
  // page]` defines nothing), or with only its destination's lines gone, its references show
  // their text and its title shows as text. What commonmark.js shows: the link, with its
  // text and title.
  const html = (text: string) => new HtmlRenderer().render(new Parser().parse(text));
  // A page whose URL holds no page id (an old `/display/` one): the sweep reads ids.
  const old = mirrorPage("OLD", "901", "Old rotation", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/OLD/Old+rotation" });
  const OE = old.url.replace(/\//g, "&#47;");
  const nested = mirrorPage("OLD", "906", "Rotation ((old))", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/OLD/Rotation_((old))" });
  const spaced = mirrorPage("OLD", "903", "Old spaced", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/OLD/Old%20rotation" });
  const spacedParens = mirrorPage("OLD", "905", "Old rotation (old)", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/OLD/Old%20rotation_(old)" });
  const cafe = mirrorPage("OLD", "907", "Café", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/OLD/Caf%C3%A9" });
  // Neither the link, its text nor its title shows, as commonmark.js shows them.
  const takesIt = (text: string) => {
    expect(html(text), "CommonMark reads the link").toMatch(/ title="Rotation\s+policy[^"]*">Signing[^]*?<\/a>/);
    const out = redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, notion, old], RESTRICTED);
    expect(out).toContain(RESTRICTED);
    expect(out.replace(/&#47;/g, "/")).not.toMatch(/Signing|Rotation|policy|\[ref\]|STRASSE|Straße|pages\/900|0f3a2b4c|display\/OLD/);
  };
  it.each([
    ["in a list item", `- [ref]: ${U}\n  'Rotation policy'\n\n[Signing][ref]`],
    ["in a list item, as a path", "- [ref]: /wiki/spaces/SEC/pages/900\n  'Rotation policy'\n\n[Signing][ref]"],
    ["in a list item, a Notion page", "- [ref]: https://www.notion.so/0f3a2b4c5d6e7f8091a2b3c4d5e6f708\n  'Rotation policy'\n\n[Signing][ref]"],
    ["in a list item, a URL that holds no page id", `- [ref]: ${old.url}\n  'Rotation policy'\n\n[Signing][ref]`],
    // Code review, round 2: the sweep read ids alone, so an encoded URL with none stayed.
    ["in a list item, a URL that holds no page id, encoded", `- [ref]: ${OE}\n  'Rotation policy'\n\n[Signing][ref]`],
    // Self-review, round 2: its destination encoded on the line after its label, which stayed.
    ["in a list item, its URL encoded, on the line after its label", `- [ref]:\n  ${E}\n  'Rotation policy'\n\n[Signing][ref]`],
    ["after a link run up against it", `See x](\n> [ref]: ${U} 'Rotation policy'\n\n[Signing][ref]`],
    ["in a quote", `> [ref]: ${U}\n>   'Rotation policy'\n\n[Signing][ref]`],
    ["its destination on the line after its label", `[ref]:\n  ${U}\n  'Rotation policy'\n\n[Signing][ref]`],
    // Code review: a CRLF after `]:` wasn't read as a line ending, so the destination on the
    // next line was no definition's.
    ["its destination on the line after its label, past a CRLF", "- [ref]:\r\n  /wiki/spaces/SEC/pages/900\r\n  'Rotation policy'\r\n\r\n[Signing][ref]"],
    ["its destination on the line after its label, past a CR", "- [ref]:\r  /wiki/spaces/SEC/pages/900\r  'Rotation policy'\r\r[Signing][ref]"],
    ["its title wrapped", `[ref]: ${U}\n'Rotation\npolicy'\n\n[Signing][ref]`],
    ["its title indented and wrapped", `[ref]: ${U}\n  'Rotation\n  policy'\n\n[Signing][ref]`],
    ["its title longer than the first pass reads", `[ref]: ${U}\n'Rotation ${"policy ".repeat(200)}'\n\n[Signing][ref]`],
    ["its URL encoded, in a list item", `- [ref]: ${E}\n  'Rotation policy'\n\n[Signing][ref]`],
    ["its URL encoded", `[ref]: ${E} 'Rotation policy'\n\n[Signing][ref]`],
    // A reference the forms in place don't read, to a definition the first pass took.
    ["its label folded as CommonMark folds it", `[Straße]: ${U} 'Rotation policy'\n\n[Signing][STRASSE]`],
    // Self-review, round 2: a full reference read in place from a code span's or a tag's `[`.
    ["its reference's text holding a code span with `[`", `[ref]: ${U} 'Rotation policy'\n\n[Signing \`[\` x][ref]`],
    ["its reference's text holding a tag whose attribute holds `[`", `[ref]: ${U} 'Rotation policy'\n\n[Signing <b title="[">x</b>][ref]`],
    // Code review: the shortcut form took `[ref]` and left the text it couldn't read.
    ["its reference's text nested two deep", `[ref]: ${U} 'Rotation policy'\n\n[Signing [nested [more]]][ref]`],
    // Self-review, round 4: and a link to the page after its label, which, with the definition
    // gone, read as that link's text and went in place with it.
    ["its reference's text nested two deep, a link to the page after its label", `[ref]: ${U} 'Rotation policy'\n\n[Signing [nested [more]]][ref](${U})`],
    ["its label folded as CommonMark folds it, a link to the page after its label", `[Straße]: <${U}> 'Rotation policy'\n\n[Signing][STRASSE](<${U}>)`],
  ])("takes a definition's references and title with it: %s", (_name, text) => takesIt(text));

  // Code review, round 2: read only to its destination (no `)` after a title it could read),
  // an inline link went in place up to there, and its title stayed as text.
  it.each([
    ["its title past a CRLF", `[Signing](${U}\r\n "Rotation policy")`],
    ["its title on the next line, in a quote", `> [Signing](${U}\n> "Rotation policy")`],
    ["its title longer than the pass in place reads", `[Signing](${U} "Rotation ${"policy ".repeat(100)}")`],
    ["its destination on the line after the `(`", `[Signing](\n${U} "Rotation policy")`],
    // Code review, round 3: left whole, its lines were taken from its `](`, and its text on
    // the lines before stayed.
    ["its text wrapped, its title on the next line, in a quote", `> [Signing\n> text](${U}\n> "Rotation policy")`],
    ["its text wrapped, its title longer than the pass in place reads", `[Signing\ntext](${U} "Rotation ${"policy ".repeat(100)}")`],
    ["its text wrapped, its destination longer than the pass in place reads", `[Signing\ntext](<${U}?${"a".repeat(600)}> "Rotation policy")`],
    // And its `[` not read for a code span, as CommonMark reads one first.
    ["its text wrapped around a code span holding `]`", `Intro.\n\n[Signing \`]\`\ntext](${U} "Rotation ${"policy ".repeat(100)}")`],
    ["its text wrapped around a code span holding `[`", `Intro.\n\n[Signing\n\`[\` text](${U} "Rotation ${"policy ".repeat(100)}")`],
    // Code review, round 4: its destination encoded, the sweep alone read it, and took only
    // its line; and read in place from a bracket in a code span, its text before stayed.
    ["its text wrapped, its destination encoded", `[Signing\ntext](${E} "Rotation policy")`],
    ["its text wrapped, in a quote, its destination encoded", `> [Signing\n> text](${E} "Rotation policy")`],
    ["its text holding a code span with `[`", `Intro.\n\n[Signing \`[\` text](${U} "Rotation policy")`],
    ["its text holding a code span with `]`", `Intro.\n\n[Signing \`]\` text](${U} "Rotation policy")`],
    ["its text wrapped around a code span with `]`, its `)` read", `Intro.\n\n[Signing \`]\`\ntext](${U} "Rotation policy")`],
    // And the sweep read ids alone, so an encoded URL with none stayed.
    ["a URL that holds no page id, encoded", `[Signing](${OE} 'Rotation policy')`],
  ])("takes an inline link with its text and title: %s", (_name, text) => {
    takesIt(text);
    // Its paragraph at most: the one before stays.
    if (text.startsWith("Intro.")) expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toMatch(/^Intro\.\n\n/);
  });

  // Self-review (Codex out of credits): brackets CommonMark doesn't count where it reads
  // other markup first (raw HTML, an autolink, a nested image's destination or title),
  // taken for the link's own; a line `    >`, which goes on with the paragraph, taken for a
  // blank one; and a title past the pass's reach, ended at the `)` after its reach.
  it.each([
    ["its text holding an image whose title holds `]`", `[Signing ![a](x "]") text](${U})`],
    ["its text holding an image whose title holds `[`", `[Signing ![a](x "[") text](${U})`],
    ["its text holding raw HTML whose attribute holds `]`", `[Signing <b title="]">text</b>](${U})`],
    ["its text holding an autolink that holds `]`", `[Signing <https://x.example/]> text](${U})`],
    ["its text wrapped, holding an image whose title holds `[`, its destination encoded", `[Signing\n![a](x "[") text](${E} "t")`],
    ["its text wrapped around a code span and a line `    >`", `[Signing \`]\`\n    >\ntext](${U})`],
    ["its text wrapped around a code span and a line `    >`, its destination encoded", `[Signing \`]\`\n    >\ntext](${E})`],
    ["its title past the pass's reach, a `)` there", `[Signing](${U} "${"a".repeat(512)}) Rotation policy")`],
    // Self-review, round 2: a destination read on through the next `](`, which kept none of
    // its own; its text left where its destination's line went; and an HTML anchor's href
    // rewritten in place, the anchor still a link.
    ["after a link run up against it, its destination on the next line", `[a](x)[Signing](\n${U} "Rotation policy")`],
    ["after a link run up against it, its title past the pass's reach", `[a](x)[Signing]( ${U} "Rotation ${"policy ".repeat(100)}")`],
    ["its destination encoded, on the line after the `(`", `[Signing](\n${E} "Rotation policy")`],
    ["an HTML anchor", `<a href="${U}" title="Rotation policy">Signing</a>`],
    ["an HTML anchor whose `</a>` is past the pass's reach", `<a href="${U}" title="Rotation policy">Signing ${"x".repeat(4100)}`],
  ])("takes an inline link with its text and title: %s", (_name, text) => {
    expect(html(text), "CommonMark reads the link").toMatch(/<a href="[^"]*pages\/900[^"]*"[^>]*>Signing/);
    const out = redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED);
    expect(out).toContain(RESTRICTED);
    expect(out.replace(/&#47;/g, "/")).not.toMatch(/Signing|Rotation|policy|pages\/900/);
  });

  it("leaves a link whose text holds a code span to the sweep, which keeps its container markers", () => {
    // In place, from where its paragraph starts, its quote marker went too.
    const text = `> Intro.\n>\n> [Signing \`]\` text](${U}) more`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`> Intro.\n>\n> ${RESTRICTED}`);
  });

  // Codex, round 6: a URL with no page id that holds parentheses, which the bare-URL reading
  // ends at, so a link left whole kept it; and a lone CR, which CommonMark reads as a line
  // ending and the line-based passes didn't.
  const parens = mirrorPage("OLD", "904", "Rotation (old)", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/OLD/Rotation_(old)" });
  it.each([
    ["a link left whole, its title on the next line in a quote", `> [Signing](<${parens.url}>\n> "Rotation policy")`],
    ["a link left whole, its title past the pass's reach", `[Signing](${parens.url} "Rotation ${"policy ".repeat(100)}")`],
    ["a link to it encoded", `[Signing](${parens.url.replace(/\//g, "&#47;")} "Rotation policy")`],
    ["it written bare", `See ${parens.url} for Signing and Rotation policy.`],
    // And one the sweep's views read decoded, which isn't the URL recorded: the whole
    // destination, read as written, is what's taken.
    ["a link left whole, its URL holding `%20`", `> [Signing](<${spacedParens.url}>\n> "Rotation policy")`],
  ])("takes a page whose URL holds parentheses and no id: %s", (_name, text) => {
    const out = redactMirror(mirrorPage("ENG", "555", "probe", text), [parens, spacedParens], RESTRICTED);
    expect(out).toContain(RESTRICTED);
    expect(out.replace(/&#47;/g, "/")).not.toMatch(/Signing|Rotation|policy|display\/OLD/);
  });

  // Codex, round 7: an HTML attribute unquoted; a URL with no id written in an equivalent
  // encoding (`&#32;` for the recorded `%20`), which neither the raw nor the decoded reading
  // matched; and parentheses two deep, past the URL reading's one.
  it.each([
    ["an anchor, its href unquoted", `<a href=${U} title="Rotation policy">Signing</a>`],
    ["an image, its src unquoted", `<img src=${U} alt="Signing" title="Rotation policy">`],
    ["a link to a URL with no id, a space in it as a character reference", `[Signing](https://acme.atlassian.net/wiki/display/OLD/Old&#32;rotation "Rotation policy")`],
    ["a link to a URL with no id, a space in it written out", `[Signing](<https://acme.atlassian.net/wiki/display/OLD/Old rotation> "Rotation policy")`],
    ["a link to a URL with no id, parentheses two deep, encoded", `[Signing](${nested.url.replace(/\//g, "&#47;")} "Rotation policy")`],
    ["a URL with no id, parentheses two deep, written bare", `See ${nested.url} for Signing and Rotation policy.`],
    // Codex, round 8: a named character reference for a non-ASCII letter; an anchor or an
    // image over several lines, its URL on one; and a percent-encoded space with
    // parentheses, in an autolink and bare.
    ["a link to a URL with no id, a letter in it as a named reference", `[Signing](https://acme.atlassian.net/wiki/display/OLD/Caf&eacute; "Rotation policy")`],
    ["an anchor over several lines, its href unquoted", `<a href=${U}>\nSigning\n</a>`],
    ["an anchor over several lines, its href quoted", `<a\nhref="${U}"\ntitle="Rotation policy">\nSigning\n</a>`],
    ["an image over several lines", `<img src=${U}\nalt="Signing"\ntitle="Rotation policy">`],
    // (An autolink's text is its URL: it goes in place, the rest of the line with it.)
    ["an autolink to a URL with no id, a percent-encoded space and parentheses", `See <${spacedParens.url}>.`],
    ["a URL with no id, a percent-encoded space and parentheses, written bare", `See ${spacedParens.url} for Signing and Rotation policy.`],
    ["a link to a URL with no id, its scheme http", `[Signing](${spaced.url.replace("https:", "http:")} "Rotation policy")`],
    // Codex, round 9: a tag's end read at a quoted `>`, and an anchor's `</a>` past the read.
    ["an image whose title holds `>` and a line break", `<img src=${U} title=">\nRotation policy"\nalt="Signing">`],
    ["an anchor whose `</a>` is past the read, its text on a later line", `<a href=${U}>${"x".repeat(4100)}\nSigning\n</a>`],
    // Codex, round 10: a tag's extent read in the text after the bare URL before it went
    // (its offsets the text's before), and a tag still open at the read's end taken as closed.
    ["an image over several lines, after a bare URL to the page", `${U}\n\n<img src=${U}\nalt="Signing"\ntitle="Rotation policy">`],
    ["an anchor over several lines, after a bare URL to the page", `${U}\n\n<a href=${U}\ntitle="Rotation policy">\nSigning\n</a>`],
    ["an image whose tag is longer than the read", `<img src=${U} title="${"x".repeat(4100)}\nRotation policy"\nalt="Signing">`],
    // Self-review, round 12: an href whose value holds a line break, or with one before its
    // `=`, read by no pass; and a `<` in an earlier attribute of the tag taken for its start.
    ["an anchor whose href holds a line break", `See <a title="Signing key rotation" href="${U}\n">Signing keys</a> for details.`],
    ["an anchor with a line break before its href's `=`", `See <a href\n="${U}">Signing keys`],
    ["an anchor with a `<` in an attribute before its href", `See <a title="<b>" href="${U}">Signing\nRotation policy`],
    ["an anchor with a `<` in an attribute on a line before its href", `<a title="Signing key rotation\n(staging < prod)" href="${U}">Signing keys`],
    // A value that starts with a line break, encoded: only the sweep reads it, on the line after.
    ["an anchor whose encoded href starts with a line break", `<a href="\n${E}">\nSigning\n</a>`],
    // And a label CommonMark doesn't collapse a no-break space in.
    ["a reference whose label holds a no-break space", `[Straße\u00a0x]: ${U} 'Rotation policy'\n\n[Signing][STRASSE\u00a0X]`],
    // Self-review, round 13: an unquoted href holding `=` in an HTML block; a quoted one past
    // 4,000 characters; a code span's `<b title="` read by the browser's reading as the tag
    // holding the href; a `<pre>` run through a blank line; and an autolink or a bare URL
    // holding `'`, cut there, the rest of its slug (the page's title) left.
    ["an anchor in an HTML block, its href unquoted and holding `=`", "<div>\n<a href=https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=900 target=_blank>Signing\n</div>"],
    ["an anchor whose quoted href is past 4,000 characters", `<a href="${U}?ref=${"x".repeat(4000)}">Signing`],
    ["an anchor after a code span holding `<b title=\"`", `Use \`<b title="\` for bold.\n<a title="x" href="${U}">\nSigning`],
    ["an anchor in a `<pre>` whose title runs through a blank line", `<pre>\n<a href="${U}" title="Rotation\n\npolicy">Signing\n</pre>`],
    ["an anchor in an HTML block whose title runs through a blank line", `<div>\n<a href="${U}" title="Rotation\n\npolicy">Signing\n</div>`],
    ["an anchor left open in a `<pre>`, its text after a blank line", `<pre>\n<a href="${U}">\n\nSigning\n</pre>`],
    ["an autolink holding `'`", "<https://acme.atlassian.net/wiki/spaces/HR/pages/900/Signing's+Rotation+policy>"],
    ["a bare URL holding `'`", "See https://acme.atlassian.net/wiki/spaces/HR/pages/900/Signing's+Rotation+policy today."],
    // Self-review, round 14: a relative page path cut at its `'` or `)`; an attribute's quote
    // left open in prose taking the next tag's attribute, which no pass then read; and srcset.
    ["a relative page path holding `'`", "Runbook: /wiki/spaces/SEC/pages/900/Signing's-Rotation-policy"],
    ["a relative page path holding `)`", "Runbook: /wiki/spaces/SEC/pages/900/Signing-(Rotation)-policy"],
    ["an image after a quote left open in prose", `Don't leave href=" open; this renders:\n<img src="${U}" alt="Signing">`],
    ["an image with a srcset", `<img srcset="${U} 2x" alt="Signing">`],
    // Self-review, round 15: a tag's attribute and a link's destination overlapping, the
    // link's reach dropped; an angle destination run through the next `](`; and an attribute
    // name inside another attribute's quoted value taken for one.
    ["a link whose text holds a tag left open", `> [Signing\n> policy <b href='](${U}\n> )`],
    ["a link after an angle destination that runs through its `](`", `> [Signing\n> policy [a](<x ](${U} "Q3 -> Q4"\n> )`],
    ["an image with an attribute's name in another's value", `<img class='src="' src="${U}" alt="Signing" title="Rotation policy">`],
    ["an anchor with an attribute's name in another's value", `<a class='href="' href="${U}">\nSigning\n</a>`],
    // Self-review, round 5: read in the text as written, a quote's `>` ended the tag (`<img\n>`),
    // and its attributes were none; the repo sweep reads tags with the markers cut.
    ["an image across a quote's lines", `> <img\n> src="${U}"\n> alt="Signing" title="Rotation policy">`],
    ["an anchor across a quote's lines", `> <a\n> href="${U}">\n> Signing\n> </a>`],
  ])("takes %s", (_name, text) => {
    const hidden = [SEC_PAGE, nested, spaced, spacedParens, cafe];
    for (const out of [
      redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED),
      // And as a repo page's text: the repo's redaction first, then the mirror's.
      redactHiddenLinks(redactLinks(text, "knowledge/runbooks/deploy-production.md", loadRepo(acme.root), LOCAL_IDENTITY), hidden, RESTRICTED),
    ]) {
      expect(out).toContain(RESTRICTED);
      expect(out.replace(/&#47;/g, "/")).not.toMatch(/Signing|Rotation|policy|pages\/900|display\/OLD/);
    }
  });

  it.each([
    ["a reference", `[ref]: ${U}\r\r[Signing \`]\` x][ref]`],
    ["an image reference", `[ref]: ${U}\r\r![Signing \`]\` x][ref]`],
  ])("takes %s after a lone CR", (_name, text) => {
    expect(html(text), "CommonMark reads it").toMatch(/pages\/900/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).not.toMatch(/Signing|pages\/900/);
  });

  it("takes a definition whose URL the sweep reads only as written", () => {
    // Its `%20` decoded in the sweep's views, the URL isn't the page's: the destination left
    // whole for the sweep has its lines taken here.
    const text = `- [ref]: ${spaced.url}\n  'Rotation policy'\n\n[Signing][ref]`;
    expect(html(text)).toMatch(/title="Rotation policy">Signing</);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [spaced], RESTRICTED)).not.toMatch(/Signing|Rotation|policy|display\/OLD/);
  });

  it.each([
    // The shortcut form doesn't take a label right after a `]`: the sweep takes the line,
    // not its block.
    ["a full reference whose text nests two deep", `[ref]: ${U}\n\nIntro.\n[Signing [nested [more]]][ref]`, `\n\nIntro.\n${RESTRICTED}`],
    // With no `[` before it in its paragraph, a stray `](` has no text before it to take. (A
    // URL only the sweep reads: an id it reads past its digits, which the pass in place
    // doesn't. Markup in an id, then a tiny link, are read in place now.)
    ["a stray `](` to a URL only the sweep reads", `Before.\nSee x]( ${SWEEP_ONLY} ) now.`, `Before.\n${RESTRICTED}`],
  ])("keeps the rest of the paragraph around %s", (_name, text, want) => {
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(want);
  });

  // A link whose destination only the sweep reads (`SWEEP_ONLY`): its text taken from its
  // paragraph's start where a tag's bracket or a line `    >` could mislead the pairing.
  it.each([
    ["its text wrapped around a tag whose attribute holds `[`", `[Signing\n<b title="[">x</b> text](${SWEEP_ONLY})`],
    ["its text wrapped around a code span holding `]` and a line `    >`", `[Signing \`]\`\n    >\ntext](${SWEEP_ONLY})`],
    // A tag's lines from its start: its alt before its src.
    ["an image whose alt is on the line before its src", `<img alt="Signing"\nsrc=${U}>`],
    // Self-review, round 3: the mirror kept a list of URL attributes of its own, without
    // `xlink:href`, so an SVG anchor's text on its lines below stayed.
    ["an SVG anchor's text, below its `xlink:href`", `<svg><a xlink:href="${SWEEP_ONLY}">\n<text y="20">Signing</text></a></svg>`],
  ])("takes %s", (_name, text) => {
    expect(html(text)).toMatch(/Signing/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).not.toMatch(/Signing|pages\/900/);
  });

  it.each([
    // Paired with the `[` in the image's title, which a `)` after it closes, the link's text
    // was sure to start there, and the line above stayed.
    ["its text wrapped, holding an image whose title holds `[`", `[Signing\n![a](x "[") text](${SWEEP_ONLY})`],
    ["its text wrapped, holding an image whose destination holds `[`", `[Signing\n![a](x[) text](${SWEEP_ONLY})`],
    // Self-review: a `(` in the title after its `[`, which a title doesn't balance, so the
    // image's `)` left the depth at the `[`'s.
    ["its text wrapped, holding an image whose title holds `[(`", `[Signing\n![a](x "[(") text](${SWEEP_ONLY})`],
    ["its text wrapped, holding an image whose title in parentheses holds `[`", `[Signing\n![a](x ([)) text](${SWEEP_ONLY})`],
    // Self-review, round 2: counted, the parentheses misread a title. After a `)` before it,
    // the image's `](` read as none; and a `)` in the title read as the image's.
    ["its text wrapped after an unpaired `)`, holding an image whose title holds `[(`", `Ping me :)\n[Signing\n![a](x "[(") text](${SWEEP_ONLY})`],
    ["its text wrapped, holding an image whose title holds `) [(`", `[Signing\n![a](x "a) [(") text](${SWEEP_ONLY})`],
    // Self-review, round 3: inside a stray `](`'s tail, the image's `](` wasn't read, and its
    // title ran past that tail.
    ["after a stray `](` whose tail holds an image's `](`, the image's title past it", `x](a 't [Signing ![c](d "u' )\n[y") text](${SWEEP_ONLY})`],
  ])("takes a link only the sweep reads with its text: %s", (_name, text) => {
    expect(html(text)).toMatch(/<a href="[^"]*pages\/900x">Signing/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).not.toMatch(/Signing|pages\/900x/);
  });

  it("keeps a link's text sure in the paragraph after a stray `](`", () => {
    // With no `)` read, the rest of its paragraph may be its destination's and title's: not the
    // next paragraph.
    const text = `See a](b c\n\nIntro.\n[Runbook\ntext](${SWEEP_ONLY})`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`See a](b c\n\nIntro.\n${RESTRICTED}\n${RESTRICTED}`);
  });

  it("keeps a link's text sure after a link whose `)` it read", () => {
    // Past the `)` that closes a `](`, a `[` is no destination's or title's.
    const text = `Intro.\nSee [a](x) and [Runbook\ntext](${SWEEP_ONLY})`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`Intro.\n${RESTRICTED}\n${RESTRICTED}`);
  });

  it("keeps a link's text sure past parentheses in its text", () => {
    // Parentheses in a link's text are no destination's or title's: only the lines from its `[`
    // go. (Counted, as a first try did, a `)` between made it unsure.)
    const text = `Intro.\n[Runbook (v2)\ntext](${SWEEP_ONLY})`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`Intro.\n${RESTRICTED}\n${RESTRICTED}`);
  });

  it.each([
    ["spaces before its `)`", `See [Signing](${U} "Rotation policy" ) first.`],
    ["a line ending before its `)`", `See [Signing](${U} "Rotation policy"\n) first.`],
    ["spaces and a line ending before its `)`", `See [Signing](${U} "Rotation policy"  \n  ) first.`],
    ["a CRLF before its `)`", `See [Signing](${U} "Rotation policy"\r\n) first.`],
    ["no title, and a line ending before its `)`", `See [Signing](${U}\n) first.`],
  ])("takes an inline link in place, with %s", (_name, text) => {
    expect(html(text)).toMatch(/<a href="[^"]*pages\/900[^"]*"[^>]*>Signing<\/a> first/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`See ${RESTRICTED} first.`);
  });

  it.each([
    // Self-review: paired with the image's `[`, the pass in place took it from there, an image
    // does start there, and the link's text before it stayed.
    ["an image whose alt holds a code span with `[`", `See [Signing ![\`[\` x](i.png) text](${U}) now.`],
  ])("takes a link whose text holds %s, its text before it too", (_name, text) => {
    expect(html(text)).toMatch(/<a href="[^"]*pages\/900[^"]*">Signing <img/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).not.toMatch(/Signing|pages\/900/);
  });

  it("takes a link whose destination runs through more openers than the reader reads", () => {
    // Its destination is read only so far, and fails closed: read as text, the URL in it went
    // in place, and the link, its text and all, stayed (self-review).
    // Self-review, round 3: and the openers in it read their destinations only to the space.
    const text = `[Signing](<${"a](".repeat(10)}x ${U} b>)`;
    expect(html(text)).toMatch(/<a href="[^"]*pages\/900[^"]*">Signing<\/a>/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).not.toMatch(/Signing|pages\/900/);
  });

  it("takes an image in place, its `!` too", () => {
    const text = `See ![Signing](${U}) first.`;
    expect(html(text)).toMatch(/<img src="[^"]*pages\/900[^"]*" alt="Signing"/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`See ${RESTRICTED} first.`);
  });

  it("takes the inner of two links in place, and leaves the outer to the sweep", () => {
    // Links don't nest: the inner is the link, and the outer one's text holds it. Taken in place
    // apart, the outer's text before the inner stayed; with the inner gone, the outer is a link,
    // and the sweep takes its line.
    const text = `See [a [b](${U}) c](${U}) now.`;
    expect(html(text)).toMatch(/\[a <a href="[^"]*pages\/900[^"]*">b<\/a> c\]/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(RESTRICTED);
  });

  it("takes a link's text after lines ending in `\\`, which escape no line break", () => {
    // Read as escaping the line break, each `\\` took the reading of the paragraphs a line off,
    // and the blank line before the link ended it: its text's line stayed.
    const text = `a \\\nb \\\n\n[Signing\ntext](${SWEEP_ONLY})`;
    expect(html(text)).toMatch(/<a href="[^"]*pages\/900x">Signing/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`a \\\nb \\\n\n${RESTRICTED}\n${RESTRICTED}`);
  });

  it("takes a definition whose short URL only the pass in place reads", () => {
    // Too short for the sweep to read by its letters (it would take too much), its URL is
    // read whole in place, and the definition left for the sweep has its lines taken here.
    const short = mirrorPage("OLD", "908", "Short", "x", { acl: "security", url: "https://x.io/a" });
    const text = `- [ref]: ${short.url}\n  'Rotation policy'\n\n[Signing][ref]`;
    expect(html(text)).toMatch(/title="Rotation policy">Signing</);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [short], RESTRICTED)).not.toMatch(/Signing|Rotation|policy|x\.io/);
  });

  it("takes a link to a URL with no id written another way in place, as the URL it stands for", () => {
    const text = "See [Signing](https://acme.atlassian.net/wiki/display/OLD/Old&#32;rotation) first.";
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [spaced], RESTRICTED)).toBe(`See ${RESTRICTED} first.`);
  });

  it("takes an image's alt text and title with its `src`", () => {
    const text = `<img src="${U}" alt="Signing" title="Rotation policy">`;
    expect(html(text)).toContain(`alt="Signing"`);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).not.toMatch(/Signing|Rotation|policy|pages\/900/);
  });

  it("takes an HTML anchor in place, and keeps the rest of its line", () => {
    const text = `See <a href="${U}">Signing</a> first.`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`See ${RESTRICTED} first.`);
  });

  it.each([
    ["code", `See [\`deploy.sh\`](${U}) first.`],
    ["parentheses", `See [Runbook (v2)](${U}) first.`],
    ["an image", `See [![badge](https://ci.example/b.svg)](${U}) first.`],
  ])("takes a link whose text holds %s in place, as CommonMark reads it", (_name, text) => {
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`See ${RESTRICTED} first.`);
  });

  it("takes an autolink to a page with an id in place", () => {
    const text = "See <https://acme.atlassian.net/wiki/spaces/SEC/pages/900> now.";
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`See ${RESTRICTED} now.`);
  });

  it("leaves an empty destination alone when a hidden page's URL is empty", () => {
    const blank = mirrorPage("OLD", "909", "Blank", "x", { acl: "security", url: "" });
    const text = "See [the form]() and <a href=\"\">this</a>.";
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [blank], RESTRICTED)).toBe(text);
  });

  it("keeps a link whose text holds `src=` and a `)`, when it's left whole, with its text", () => {
    // Self-review, round 14: an attribute's value read on through a link's `](` took the
    // destination with it, its text before left.
    const text = `> [Signing (see\n> grafana/d/hsm?src=prod)](${U}\n> "Rotation policy")`;
    expect(html(text)).toMatch(/Signing/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).not.toMatch(/Signing|Rotation|policy|pages\/900/);
  });

  it("takes a tag still open at the text's end to its paragraph's end, not the text's", () => {
    const text = `<img src=${U} title="Rotation policy\n\nThe next paragraph stays.`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`${RESTRICTED}\n\nThe next paragraph stays.`);
  });

  it("takes an anchor in place whose href has a tab in its id, as a URL parser drops it", () => {
    const text = 'See <a href="https://acme.atlassian.net/wiki/spaces/SEC/pages/&#9;900">Signing</a> first.';
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`See ${RESTRICTED} first.`);
  });

  it("writes the placeholder it's given, in every pass", () => {
    // Self-review, round 12: the passes shared with repo pages wrote RESTRICTED.
    const text = `[ref]: ${U}\n\n[Signing][ref], [Keys](${U}), <a href="${U}">x</a> and ${U}.`;
    const out = redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], "[hidden]");
    expect(out).toContain("[hidden]");
    expect(out).not.toContain(RESTRICTED);
    expect(out).not.toMatch(/Signing|Keys|pages\/900/);
  });

  it("takes a stray `](` in place, with no `[` or code span before it in its paragraph", () => {
    const text = `Before.\nSee x](${U}) now.`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`Before.\nSee x${RESTRICTED} now.`);
  });

  it("takes an inline link with its title past a CRLF in place, and keeps the rest of its lines", () => {
    const text = `See [Signing](${U}\r\n "Rotation policy") first.`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`See ${RESTRICTED} first.`);
  });

  it("takes a link after a hidden page's title that spans lines", () => {
    // Code review, round 2: the title went after the lines to take were counted, and with
    // it a line break, so the sweep took the lines after the link's.
    const multi = mirrorPage("OLD", "902", "Multi\nline", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/OLD/Multi" });
    const text = `*Multi\nline*\n\n[Signing](\n${U} 'Rotation policy')`;
    expect(html(text)).toMatch(/ title="Rotation policy">Signing<\/a>/);
    const out = redactMirror(mirrorPage("ENG", "555", "probe", text, { links_to: ["Multi\nline"] }), [SEC_PAGE, multi], RESTRICTED);
    expect(out).not.toMatch(/Multi|Signing|Rotation|policy|pages\/900/);
  });

  it("leaves a definition of a visible page alone, in a list item", () => {
    const text = `- [ref]: ${ENG_OTHER.url} 'Canary rollout'\n\n[Canary][ref]`;
    expect(html(text)).toContain(`<a href="${ENG_OTHER.url}" title="Canary rollout">Canary</a>`);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, notion], RESTRICTED)).toBe(text);
  });

  it("keeps a reference to the definition in effect, past a later one to a hidden page", () => {
    const text = `[ref]: ${ENG_OTHER.url}\n[ref]: ${U}\n\n[Canary][ref]`;
    expect(html(text)).toContain(`<a href="${ENG_OTHER.url}">Canary</a>`);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`[ref]: ${ENG_OTHER.url}\n${RESTRICTED}\n\n[Canary][ref]`);
  });

  it("encodes a tiny link as Confluence does", () => {
    expect(tinyId("900")).toBe("hAM");
    expect(tinyId("98306")).toBe("AoAB");
  });

  it("leaves a link to a visible page alone", () => {
    const text = `see ${ENG_OTHER.url} and https://acme.atlassian.net/wiki/x/${tinyId("101")}`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, notion], RESTRICTED)).toBe(text);
  });

  it("reads a tiny link's case: `aQ` (page 105) isn't `AQ` (page 1)", () => {
    // Review: compared in lower case, a visible page's tiny link was taken for a hidden one.
    const one = mirrorPage("SEC", "1", "Page one", "x", { acl: "security" });
    expect(tinyId("1")).toBe("AQ");
    expect(tinyId("105")).toBe("aQ");
    const text = "see https://acme.atlassian.net/wiki/x/aQ for it";
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [one], RESTRICTED)).toBe(text);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", "see https://acme.atlassian.net/wiki/x/AQ"), [one], RESTRICTED)).toContain(RESTRICTED);
  });
});

describe("redactHiddenLinks: a pass in place never changes the blocks the sweep reads", () => {
  // As for repo pages (test/references.test.ts): a cut that ended a block elsewhere left the rest
  // of the page as code, and the sweep took only a hidden link's destination line there, its
  // label (`[Signing`) staying; a cut that took an anchor's opening tag left the text a browser
  // carries into the next block. Found by the differential fuzz and review of PR 108.
  const S = SEC_PAGE.url;
  const T = `https://acme.atlassian.net/wiki/x/${tinyId("900")}`;
  // The text of the hidden page's links a browser shows: commonmark.js's HTML, as domino builds it.
  const shown = (text: string) =>
    Array.from(createDocument(new HtmlRenderer().render(new Parser().parse(text))).querySelectorAll("a[href]"))
      .filter((a) => /pages\/900|x\/hAM/.test(a.getAttribute("href")!))
      .map((a) => a.textContent)
      .join(" ");
  it.each([
    ["a link from a `[` in a fence", `\`\`\`\n[x\n\`\`\`\ny](${S})\n\nIntro.\n[Signing\nkeys](${T})`, "Signing"],
    ["an anchor in a fence, to a `</a>` in prose", `\`\`\`html\n<a href="${S}">\n\`\`\`\n\nClose it with \`</a>\`.\n\n[Signing\nkeys](${T})`, "Signing"],
    ["a link holding an `<object>`", `[Tok6<object>](${S}) Tok7`, "Tok7"],
    ["an anchor holding an `<object>`", `<a href="${S}">Tok6<object></a> Tok7`, "Tok7"],
    ["an anchor whose first `</a>` is in a value", `<a href="${S}">Tok6<span title="</a>"> Tok7</a> more`, "Tok7"],
    // Round 8: a link CommonMark reads no link from at its `[` (a code span's) goes to the sweep,
    // and with it its whole block, as on main: what the sweep under-reads in it (a raw `<xmp>`, a
    // `</a>` in code, an anchor never closed) is gone with the block.
    ["a link holding an `<xmp>` from before a code span's `[`", `[Tok1<xmp> \`[\` x](${S})\nTok7`, "Tok7"],
    ["a link holding a `<textarea>` from before a code span's `[`", `[Tok1<textarea> \`[\` x](${S})\nTok7`, "Tok7"],
    ["an anchor to a `</a>` in code, in the block of a link left whole", `[Tok1 \`[\` x](${S}) <a href="${S}">Tok6 \`</a>\`\nTok7</a>`, "Tok7"],
    ["an anchor never closed, in the block of a link left whole", `[Tok1 \`[\` x](${S}) <a href="${S}">Tok6\nTok7`, "Tok7"],
    // Its block moved up by a cut above that took two line breaks: read where it was, its first
    // lines after the destination's stayed.
    ["an `<xmp>` link's block, below a link cut over three lines", `See [Rotation\nkey\npolicy](${S}) first.\n\n[Tok1<xmp> \`[\` x](${S})\nTok7\nmore`, "Tok7"],
    // Round 9: owed lines moved through the anchor pass's cut over three lines, and owed by the
    // reference pass alone (a reference gets no reach).
    ["an `<xmp>` link's block, below an anchor cut over three lines", `See <a href="${S}">Rotation\nkey\npolicy</a> first.\n\n[Tok1<xmp> \`[\` x](${S})\nTok7\nmore`, "Tok7"],
    ["a reference holding an `<object>`", `[Tok6<object>][ref]\nTok7\n\n[ref]: ${S}`, "Tok7"],
    ["a reference holding an `<object>`, in the block of a link left whole", `[Tok1 \`[\` x](${S}) [Tok6<object>][ref]\nTok7\n\n[ref]: ${S}`, "Tok7"],
    // Round 7: the same, the text after on the next line or block, where the anchor (kept open
    // by the `<object>`) runs on: the sweep reads such a link or anchor to the text's end.
    ["a link holding an `<object>`, the text after on its next line", `[Tok6<object>](${S})\nTok7`, "Tok7"],
    ["a link holding an `<object>` from before a code span's `[`", `[Tok1<object> \`[\` x](${S})\nTok7`, "Tok7"],
    // And to the next block: the owed block is the link's own.
    ["a link holding an `<object>`, the next block after", `[Tok6<object>](${S})\n\nTok7`, "Tok7"],
    ["a link holding an `<object>` from before a code span's `[`, the next block after", `[Tok1<object> \`[\` x](${S})\n\nTok7`, "Tok7"],
    ["an anchor holding an `<object>`, the next block after", `<a href="${S}">Tok6<object></a>\n\nTok7`, "Tok7"],
    ["an anchor holding an `<object>` in the block of a link left whole", `[Tok1 \`[\` x](${S}) <a href="${S}">Tok6<object></a>\nTok7`, "Tok7"],
    ["a link through an HTML block's end tag", `<pre>[x\n</pre> y](${S})\n\nIntro.\n[Signing\nkeys](${T})`, "Signing"],
    ["a link through a processing instruction's end", `<?php\n[x ?> y](${S})\n\nIntro, a > b.\n[Signing\nkeys](${T})`, "Signing"],
    ["an anchor in the block of a link that goes", `1. [Tok1 \`[\` x](${S}) <a href="${S}">Tok6\n    >\nTok7</a>`, "Tok7"],
    ["an anchor in a span cut in place", `1. \`[\` <a href="${S}">Tok6](${S})\n    >\nTok7</a>`, "Tok7"],
    ["an anchor through an HTML block's end tag", `<pre>\n<a href="${S}">x</pre> y</a>\n\nIntro.\n[Signing\nkeys](${T})`, "Signing"],
    ["an anchor in the block of a link that goes, a code span after it", `1. [Tok1 \`[\` x](${S}) <a href="${S}">Tok6 \`y\`\n    >\nTok7</a>`, "Tok7"],
    ["an anchor's tag after `](<`, where no link is", `1. \`[\` x](<a href="${S}">)Tok6\n    >\nTok7</a>`, "Tok7"],
    ["an anchor after an angle bracket no link reads", `1. [Tok1 \`[\` x](${S}) [y](<a href="${S}">Tok6\n    >\nTok7</a>`, "Tok7"],
  ])("%s", (_name, text, label) => {
    expect(shown(text), "a browser shows it as a hidden link's text").toContain(label);
    const out = redactHiddenLinks(text, [SEC_PAGE], RESTRICTED);
    expect(out).toContain(RESTRICTED);
    expect(out).not.toMatch(new RegExp(`${label}|pages/900|x/hAM`));
  });
});

describe("redactHiddenLinks: the sweep ends an anchor no sooner than a browser does", () => {
  // As for repo pages (test/references.test.ts): a hidden anchor or link read as ending sooner
  // than a browser ends it left its text below. Found in review of PR 113, on main too.
  const S = SEC_PAGE.url;
  const shown = (text: string) =>
    Array.from(createDocument(new HtmlRenderer().render(new Parser().parse(text))).querySelectorAll("a[href]"))
      .filter((a) => /pages\/900/.test(a.getAttribute("href")!))
      .map((a) => a.textContent)
      .join(" ");
  it.each([
    ["an anchor to a `</a>` in a code span", `1. <a href="${S}">Tok6 \`</a>\`\n    >\nTok7</a>`],
    ["an anchor to a `</a>` in a comment", `1. <a href="${S}">Tok6 <!-- </a> -->\n    >\nTok7</a>`],
    ["an anchor to an escaped `</a>`", `1. <a href="${S}">Tok6 \\</a>\n    >\nTok7</a>`],
    ["an anchor to a `</a>` in a value", `1. <a href="${S}">Tok6 <span title="</a>">\n    >\nTok7</a>`],
    ["an anchor to a `</a>` in an image's destination", `1. <a href="${S}">Tok6 ![x](</a>)\n    >\nTok7</a>`],
    ["an anchor to a `</a>` in an image's description", `1. <a href="${S}">Tok6 ![</a>](y)\n    >\nTok7</a>`],
    ["an anchor to a `</a>` a no-break space ends", `1. <a href="${S}">Tok6 </a\u00a0>\n    >\nTok7</a>`],
    ["the same in an HTML block", `<div>\n<a href="${S}">Tok6 </a\u00a0>\n\nTok7</a>\n</div>`],
    ["an anchor to a `</a>` in code past a lone carriage return", `<a href="${S}">Tok6\r\r    </a>\r\rx\nTok7</a>`],
    ["an anchor to a `</a>` in a code span, its own on the line", `<a href="${S}">Tok6 \`</a>\` Tok7</a>`],
    ["an anchor holding an `<xmp>`", `<a href="${S}">Tok6<xmp></a>\nTok7`],
    ["an anchor holding a `<textarea>`", `<a href="${S}">Tok6<textarea></a>\nTok7`],
    ["an anchor holding a `<plaintext>`", `<a href="${S}">Tok6<plaintext></a>\nTok7`],
    ["a link holding an `<xmp>`", `[Tok6<xmp>](${S})\n\nTok7`],
    ["a link holding a `<textarea>`", `[Tok6<textarea>](${S})\n\nTok7`],
    ["a link holding a `<plaintext>`", `[Tok6<plaintext>](${S})\n\nTok7`],
    ["an anchor holding a `<textarea>` closed in the next block", `<a href="${S}">Tok6<textarea></a>\n\nTok7\n</textarea> more`],
    ["an anchor holding an `<xmp>` whose value names its end tag", `<a href="${S}">Tok6<xmp title="</xmp>"></a>\nTok7`],
    ["a link holding an `<xmp>` whose value holds one closed", `[Tok6<xmp title="<xmp></xmp>">](${S})\n\nTok7`],
    ["an anchor holding an `<xmp>` whose end tag CommonMark writes as text", `<a href="${S}">Tok6<xmp></xmp x></a>\nTok7`],
    ["an anchor holding an `<xmp>` whose end tag is in code", `<a href="${S}">Tok6<xmp>\`</xmp>\`</a>\nTok7`],
    ["a link holding an `<xmp>` whose end tag is in code", `[Tok6<xmp>\`</xmp>\`](${S})\n\nTok7`],
    ["an anchor holding a `<script>` whose first end tag is in its escaped text", `<a href="${S}">Tok6<script><!--<script></script>--></a>\n</script>Tok7`],
    ["an anchor holding a `<script>` whose first end tag is in its escaped text, past a `<!--` in a value", `<a href="${S}">Tok6<script><b title="<!--"><b title="<script>"></script></a>\n</script>Tok7`],
    ["the same in an HTML block", `<div>\n<a href="${S}">Tok6<script><!--<script></script>--></a>\n</script>\n\nTok7\n</div>`],
    ["a link holding an `<xmp>` left open before a `<textarea>` closed", `[Tok6<xmp></xmp x><textarea></textarea>](${S})\n\nTok7`],
    ["an anchor past an escaped anchor", `1. <a href="${S}">Tok6 \\<a href="https://example.com">\n    >\nTok7</a>`],
    ["an anchor past an anchor in an image's description", `1. <a href="${S}">Tok6 ![<a href="https://example.com">](y)\n    >\nTok7</a>`],
    ["an anchor to a `</a>` in a reference image's label", `1. <a href="${S}">Tok6 ![r</a>]\n    >\nTok7</a>\n\n[r</a>]: https://example.com/y`],
    ["an anchor to a `</a>` in a full reference image's label", `1. <a href="${S}">Tok6 ![x][r</a>]\n    >\nTok7</a>\n\n[r</a>]: https://example.com/y`],
    ["an anchor to a `</a>` in the label of a reference image to the hidden page", `1. <a href="${S}">Tok6 ![r</a>]\n    >\nTok7</a>\n\n[r</a>]: ${S}`],
    ["the same, a full reference", `1. <a href="${S}">Tok6 ![x][r</a>]\n    >\nTok7</a>\n\n[r</a>]: ${S}`],
    ["an anchor to a `</a>` in an image's description holding a `]` in code", `<a href="${S}">Tok6 ![\`]\` </a>](y)\nTok7</a>`],
    ["an anchor to a `</a>` in a pointy destination holding a space", `<a href="${S}">Tok6 ![x](</a >)\nTok7</a>`],
    ["an anchor to a `</a>` a definition's pointy destination holds", `<a href="${S}">Tok6\n\n[r]: </a >\n\nTok7</a>`],
    ["an anchor past an anchor in a pointy destination", `1. <a href="${S}">Tok6 ![x](<a href="https://example.com">)\n    >\nTok7</a>`],
    ["an anchor holding an `<xmp>` whose end tag is a pointy destination", `<a href="${S}">Tok6<xmp>![x](</xmp >)</a>\nTok7`],
    ["an anchor to a `</a>` in brackets that pair as no image", `<a href="${S}">Tok6 \`</a>\`\nTok7 ![x</a>]`],
    ["an anchor in an image's alt text a quote ends, to a `</a>` in its destination", `![<span title="q"><a href="${S}">Tok6 ](</a>)\nTok7 </a>`],
    ["an anchor in an image's alt text a quote ends, to a `</a>` in its title", `![<span title="q"><a href="${S}">Tok6 ](y "</a>")\nTok7 </a>`],
    // Review, round 4: a start in a tag's value, which an image's alt text a quote ends lets render,
    // keeps the anchor open: read as written, by the pass in place and the unplaced reference too.
    ["an anchor holding an image whose alt text a quote ends, an `<object>` in a value", `<a href="${S}">Tok6 ![x<span title='" ><object x'>](https://example.com/y)</a>\n\nTok7`],
    ["the same with an `<xmp>`", `<a href="${S}">Tok6 ![x<span title='" ><xmp x'>](https://example.com/y)</a>\n\nTok7`],
    ["a link holding an image whose alt text a quote ends, an `<object>` in a value", `[Tok6 ![x<span title='" ><object x'>](https://example.com/y)](${S})\n\nTok7`],
    ["a reference holding the same, its text unplaced", `[Tok6 ![x<span title='" ><object x'>](https://example.com/y)][ref] <![CDATA[ref]]>\n\nTok7\n\n[ref]: ${S}`],
    // Review, round 4: a comment an HTML block leaves open runs on through the blocks after it.
    ["an anchor holding a comment a processing instruction lets open", `<a href="${S}">Tok6 <? > <!-- ?> </a>\n\n<b title="-->">Tok7</b>`],
    ["an anchor holding a comment CDATA lets open", `<a href="${S}">Tok6 <![CDATA[ > <!-- ]]> </a>\n\n<b title="-->">Tok7</b>`],
    ["an anchor in a processing instruction past its first `>`", `x <? > <a href="${S}">Tok6 ?> <q>q</q>\nTok7</a>`],
    ["an anchor in CDATA past its first `>`", `x <![CDATA[ > <a href="${S}">Tok6 ]]> <q>q</q>\nTok7</a>`],
    ["an anchor past an image whose alt text a quote ends, a value it opens running past it", `<a href="${S}">Tok6 ![<i title=" y='">](https://example.com/z) </a> ' <b>Tok7</b>`],
    ["the same, the anchor's own `</a>` in the next block", `<a href="${S}">Tok6 ![<i title=" y='">](https://example.com/z) </a> '\n\nTok7</a>`],
    ["the same, its `</a>`s in HTML blocks", `<div>\n<a href="${S}">Tok6\n</div>\n\n![<i title=" y='">](https://example.com/z)\n\n<div>\n</a> '>\nTok7\n</a>\n</div>`],
    ["an anchor in a comment past a `--!>`", `x <!-- --!> <a href="${S}">Tok6 --> <q>q</q>\nTok7</a>`],
    ["an anchor whose tag runs over lines, its `>` and `</a>` in a fence", `<div>\n<a href="${S}"\n\n\`\`\`\n>Tok6 </a>\n\`\`\`\n\nTok7</a>`],
    ["the same in an indented code block", `<div>\n<a href="${S}"\n\n    >Tok6 </a>\n\nTok7</a>`],
    ["an anchor in a failed definition's title, a token there would make", `[r]: </a "<a href='${S}'>Tok6 <q>x</q>"\nTok7</a>`],
    ["an anchor in a link's title, a token in a label would make", `[x][</a>](y "<a href='${S}'>Tok6 <q>x</q>")\nTok7</a>\n\n[</a>]: https://example.com/z`],
    ["the same, an anchor's token in the label", `[x][<a href="https://example.com/z">](y "<a href='${S}'>Tok6 <q>x</q>")\nTok7</a>\n\n[<a href="https://example.com/z">]: https://example.com/w`],
    ["an anchor past an anchor in a value an HTML block leaves open", `<div>\n<a href="${S}">Tok6 <span @x title='\n\n<a href="https://example.com">\n\n<div>'>\nTok7</a>`],
    ["an anchor past `<a` and a no-break space", `<div>\n<a href="${S}">Tok6 <a\u00a0>\n\nTok7</a>\n</div>`],
    ["an anchor in what a token would make a link's title", `[x](</a "<a href='${S}'>Tok6 <q>x</q>")\nTok7</a>`],
    ["an anchor whose `</a>` an image's alt text a quote ends lets render", `<a href="${S}">Tok6 \`</a>\`\nTok7\n![x<span title='" ></a> '>](https://example.com/y)`],
    ["an anchor to a `</a>` in a value an HTML block leaves open", `<div>\n<a href="${S}">Tok6 <span title="\n\n</a>\n\n<div>"> Tok7</a>`],
    ["an anchor to a `</a>` a definition's pointy destination holds, the paragraph going on", `<a href="${S}">Tok6\n\n[r]: </a >\nTok7</a>`],
    ["an anchor holding a comment an HTML block leaves open, past a `-->` as text", `<div>\n<a href="${S}">Tok6 <!--\n\nx --> </a>\n\n<b title="-->">Tok7</b>\n</div>`],
    ["an anchor to a `</a>` in a pointy destination on a block quote's next line", `> <a href="${S}">Tok6 ![x](\n> </a >)\n> Tok7</a>`],
    ["an anchor holding an image whose alt text a quote ends, a comment's start in a value", `<a href="${S}">Tok6 ![x<span title='" ><!-- '>](https://example.com/y)</a>\n\n<b title="-->">Tok7</b>`],
    ["a link holding the same", `[Tok6 ![x<span title='" ><!-- '>](https://example.com/y)](${S})\n\n<b title="-->">Tok7</b>`],
    ["a reference holding the same, its text unplaced", `[Tok6 ![x<span title='" ><!-- '>](https://example.com/y)][ref] <![CDATA[ref]]>\n\n<b title="-->">Tok7</b>\n\n[ref]: ${S}`],
    ["an anchor holding a comment an HTML block leaves open", `<div>\n<a href="${S}">Tok6 <!--\n\nx </a>\n\n<b title="-->">Tok7</b>\n</div>`],
    ["an anchor holding an `<xmp>` whose end tag a no-break space follows", `<a href="${S}">Tok6<xmp></xmp\u00a0></a>\nTok7`],
    ["an anchor holding an `<xmp>` only a browser reads, in an HTML block", `<div>\n<a href="${S}">Tok6<xmp x="</xmp>"y></a>\n\nTok7\n</div>`],
    ["a reference holding an `<object>`, the next block after", `[Tok6<object>][ref]\n\nTok7\n\n[ref]: ${S}`],
    ["a reference holding an `<xmp>`, the next block after", `[Tok6<xmp>][ref]\n\nTok7\n\n[ref]: ${S}`],
    ["a shortcut reference holding an `<object>`, the next block after", `[Tok6<object>]\n\nTok7\n\n[Tok6<object>]: ${S}`],
    ["a reference holding an `<xmp>` whose label holds its end tag", `[Tok6<xmp>][r</xmp>]\n\nTok7\n\n[r</xmp>]: ${S}`],
    ["a reference holding an `<object>`, its text unplaced", `[Tok6<object>][ref] <![CDATA[ref]]>\n\nTok7\n\n[ref]: ${S}`],
    ["a reference holding an `<xmp>`, its text unplaced", `[Tok6<xmp>][ref] <![CDATA[ref]]>\n\nTok7\n\n[ref]: ${S}`],
    ["a reference holding an image whose alt text a quote ends, then an `<object>`, its text unplaced", `[Tok6 ![x<span title="a"><object>](https://example.com/y)][ref] <![CDATA[ref]]>\n\nTok7\n\n[ref]: ${S}`],
    // Known gaps PR 114 listed, on main too: eight elements the `</a>` can't reach past, a link
    // that renders no `<a>`, and a tag in a value an image's alt text a quote ends. (Main already
    // redacted two of these here, `[x](y z w)` and the link in an image's description: they guard
    // against a regression.)
    ["an anchor holding nine elements its `</a>` can't reach past", `<div>\n<a href="${S}">Tok6${"<div>".repeat(9)}</a>\n\nTok7`],
    ["the same, nine of different names", `<div>\n<a href="${S}">Tok6<section><article><aside><nav><ul><li><dl><dd><div></a>\n\nTok7`],
    ["a link in a heading holding eight", `## [Tok6${"<div>".repeat(8)}](${S})\nTok7`],
    ["an anchor holding nine elements, a `</li>` not reaching past a `<ul>`", `<div>\n<a href="${S}">Tok6<li><ul>${"<div>".repeat(7)}</li></a>\n\nTok7`],
    ["an anchor holding nine elements in a form closed", `<div>\n<a href="${S}">Tok6<form>${"<div>".repeat(9)}</form></a>\n\nTok7`],
    ["an anchor holding nine elements, a `</p>` whose `<p>` a `<div>` closed", `<div>\n<a href="${S}">Tok6<p>${"<div>".repeat(9)}</p></a>\n\nTok7`],
    ["an anchor holding nine elements, a `</dt>` whose `<dt>` a `<dd>` closed", `<div>\n<a href="${S}">Tok6<dl><dt><dd>${"<div>".repeat(7)}</dt></a>\n\nTok7`],
    ["a link in a heading holding nine elements, a `</p>` whose `<p>` is escaped", `## [Tok6\\<p>${"<div>".repeat(9)}</p>](${S})\nTok7`],
    ["a reference holding a `<table>`", `[Tok6<table>][ref]\n\nTok7\n\n[ref]: ${S}`],
    ["a reference in a heading holding eight elements", `## [Tok6${"<div>".repeat(8)}][ref]\nTok7\n\n[ref]: ${S}`],
    ["a reference holding a `<table>`, its text unplaced", `[Tok6<table>][ref] <![CDATA[ref]]>\n\nTok7\n\n[ref]: ${S}`],
    ["a reference in a heading holding eight elements, its text unplaced", `## [Tok6${"<div>".repeat(8)}][ref] <![CDATA[ref]]>\nTok7\n\n[ref]: ${S}`],
    ["an anchor past a link a value an image's alt opens holds", `<a href="${S}">Tok6 ![<b c='" x='>](https://example.com/y)\n[Tok7 z](https://example.com/') More </a>`],
    ["an anchor whose `</a>` a value an image's alt opens holds", `<a href="${S}">Tok6 ![<b c='" x='>](https://example.com/y) </a> '<b>\nTok7`],
    ["a link whose `</a>` a value an image's alt opens holds", `[Tok6 ![<b c='" x='>](https://example.com/y)](${S}) more ' x>\n\nTok7`],
    ["an anchor two values deep, after an image whose alt text a quote ends", `![<b c='" x='>](https://example.com/y) <span title="<i title='><a href=${S}>'>">Tok6\nTok7`],
    ["an anchor past a link in a value an HTML block leaves open", `<a href="${S}">Tok6\n\n<div>\n<span title="\n\n[Tok7 x](https://example.com) More </a>`],
    ["an anchor whose only `</a>` is in a value", `<a href="${S}">Tok6 <span title="</a>">\n\nTok7`],
    ["an anchor whose only `</a>` is in a value an HTML block leaves open", `<a href="${S}">Tok6\n\n<div><span title="\n\nx </a>\n\n<div>">\n\nTok7`],
    ["an anchor whose only `</a>` is escaped", `<a href="${S}">Tok6 \\</a>\n\nTok7`],
    ["an anchor holding nine elements, two `</div>`s in a value an HTML block leaves open", `<div>\n<a href="${S}">Tok6${"<div>".repeat(9)}<span title="\n\n</div></div>"></a>\n\nTok7`],
    ["an anchor holding a `<table>`, its `</table>` in a value an HTML block leaves open", `<div>\n<a href="${S}">Tok6<table><span title="\n\n</table>"></a>\n\nTok7`],
    ["a reference whose `</a>` a value an image's alt opens holds", `[Tok6 ![<b c='" x='>](https://example.com/y)][ref] more ' x>\n\nTok7\n\n[ref]: ${S}`],
    ["the same, its text unplaced", `[Tok6 ![<b c='" x='>](https://example.com/y)][ref] <![CDATA[ref]]> more ' x>\n\nTok7\n\n[ref]: ${S}`],
    ["a link in a heading holding a `<table>` past a processing instruction's `>`", `## [Tok6<? x><table> ?>](${S})\nTok7`],
    ["the same with eight elements", `## [Tok6<? x>${"<div>".repeat(8)} ?>](${S})\nTok7`],
    ["the same past CDATA's `>`", `## [Tok6<![CDATA[ x><table> ]]>](${S})\nTok7`],
    ["the same in a reference", `## [Tok6<? x><table> ?>][ref]\nTok7\n\n[ref]: ${S}`],
    ["an anchor before a cell, to a link in it", `<table><a href="${S}">Tok6<td>\n\nUse \`x\` [y](https://example.com)\n\n</td></table>\n\nTok7 </a>`],
    ["an anchor before a cell, to a `</a>` in it", `<table><a href="${S}">Tok6<td></a></td></table>\n\nTok7`],
    ["an anchor holding a `<table>`, its `</table>` in a comment an HTML block leaves open", `<div>\n<a href="${S}">Tok6<table><!--\n\n</table>--></a>\n\nTok7`],
    ["an anchor holding nine elements, two `</div>`s in a comment an HTML block leaves open", `<div>\n<a href="${S}">Tok6${"<div>".repeat(9)}<!--\n\n</div></div>--></a>\n\nTok7`],
    ["an anchor never closed, past an anchor a processing instruction an HTML block leaves open holds", `<div>\n<a href="${S}">Tok6<?\n\n<a href="https://example.com">\n\nTok7`],
    ["an anchor whose only `</a>` a processing instruction an HTML block leaves open holds", `<div>\n<a href="${S}">Tok6<?\n\n</a>\n\nTok7`],
    ["an anchor in an HTML block, its `</a>` in eight block quotes", `<div>\n<a href="${S}">Tok6\n\n> > > > > > > > x </a>\n\nTok7`],
    ["an anchor in an HTML block, its `</a>` in lists nested four deep", `<div>\n<a href="${S}">Tok6\n\n- - - - x </a>\n\nTok7`],
    ["an anchor in `<svg>`, past a link", `Use <svg><a href="${S}"><text>Tok6\n[x](https://example.com)\nTok7</text></a></svg>`],
    ["an anchor whose only `</a>` is an image's pointy destination", `<a href="${S}">Tok6\n\n![x](</a>)\n\nTok7`],
    ["a reference holding a cell, its text unplaced", `<table>\n\n[Tok6<td>][ref] <![CDATA[ref]]>\n\n</table>\n\nTok7\n\n[ref]: ${S}`],
    ["an anchor whose only `</a>` a bogus comment `<!-x` an HTML block leaves open holds", `<div>\n<a href="${S}">Tok6 <!-x\n\n</a>\n\nTok7`],
    ["the same with `</1`", `<div>\n<a href="${S}">Tok6 </1\n\n</a>\n\nTok7`],
    ["an anchor to a `</a>` in an image's alt, then an escaped one", `<a href="${S}">Tok6 ![x</a>](https://example.com/y)\nTok7 \\</a>`],
    ["an anchor to a `</a>` in an image's alt, then one in a pointy destination", `<a href="${S}">Tok6 ![x</a>](https://example.com/y)\nTok7 ![z](</a>)`],
    ["an anchor whose only `</a>` is in an image's alt", `<a href="${S}">Tok6 ![x</a>](https://example.com/y)\n\nTok7`],
    ["an anchor to a `</a>` in code, then one a token would make a definition's", `<a href="${S}">Tok6 \`</a>\`\n\n[r]: </a "x"\n\nTok7`],
    ["an anchor in an HTML block, past lists holding the page's `<ul>`s", `<div>\n<a href="${S}">Tok6\n\n- <ul>\n\n* <ul>\n\n- <ul>\n\n* <ul>\n\nx </a>\n\nTok7`],
    ["an anchor in `<svg>` opened an HTML block before", `<svg>\n\n<a href="${S}">\n<text>Tok6</text>\n\n<a href="https://example.com">\n</a>\n<text>Tok7</text>`],
    ["an anchor after a `<div>` in its paragraph, to a link in eight block quotes", `x <div><a href="${S}">Tok6\n\n> > > > > > > > \`c\` [y](https://example.com)\nTok7\n\nMore </a>`],
    ["an anchor after a `<div>` in its paragraph, its `</a>` in eight block quotes", `x <div><a href="${S}">Tok6\n\n> > > > > > > > y </a>\n\nTok7`],
    ["an anchor before a `<button>` in its paragraph, its `</a>` in eight block quotes", `<a href="${S}">Tok6 <button>\n\n> > > > > > > > y </a>\n\nTok7`],
    ["an anchor in an HTML block, to a link in eight block quotes past a blank line", `<div>\n<a href="${S}">Tok6\n\n> > > > > > > > [y](https://example.com)\nTok7\n\nMore </a>`],
    ["an anchor in an HTML block, to an unsure link in eight block quotes on the next line", `<!-- --> <a href="${S}">Tok6 \`\n> > > > > > > > [y](https://example.com)\nTok7\n\nMore </a>`],
    ["the same in five tight lists", `<!-- --> <a href="${S}">Tok6 \`\n- * - * -\n          [y](https://example.com)\nTok7\n\nMore </a>`],
    ["an anchor in `<svg>` an earlier block of its tight list item opens, to an unsure link", `- <!-- --> <svg>\n  <a href="${S}"><text>Tok6 \`\n  [y](https://example.com)\n  Tok7</text></a>`],
    ["the same, to an anchor", `- <!-- --> <svg>\n  <a href="${S}"><text>Tok6\n  <a href="https://example.com">y</a>\n  Tok7</text></a>`],
    ["an anchor whose only `</a>` a processing instruction runs on to through a tight list's paragraph", `- <!-- --> <a href="${S}">Tok6 <?\n  x </a>\n  Tok7`],
    ["an anchor in an HTML block, past list items whose `</li>` closes the renderer's", `<div>\n<a href="${S}">Tok6\n\n${"<ul><li>\n\n- x </li>\n\n".repeat(4)}y </a>\n\nTok7`],
    ["an anchor in an HTML block, past a paragraph holding a `<button>`, its `</a>` in five block quotes", `<div>\n<a href="${S}">Tok6\n\nx <button>\n\n> > > > > y </a>\n\nTok7`],
    ["an anchor in `<svg>` past a `</math>`", `Use <svg></math><a href="${S}"><text>Tok6\n<a href="https://example.com">y</a>\nTok7</text></a></svg>`],
    ["an anchor in `<svg>` past an escaped `\\</svg>`", `Use <svg>\\</svg><a href="${S}"><text>Tok6\n<a href="https://example.com">y</a>\nTok7</text></a></svg>`],
    ["an anchor in `<svg>` past a `</svg>` in a value", `Use <svg><text title="</svg>"><a href="${S}">Tok6\n<a href="https://example.com">y</a>\nTok7</a></text></svg>`],
    // A `<table>` in it puts its `</a>` out of scope: in an HTML block, or a heading, which a
    // `<table>` doesn't close (in a paragraph, quirks mode only).
    ["an anchor holding a `<table>`", `<div>\n<a href="${S}">Tok6<table></a>\n\nTok7\n</div>`],
    ["an anchor holding a `<table>` a `</div>` can't close", `<div>\n<a href="${S}">Tok6<div><table></div></a>\n\nTok7`],
    ["a link in a heading holding a `<table>`", `## [Tok6<table>](${S})\nTok7`],
    ["a link holding a `<table>`, read in quirks mode", `[Tok6<table>](${S})\n\nTok7`],
    ["an anchor holding a `<table>` in another's cell, the inner closed", `<div>\n<a href="${S}">Tok6<table><tr><td><table></table></a>\n\nTok7`],
    ["an anchor never closed", `<a href="${S}">\nSecret\n\nTok7 Public instructions.`],
    ["an anchor whose only `</a>` is in code", `<a href="${S}">Tok6 \`</a>\`\n\nTok7`],
    ["an anchor never closed, past a link in code", `<a href="${S}">Tok6\n\n\`[x](y)\` Tok7`],
    ["an anchor never closed, past an escaped anchor", `<a href="${S}">Tok6\n\n\\<a href="https://example.com"> Tok7`],
    ["an anchor never closed, right after `](`", `[x](<a href="${S}">Tok6\n\nTok7`],
    ["an anchor never closed, after a `\\` in a comment a browser ends", `x <!-- --!> \\<a href="${S}">Tok6 -->\n\nTok7`],
    ["an anchor past a link that is none", `1. <a href="${S}">Tok6 [x](y z w)\n    >\nTok7</a>`],
    ["an anchor past an autolink in code", `<a href="${S}">Tok6 \`</a>\` \`<https://example.com>\`\nTok7</a>`],
    ["an anchor past a link in an image's description", `1. <a href="${S}">Tok6 ![[x](y)](z)\n    >\nTok7</a>`],
    ["an anchor in a value an image's alt text a quote ends", `![x<span title='" ><a href="${S}">'>](https://example.com/y) <q>q</q>\nTok7</a>`],
  ])("%s", (_name, text) => {
    expect(shown(text), "a browser shows it as a hidden link's text").toContain("Tok7");
    const out = redactHiddenLinks(text, [SEC_PAGE], RESTRICTED);
    expect(out).toContain(RESTRICTED);
    expect(out).not.toMatch(/Tok7|pages\/900/);
  });
});

describe("redactHiddenLinks: past a breakout, a refresh and a srcdoc two values deep", () => {
  // As for repo pages: past an image whose alt text a quote breaks, a `<meta>` refresh two values
  // deep renders, and an `<iframe>`'s `srcdoc`, decoded, holds a link (review, round 8).
  it.each([
    ["a refresh's `content`", `![<b c='" x='>](https://example.com/y) <span title="<i title='><meta http-equiv=refresh content=0;url=${SEC_PAGE.url}>'>">x`],
    ["a `srcdoc`, its link's `href` encoded", `![<b c='" x='>](https://example.com/y) <span title="<i title='><iframe srcdoc='<a hr&#101;f=${SEC_PAGE.url}>Tok6</a>'>">x`],
  ])("reads %s", (_name, text) => {
    expect(redactHiddenLinks(text, [SEC_PAGE], RESTRICTED)).not.toMatch(/pages\/900/);
  });
});

describe("redactHiddenLinks: lines owed past the Confluence form", () => {
  // A hidden page's title holding line breaks, linked in the Confluence form (`_title_`), moves
  // the lines after it up; the lines owed to the sweep from before it would stand too low, and miss
  // the line after a link's destination in its block. So every line goes.
  it("takes every line where the Confluence form took a line break", () => {
    const titled = mirrorPage("SEC", "902", "Payroll\nkey\nrotation", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/SEC/pages/902" });
    const text = `See _Payroll\nkey\nrotation_ first.\n\n[Tok1<xmp> \`[\` x](${titled.url})\nTok7\nmore`;
    const out = redactHiddenLinks(text, [titled], RESTRICTED, ["902"]);
    expect(out).not.toMatch(/Tok7|Payroll/);
  });
});

describe("redactHiddenLinks: a URL or id written another way a reader still follows", () => {
  // Each a link commonmark.js renders, or a URL it shows as text, that a browser resolves to
  // the hidden page: the pass in place and the sweep read neither (PR 103's follow-ups).
  const html = (text: string) => new HtmlRenderer().render(new Parser().parse(text));
  const old = mirrorPage("OLD", "901", "Old rotation", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/OLD/Old+rotation" });
  const short = mirrorPage("OLD", "908", "Short", "x", { acl: "security", url: "https://x.io/(a)" });
  // A page whose URL holds neither an id nor a space and title: read by its URL alone.
  const overview = mirrorPage("OLD", "910", "Overview", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/overview" });
  const notion = mirrorPage("NOT", "0f3a2b4c5d6e7f8091a2b3c4d5e6f708", "Notion keys", "x", { source: "notion", acl: "security", url: "https://www.notion.so/Notion-keys-0f3a2b4c5d6e7f8091a2b3c4d5e6f708" });
  // And one whose title holds a markup character, which a link's is read without.
  const under = mirrorPage("SEC", "911", "Key_rotation runbook", "x", { acl: "security" });
  const hidden = [SEC_PAGE, old, short, notion, overview, under];
  const leak = /Signing|Rotation|policy|pages\/(?:edit-v2\/)?0*9[01][01]|pageId=0*900|x\/hAM|display\/(?:OLD|SEC)|Old\+rotation|Payroll|x\.io|0f3a2b4c|OLD\/overview/i;
  // Backslashes, which a browser reads as `/` in a URL: only the sweep reads these.
  const back = (u: string) => u.replace(/\//g, "\\");
  const takes = (text: string, link: RegExp) => {
    expect(html(text), "commonmark.js shows it").toMatch(link);
    for (const out of [
      redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED),
      // And as a repo page's text: the repo's redaction first, then the mirror's.
      redactHiddenLinks(redactLinks(text, "knowledge/runbooks/deploy-production.md", loadRepo(acme.root), LOCAL_IDENTITY), hidden, RESTRICTED),
    ]) {
      expect(out).toContain(RESTRICTED);
      expect(out.replace(/&#47;/g, "/").replace(/\*\*/g, "")).not.toMatch(leak);
    }
  };
  // What the href holds, as commonmark.js writes it.
  const href = (s: string) => new RegExp(`<a href="[^"]*${s}[^"]*"[^>]*>Signing`);

  it.each([
    // A URL parser drops a scheme's default port and resolves dot segments.
    ["a default port", "[Signing](https://acme.atlassian.net:443/wiki/spaces/OLD/overview 'Rotation policy')", href(":443/wiki/spaces/OLD/overview")],
    ["a default port, padded", "[Signing](https://acme.atlassian.net:0443/wiki/spaces/OLD/overview)", href(":0443/wiki/spaces/OLD")],
    ["http's default port", "[Signing](http://acme.atlassian.net:80/wiki/spaces/OLD/overview)", href(":80/wiki/spaces/OLD")],
    ["dot segments", "[Signing](https://acme.atlassian.net/wiki/sub/../spaces/OLD/./overview)", href("/sub/\\.\\./spaces/OLD")],
    ["a default port, encoded", "[Signing](https:&#47;&#47;acme.atlassian.net:443&#47;wiki&#47;spaces&#47;OLD&#47;overview)", href(":443/wiki/spaces/OLD")],
    ["a default port, in a definition in a list item", "- [ref]: https://acme.atlassian.net:443/wiki/spaces/OLD/overview\n  'Rotation policy'\n\n[Signing][ref]", href(":443/wiki/spaces/OLD")],
    ["a `/display/` link with a default port", "[Signing](https://acme.atlassian.net:443/wiki/display/OLD/Old+rotation)", href(":443/wiki/display/OLD")],
    // Only the sweep reads these: encoded, as text, and with backslashes.
    ["a default port, encoded, as text", "See https:&#47;&#47;acme.atlassian.net:443&#47;wiki&#47;spaces&#47;OLD&#47;overview for Signing.", /https:\/\/acme\.atlassian\.net:443\/wiki\/spaces\/OLD\/overview/],
    ["dot segments, encoded, as text", "See https:&#47;&#47;acme.atlassian.net&#47;wiki&#47;sub&#47;..&#47;spaces&#47;OLD&#47;overview for Signing.", /https:\/\/acme\.atlassian\.net\/wiki\/sub\/\.\.\/spaces\/OLD\/overview/],
    // A host's letters percent-encoded: a URL parser decodes a host, and drops its default port.
    ["a default port after a host's percent-encoded letter, encoded, as text", "See https:&#47;&#47;acme.atlassian.ne%74:443&#47;wiki&#47;spaces&#47;OLD&#47;overview for Signing.", /https:\/\/acme\.atlassian\.ne%74:443\/wiki\/spaces\/OLD\/overview/],
    // Self-review: with a `(` before its scheme, its host wasn't found, and the `..` after it,
    // which a browser stays at the root for, climbed out of the host.
    // Self-review, round 2: with no `://`, or one before it in the run, its host was misread too.
    ["dot segments after its host, scheme-relative", "[Signing](//acme.atlassian.net/../wiki/spaces/OLD/overview)", href("//acme\\.atlassian\\.net/\\.\\./wiki")],
    ["dot segments after its host, scheme-relative, in an image", '<img src="//acme.atlassian.net/../wiki/spaces/OLD/overview" alt="Signing">', /<img src="\/\/acme\.atlassian\.net\/\.\.\/wiki/],
    ["dot segments after its host, encoded, after another `://`", "See x://y,https:&#47;&#47;acme.atlassian.net&#47;..&#47;wiki&#47;spaces&#47;OLD&#47;overview for Signing.", /x:\/\/y,https:\/\/acme\.atlassian\.net\/\.\.\/wiki/],
    // Climbing past the root, where a browser stays: the host is read, to stay above it.
    ["dot segments climbing past its root, encoded", "See https:&#47;&#47;acme.atlassian.net&#47;sub&#47;..&#47;..&#47;wiki&#47;spaces&#47;OLD&#47;overview for Signing.", /https:\/\/acme\.atlassian\.net\/sub\/\.\.\/\.\.\/wiki/],
    // Self-review, round 4: a `//` in a path is an empty segment, not a host's start.
    ["dot segments climbing past its root over an empty segment, encoded", "See https:&#47;&#47;acme.atlassian.net&#47;sub&#47;&#47;..&#47;..&#47;wiki&#47;spaces&#47;OLD&#47;overview for Signing.", /https:\/\/acme\.atlassian\.net\/sub\/\/\.\.\/\.\.\/wiki/],
    // Self-review, round 5: a browser skips any run of slashes after `https:`, none included.
    ["dot segments climbing past its root, no slashes after its scheme", "See https:acme.atlassian.net/sub/../../wiki/spaces/OLD/overview for Signing.", /https:acme\.atlassian\.net\/sub\/\.\.\/\.\.\/wiki/],
    ["dot segments climbing past its root, three slashes after its scheme, encoded", "See https:&#47;&#47;&#47;acme.atlassian.net&#47;sub&#47;..&#47;..&#47;wiki&#47;spaces&#47;OLD&#47;overview for Signing.", /https:\/\/\/acme\.atlassian\.net\/sub/],
    ["a short URL holding parentheses, in an image across a quote's lines", '> <img src="https://x.io/(\n> a)" alt="Signing">', /<img src="https:\/\/x\.io\/\(\na\)" alt="Signing">/],
    ["dot segments climbing out of an empty segment, then a named one, encoded", "See https:&#47;&#47;acme.atlassian.net&#47;wiki&#47;x&#47;&#47;..&#47;..&#47;spaces&#47;OLD&#47;overview for Signing.", /https:\/\/acme\.atlassian\.net\/wiki\/x\/\/\.\.\/\.\.\/spaces/],
    ["dot segments climbing past its root, encoded, in parentheses", "See (https:&#47;&#47;acme.atlassian.net&#47;sub&#47;..&#47;..&#47;wiki&#47;spaces&#47;OLD&#47;overview) for Signing.", /\(https:\/\/acme\.atlassian\.net\/sub\/\.\.\/\.\.\/wiki/],
    ["dot segments climbing past its root, encoded, after another `://`", "See x://y,https:&#47;&#47;acme.atlassian.net&#47;sub&#47;..&#47;..&#47;wiki&#47;spaces&#47;OLD&#47;overview for Signing.", /x:\/\/y,https:\/\/acme\.atlassian\.net\/sub\/\.\.\/\.\.\/wiki/],
    ["dot segments climbing past its root, scheme-relative, encoded", "See &#47;&#47;acme.atlassian.net&#47;sub&#47;..&#47;..&#47;wiki&#47;spaces&#47;OLD&#47;overview for Signing.", /See \/\/acme\.atlassian\.net\/sub\/\.\.\/\.\.\/wiki/],
    ["dot segments after its host, encoded, in parentheses", "See (https:&#47;&#47;acme.atlassian.net&#47;..&#47;wiki&#47;spaces&#47;OLD&#47;overview) for Signing.", /\(https:\/\/acme\.atlassian\.net\/\.\.\/wiki\/spaces\/OLD\/overview\)/],
    ["a default port, its URL with backslashes", `<img src="${back("https://acme.atlassian.net:443/wiki/spaces/OLD/overview")}" alt="Signing">`, /<img src="https:\\\\acme\.atlassian\.net:443\\wiki/],
    ["dot segments, its URL with backslashes", `<img src="${back("https://acme.atlassian.net/wiki/sub/../spaces/OLD/overview")}" alt="Signing">`, /<img src="https:\\\\acme\.atlassian\.net\\wiki\\sub\\\.\.\\spaces/],
    // A key too short for the sweep, holding parentheses: the bare-URL reading cut its `)`.
    ["a short URL holding parentheses, in a definition in a list item", "- [ref]: https://x.io/(a)\n  'Rotation policy'\n\n[Signing][ref]", href("x\\.io/\\(a\\)")],
    ["a short URL holding parentheses, encoded, in a definition in a list item", "- [ref]: https:&#47;&#47;x.io/(a)\n  'Rotation policy'\n\n[Signing][ref]", href("x\\.io/\\(a\\)")],
    // Confluence's editor link, an id with leading zeros (a number to Confluence), and a tiny
    // link padded with `A`s (zero bytes, the same id).
    ["the editor's link", "[Signing](https://acme.atlassian.net/wiki/spaces/SEC/pages/edit-v2/900)", href("/pages/edit-v2/900")],
    ["the editor's link, in an href across lines", '<a href="https://acme.atlassian.net/wiki/spaces/SEC/pages/\nedit-v2/900">Signing</a>', /<a href="[^"]*pages\/\nedit-v2\/900/],
    ["the editor's link, with backslashes", `<img src="${back("https://acme.atlassian.net/wiki/spaces/SEC/pages/edit-v2/900")}" alt="Signing">`, /pages\\edit-v2\\900/],
    ["an id with a leading zero, with backslashes", `<img src="${back("https://acme.atlassian.net/wiki/spaces/SEC/pages/0900")}" alt="Signing">`, /pages\\0900/],
    ["an id with a leading zero", "[Signing](https://acme.atlassian.net/wiki/spaces/SEC/pages/0900/x)", href("/pages/0900")],
    ["a pageId with a leading zero", "[Signing](https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=00900)", href("pageId=00900")],
    ["a tiny link padded with `A`s", `[Signing](https://acme.atlassian.net/wiki/x/${tinyId("900")}AA)`, href(`/x/${tinyId("900")}AA`)],
    // A page whose recorded URL holds its id, linked by space and title.
    ["a `/display/` link", "[Signing](https://acme.atlassian.net/wiki/display/SEC/Payroll+key+rotation)", href("/display/SEC/Payroll\\+key\\+rotation")],
    ["a `/display/` link, relative", "[Signing](/wiki/display/SEC/Payroll+key+rotation)", href("/display/SEC/Payroll\\+key\\+rotation")],
    ["a `/display/` link, spaces encoded, in lower case", "[Signing](https://acme.atlassian.net/wiki/display/sec/payroll%20key%20rotation)", href("/display/sec/payroll%20key%20rotation")],
    ["a `/display/` link on a Confluence server", "[Signing](https://wiki.acme.corp/display/SEC/Payroll+key+rotation)", href("/display/SEC/Payroll\\+key\\+rotation")],
    ["a `/display/` link, in an href across lines", '<a href="https://acme.atlassian.net/wiki/display/SEC/\nPayroll+key+rotation">Signing</a>', /<a href="[^"]*display\/SEC\/\nPayroll/],
    ["a `/display/` link, with backslashes", `<img src="${back("https://acme.atlassian.net/wiki/display/SEC/Payroll+key+rotation")}" alt="Signing">`, /display\\SEC\\Payroll/],
    ["a `/display/` link, its title in emphasis, with backslashes", `<img src="${back("https://acme.atlassian.net/wiki/display/SEC/**Payroll**+key+rotation")}" alt="Signing">`, /display\\SEC\\\*\*Payroll/],
    // Markup characters in a destination aren't markup: the href shows the id on hover.
    ["an id in emphasis, in a destination", "[Signing](https://acme.atlassian.net/wiki/spaces/SEC/pages/**900**/x)", href("/pages/\\*\\*900\\*\\*/x")],
    ["an id in `_` emphasis, in a destination", "[Signing](https://acme.atlassian.net/wiki/spaces/SEC/pages/_900_/x)", href("/pages/_900_/x")],
    ["an id in emphasis, in an href", '<a href="https://acme.atlassian.net/wiki/spaces/SEC/pages/**900**/x">Signing</a>', /<a href="[^"]*pages\/\*\*900\*\*\/x">Signing/],
    ["an id in emphasis, with backslashes", `<img src="${back("https://acme.atlassian.net/wiki/spaces/SEC/pages/**900**/x")}" alt="Signing">`, /pages\\\*\*900\*\*/],
    ["a `/display/` link, its title in emphasis, in a destination", "[Signing](https://acme.atlassian.net/wiki/display/SEC/**Payroll**+key+rotation)", href("/display/SEC/\\*\\*Payroll")],
    ["a `/display/` link to a title holding `_`", "[Signing](https://acme.atlassian.net/wiki/display/SEC/Key_rotation+runbook)", href("/display/SEC/Key_rotation")],
    ["a `/display/` link to a title holding `_`, with backslashes", `<img src="${back("https://acme.atlassian.net/wiki/display/SEC/Key_rotation+runbook")}" alt="Signing">`, /display\\SEC\\Key_rotation/],
    ["a Notion id holding markup, in a destination", "[Signing](https://www.notion.so/0f3a2b4c-**5d6e**-7f80-91a2-b3c4d5e6f708)", href("0f3a2b4c-\\*\\*5d6e\\*\\*")],
  ])("takes a link to it: %s", (_name, text, link) => takes(text, link));

  it.each([
    ["a default port", "See https://acme.atlassian.net:443/wiki/spaces/OLD/overview first."],
    ["dot segments", "See https://acme.atlassian.net/wiki/x/../spaces/OLD/overview first."],
    ["a pageId with a leading zero", "See https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=0900 first."],
    ["the editor's link", "See https://acme.atlassian.net/wiki/spaces/SEC/pages/edit-v2/900 first."],
    ["the editor's link, relative", "See /wiki/spaces/SEC/pages/edit-v2/900 first."],
    ["the editor's link, relative, its slug holding `'`", "See /wiki/spaces/SEC/pages/edit-v2/900/Payroll's-key first."],
    ["an id with a leading zero", "See https://acme.atlassian.net/wiki/spaces/SEC/pages/0900 first."],
    ["a `/display/` link", "See https://acme.atlassian.net/wiki/display/SEC/Payroll+key+rotation first."],
    ["a `/display/` link, its title in emphasis", "See https://acme.atlassian.net/wiki/display/SEC/**Payroll**+key+rotation first."],
    ["a `/display/` link, its space in emphasis", "See https://acme.atlassian.net/wiki/display/**SEC**/Payroll+key+rotation first."],
  ])("takes it written bare, in place: %s", (_name, text) => {
    // As it reads on screen: markup in it renders as markup.
    expect(html(text).replace(/<[^>]*>/g, ""), "commonmark.js shows it").toContain(text.slice(4, -7).replace(/\*\*/g, ""));
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED)).toBe(`See ${RESTRICTED} first.`);
  });

  it("takes a scheme-relative link in place, read as a browser reads it", () => {
    const text = "See [Signing](//acme.atlassian.net/../wiki/spaces/OLD/overview) first.";
    expect(html(text)).toMatch(/<a href="\/\/acme\.atlassian\.net\/\.\.\/wiki\/spaces\/OLD\/overview">Signing<\/a>/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED)).toBe(`See ${RESTRICTED} first.`);
  });

  it("takes a short URL holding parentheses written bare, with its line", () => {
    // Read bare, a URL ends before a `)` after it, and it isn't sure that one is its own: its
    // line goes, as the sweep takes a longer one's.
    for (const text of ["See https://x.io/(a) first.", "See https://x.io/(a). And more."]) expect(redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED)).toBe(RESTRICTED);
  });

  it("takes a stray `](` to an id in emphasis in place", () => {
    const text = `Before.\nSee x](${SEC_PAGE.url.replace("/pages/900", "/pages/**900**")}) now.`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED)).toBe(`Before.\nSee x${RESTRICTED} now.`);
  });

  it("takes a tiny link padded with `A`s, written bare", () => {
    const text = `See https://acme.atlassian.net/wiki/x/${tinyId("900")}AAA first.`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED)).not.toMatch(/x\/hAM/);
  });

  // A mark after a tiny id's last letter, which a view joins to it in a SUB, and a server reads after
  // the letter: a combining grapheme joiner, which shows as nothing (review, round 15: what could
  // name a page read the run with its SUB, `hA`, and the run went unread). (Not a mark the letter
  // composes with, U+0301 after `M`: each view reads `Ḿ`, a known gap.)
  it("takes a root-relative tiny link whose last letter is joined to a mark", () => {
    const text = `See /wiki/x/${tinyId("900")}\u034f now.`;
    expect(new URL(`/wiki/x/${tinyId("900")}\u034f`, "https://w.io/").pathname).toBe("/wiki/x/hAM%CD%8F");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED)).not.toMatch(/x\/hAM/);
  });

  it("takes a tiny link whose last letter is joined to a mark, a no-break space and a `..` after it", () => {
    // The letter, its mark and the space one SUB: the link ends after it, where the next starts, and
    // a server reads `hAM`; or inside it, before the space (review, round 17: read only to the run's
    // end, the `..` took `hAM`). Either holds it alone.
    const text = `See /wiki/x/${tinyId("900")}\u034f\u00a0/../y now.`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED)).not.toMatch(/x\/hAM/);
  });

  it.each([
    ["a short URL that only starts like it", "See https://x.io/(ab) first."],
    ["a `/display/` link to a visible page", `See [Canary](https://acme.atlassian.net/wiki/display/ENG/${ENG_OTHER.title.replace(/ /g, "+")}) first.`],
    ["a `/display/` link to another space's page of that title", "See [it](https://acme.atlassian.net/wiki/display/ENG/Payroll+key+rotation) first."],
    ["a page id ending in its id", "See https://acme.atlassian.net/wiki/spaces/SEC/pages/1900 first."],
    ["a tiny link that only starts like it", `See https://acme.atlassian.net/wiki/x/${tinyId("900")}B first.`],
  ])("leaves %s alone", (_name, text) => {
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED)).toBe(text);
  });
});

// As a repo page's path is read (test/references.test.ts): with every mark gone, since a page shows
// none it pairs, however far apart, and an agent reads past them all. Brackets hid every form here,
// and any mark a tiny link.
describe("redactHiddenLinks: a link cut up by marks", () => {
  const far = "word ".repeat(60);
  const id = "0f3a2b4c5d6e7f8091a2b3c4d5e6f708";
  const plan = mirrorPage("SEC", "901234", "Key [draft] plan", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/SEC/pages/901234/Key" });
  // A tiny id with a `_` of its own, which a mark's can't be told from.
  const under = mirrorPage("SEC", "8457984", "U", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/SEC/pages/8457984/U" });
  const old = mirrorPage("SEC", "55", "Old vault", "x", { acl: "security", url: "https://wiki.acme.example/display/SEC/Old+vault" });
  const notion = mirrorPage("NOT", id, "N", "x", { source: "notion", acl: "security", url: `https://www.notion.so/N-${id}` });
  const hidden = [plan, under, old, notion];
  const tiny = tinyId("901234");
  const LINKS: Record<string, [string, string]> = {
    "a page's URL": ["https://acme.atlassian.net/wiki/spaces/SEC/pages/90", "1234/Key"],
    "a path": ["/wiki/spaces/SEC/pages/90", "1234/Key"],
    "a pageId": ["https://acme.atlassian.net/pages/viewpage.action?pageId=90", "1234"],
    "a URL with a dot segment": ["https://acme.atlassian.net/wiki/spaces/SEC/pages/x/../90", "1234"],
    "a tiny link": [`https://acme.atlassian.net/wiki/x/${tiny.slice(0, 2)}`, tiny.slice(2)],
    "a tiny link with a _ of its own": [`https://acme.atlassian.net/wiki/x/${tinyId("8457984").slice(0, 2)}`, tinyId("8457984").slice(2)],
    "a space and title": ["/display/SEC/Key+[dra", "ft]+plan"],
    "a page's URL without an id": ["https://wiki.acme.example/display/SEC/Old+va", "ult"],
    "a Notion id": [id.slice(0, 9), id.slice(9)],
  };
  const CUTS: Record<string, (a: string, b: string) => string> = {
    "one mark": (a, b) => `${a}**${b}`,
    "a pair far apart": (a, b) => `~~${far}${a}~~${b}`,
    "marks that cross": (a, b) => `*x ${a}**${b}`,
    "a code span": (a, b) => `\`${far}${a}\`${b}`,
    "an escaped mark": (a, b) => `${a}\\*${b}`,
    "a link's text": (a, b) => `[${far}${a}](https://example.com/ok)${b}`,
    "an image's": (a, b) => `![${far}${a}](https://example.com/ok)${b}`,
    "brackets": (a, b) => `${"[a ".repeat(6)}${a}${"]".repeat(6)}${b}`,
    "an escaped bracket": (a, b) => `${a}\\[${b}`,
  };
  it.each(Object.keys(LINKS).flatMap((link) => Object.keys(CUTS).map((cut) => [link, cut] as const)))("%s, by %s", (link, cut) => {
    const [a, b] = LINKS[link]!;
    const text = `Before.\n\n${CUTS[cut]!(a, b)}\n\nAfter.`;
    // In place, or with its line: neither half of it is left.
    const out = redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED);
    expect(out).toMatch(/^Before\.\n\n.*\[restricted page\].*\n\nAfter\.$/);
    for (const half of [a, b]) expect(out).not.toContain(half);
    // Someone who can see those pages sees the line.
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(text);
  });

  it("a tiny link whose id a _ opens, which pairs further off", () => {
    expect(redactMirror(mirrorPage("ENG", "555", "probe", `/wiki/x/__${tiny} ${far}x__`), hidden, RESTRICTED)).toBe(RESTRICTED);
  });

  it("a tiny link whose id is all `_`, or has one, where only the resolved URL names it", () => {
    for (const id of ["248", "57595", "8457984"]) {
      const page = mirrorPage("SEC", id, "U", "x", { acl: "security", url: `https://acme.atlassian.net/wiki/spaces/SEC/pages/${id}/U` });
      for (const text of [`/wiki/x/tmp/../${tinyId(id)}`, `<i title="https://acme.atlassian.net/wiki/x/y/..\n/${tinyId(id)}">`]) {
        expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [page], RESTRICTED), `${id}: ${text}`).not.toContain(`/${tinyId(id)}`);
      }
    }
    // Cut up too, beside its own `_`.
    expect(redactMirror(mirrorPage("ENG", "555", "probe", "/wiki/x/tmp/../AA**_B"), hidden, RESTRICTED)).toBe(RESTRICTED);
  });

  it("a title with brackets: with them or not, in linear time, and no other title for one with nothing else", () => {
    const titled = (title: string) => (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), [mirrorPage("SEC", "901234", title, "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/SEC/pages/901234/K" })], RESTRICTED);
    for (const title of ["[WIP] Key plan", "Key [a] [b]", "[[Key]]", "Key[1][2] plan", "Key [ ] plan"]) {
      for (const shown of [title, title.replace(/[[\]]/g, "")]) expect(titled(title)(`/display/SEC/${shown.trim().replace(/ +/g, "+")}`), `${title}: ${shown}`).not.toContain("Key");
      expect(titled(title)("/display/SEC/Keyring+plan"), title).toBe("/display/SEC/Keyring+plan");
    }
    expect(titled("[]")("/display/SEC/Public+page")).toBe("/display/SEC/Public+page");
    expect(titled("[]")("/display/SEC/ **is** its home")).toBe("/display/SEC/ **is** its home");
    expect(titled("[]")("/display/SEC/[]")).toBe(RESTRICTED);
    // Each bracket optional apart, 24 took seconds (Codex).
    for (const run of ["[".repeat(24), "a[] ".repeat(8), "[] ".repeat(12), "[a".repeat(24)]) {
      const [ms] = bestInTurns(titled(`${run}Secret`), [`/display/SEC/${run.replace(/ /g, "+").repeat(3)}Other`]);
      expect(ms, `${run.slice(0, 8)}…: ${Math.round(ms)} ms`).toBeLessThan(100);
    }
  });

  it("keeps a visible page's link beside them, and marks around other text", () => {
    for (const text of [`see **${ENG_OTHER.url}** and [the ${far}plan](${ENG_OTHER.url})`, `/wiki/x/${tinyId("901235")}, \`pages/[90]\` and pages [1234]`, "/display/SEC/Key+plan **and** `pageId`=[90]1"]) {
      expect(redactMirror(mirrorPage("ENG", "555", "probe", text), hidden, RESTRICTED)).toBe(text);
    }
  });
});

describe("redactHiddenLinks: input size", () => {
  it("reads destinations that never close in linear time", () => {
    // Each `](` read to the end of the text: 64 KB of `(]` took 9 s.
    const N = 64 * 1024;
    const fill = (u: string) => u.repeat(Math.ceil(N / u.length)).slice(0, N);
    const redact = (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED);
    // And spaces before a definition: two adjacent space runs backtracked (2.3 s).
    // And titles that never close after a link to a hidden page: each was read to the end.
    for (const unit of ["(]", "](", "](<", '](x "', " \t", "> ", "](/pages/900 '", "](/pages/900 ("]) {
      // Against the same marks in short paragraphs, where no read can grow with the page. Prose does none of their work,
      // so the limit was its floor, and a slow runner took `(]`, 100 ms here, past it (276 ms, the 0.10.2 release).
      const [hostile, short] = bestInTurns(redact, [fill(unit), fill(`${fill(unit).slice(0, 60)}\n\n`)]);
      expect(hostile, `${JSON.stringify(unit)}: ${Math.round(hostile)} ms against ${Math.round(short)} ms in short paragraphs`).toBeLessThan(Math.max(250, 5 * short));
    }
  });
});

describe("redactHiddenLinks: input size, a page whose URL holds no id", () => {
  it("reads URLs run together in linear time", () => {
    // Each URL inside a run read to the run's end: 64 KB of `https://` took 4.2 s. Against
    // prose of that size, with the same pages hidden (each is about 5–11× here).
    const old = mirrorPage("OLD", "901", "Old rotation", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/OLD/Old+rotation" });
    const N = 64 * 1024;
    const fill = (u: string) => u.repeat(Math.ceil(N / u.length)).slice(0, N);
    const redact = (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, old], RESTRICTED);
    const prose = numbered(fill(`Before a deploy see [the checklist](${ENG_OTHER.url}) first.\n`));
    for (const unit of ["https://", "https://x/(", "https://x/%2"]) {
      const [hostile, benign] = bestInTurns(redact, [fill(unit), prose]);
      expect(hostile, `${JSON.stringify(unit)}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 25 * benign));
    }
  });
});

describe("redactHiddenLinks: input size, a page whose URL holds no id, its host's starts", () => {
  it("reads each start of a hidden page's own host in a run in linear time", () => {
    // Each of its host's starts is read as its URL's (review, round 8), to each end a `..` could
    // climb back from, within what the sweep parses in all. Against prose of that size, within 10×
    // and no floor (each is about 1× here).
    const old = mirrorPage("OLD", "910", "Overview", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/overview" });
    const N = 64 * 1024;
    const fill = (u: string) => u.repeat(Math.ceil(N / u.length)).slice(0, N);
    const redact = (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, old], RESTRICTED);
    const prose = numbered(fill(`Before a deploy see [the checklist](${ENG_OTHER.url}) first.\n`));
    // (`a=//…/../x `: a server's reading of each read from its host, review round 11; `"/a/../b",…`:
    // each run cut at a quote, round 15.)
    // And four of its host's starts in a run, each before each of what may end its URL and a
    // `..`: a reading for each start and each took 40 times prose's time (review, round 17).
    const ends = `"//acme.atlassian.net/../x"'|)}>/../`;
    for (const unit of ['"//acme.atlassian.net/../x",', "//acme.atlassian.net/../x ", "a=//acme.atlassian.net/x/../", "a=//acme.atlassian.net/../x ", '"/a/../b","c/../d",']) {
      const [hostile, benign] = bestInTurns(redact, [fill(unit), prose]);
      expect(hostile, `${JSON.stringify(unit)}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
    }
    // That one within 10× too, below the 13× it was read by runs (review, round 19: read for each
    // start and each end, 40×; about 1× read structurally).
    {
      const [hostile, benign] = bestInTurns(redact, [fill(`${ends.repeat(4)} `), prose]);
      expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
    }
    // And one segment holding a start after each `https:`, no `/` between them: each read to the
    // segment's end took seconds (review, round 10).
    for (const end of ["/..", "acme.atlassian.net/.."]) {
      const text = `${"https:=".repeat(N / 7)}${end}`;
      const [hostile, benign] = bestInTurns(redact, [text, prose]);
      expect(hostile, `${JSON.stringify(text.slice(-30))}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
    }
  });

  it("reads a run of its host's starts no `..` a host stopped, each cut piece twice, in linear time", () => {
    // Each cut piece read from the start in it and again from `own`'s, none here (review of round
    // 20's fix): about 10–19× prose of the same size, within 40× (40 more readings a piece where
    // both run took it past 120×). (The cut readings are gone: each run's candidates are read
    // structurally now, within the same bound.)
    const old = mirrorPage("OLD", "910", "Overview", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/overview" });
    const N = 64 * 1024;
    const fill = (u: string) => u.repeat(Math.ceil(N / u.length)).slice(0, N);
    // Whole URLs, so the run's last is the `..` that climbs to the host, not one cut short.
    const units = (u: string) => u.repeat(Math.floor(N / u.length));
    const redact = (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, old], RESTRICTED);
    const prose = numbered(fill(`Before a deploy see [the checklist](${ENG_OTHER.url}) first.\n`));
    for (const text of [
      `\`[${units('"//acme.atlassian.net/a%2F..%2Fx",')}"b/../../../../c"]\``,
      `\`[${units('"/pages/x","//acme.atlassian.net/a%2F..%2F..%2F..%2F900|b/../c",')}]\``,
    ]) {
      const [hostile, benign] = bestInTurns(redact, [text, prose]);
      expect(hostile, `${JSON.stringify(text.slice(0, 40))}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(40 * benign);
    }
  });
});

describe("hostTests", () => {
  it("reads every token as BARE_HOST and ADDRESS_HOST do", () => {
    // Each string of pieces of what the grammar turns on, up to 14, and each token in it: what the
    // arrays read backwards say against what the patterns say of the token as a string.
    const pieces = ["a.b", "a", "1", "\u001a", ".", "/", ":8", "[1:a]", "..", "[]", "[a.1]", ":", "x", "f", "0", "-", "_", "%", "[", "]", "?", "#", "("];
    // (mulberry32, seeded.)
    let seed = 1;
    const next = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let r = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return ((r ^ (r >>> 14)) >>> 0) / 2 ** 32;
    };
    const wrong: string[] = [];
    const found = { hosts: 0, addresses: 0, ports: 0, brackets: 0 };
    for (let n = 0; n < 6000; n++) {
      // Most of them the shape of a host, so each part of the grammar is reached.
      let t = "";
      const length = Math.floor(next() * 15);
      for (let i = 0; i < length; i++) t += pieces[Math.floor(next() * (next() < 0.7 ? 11 : pieces.length))]!;
      const [bare, both] = [hostTests(t, false), hostTests(t, true)];
      for (let s = 0; s <= t.length; s++) {
        for (let e = s; e <= t.length; e++) {
          const token = t.slice(s, e);
          const isBare = BARE_HOST.test(token);
          const isAddress = ADDRESS_HOST.test(token);
          if (bare(s, e) !== isBare || both(s, e) !== (isBare || isAddress)) wrong.push(`${JSON.stringify(t)} [${s}, ${e}): ${JSON.stringify(token)}`);
          found.hosts += isBare ? 1 : 0;
          found.addresses += isAddress && !isBare ? 1 : 0;
          found.ports += (isBare || isAddress) && /:\d+\/$/.test(token) ? 1 : 0;
          found.brackets += isAddress && token.startsWith("[") ? 1 : 0;
        }
      }
    }
    expect(wrong.slice(0, 5)).toEqual([]);
    // A positive control: the strings hold tokens of each kind.
    for (const [kind, n] of Object.entries(found)) expect(n, kind).toBeGreaterThan(100);
  });
});

describe("redactHiddenLinks: input size, candidate URLs in a run", () => {
  // Its time isn't what it checks, its ratios are: about 2 s alone, it went past the default 20 s at
  // a load of about 55 (2026-12-02). Long work gets its own timeout.
  it("parses a run's candidate URLs in linear time, though no two runs are alike", () => {
    // The sweep parses each candidate URL in a run that could name a hidden page, from a start to an
    // end no other candidate stands for, `65536 + 2 * length` characters in all (each looked at its
    // length and 16, each parsed 64 more, or 128 where it holds a character that isn't ASCII), past
    // which a run goes whole, its candidates not built. No two runs in a unit are alike (each holds its own number), so
    // only the candidates that don't hold it are found and not parsed. Against prose of that size,
    // within 15× (each is about 1–9× here; with no limit, the schemes about 100×).
    const old = mirrorPage("OLD", "910", "Overview", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/overview" });
    const N = 64 * 1024;
    const vary = (unit: (i: number) => string) => {
      let text = "";
      for (let i = 0; text.length < N; i++) text += unit(i);
      return text.slice(0, N);
    };
    const redact = (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, old], RESTRICTED);
    const prose = numbered(vary(() => `Before a deploy see [the checklist](${ENG_OTHER.url}) first.\n`));
    const units: [string, (i: number) => string][] = [
      ["starts after quotes", (i) => `"/"/"/"/"/"/"/${i}/900/.. `],
      ["starts after parentheses", (i) => `(/(/(/(/(/(/(/(/${i}/900/..) `],
      ["schemes", (i) => `"https:${i}"https:"https:"https:"https:"https:"https:/900/.. `],
      ["its host's starts", (i) => `//acme.atlassian.net/${i}|//acme.atlassian.net/|//acme.atlassian.net/|//acme.atlassian.net/../wiki/spaces/OLD/overview `],
      ["closers after an id", (i) => `/pages/${i}/../900${'")'.repeat(28)} `],
      // Each ideographic full stop a host's dot to a parser, so a run that holds one is read.
      ["prose in Japanese", (i) => `デプロイ${i}の前にチェックリストを見てください\u3002次に /wiki/spaces/ENG/pages/x/../${i} を開く\u3002\n`],
      // Each full-width letter a start and an end, in a host the parser maps: each parse about twice
      // as long as an ASCII host's, and charged so.
      ["full-width letters between closers", (i) => `//\uff41cme.atlassian.net/${i}${"\uff41)".repeat(20)}/../wiki/spaces/OLD/overview `],
      ["full-width hosts' starts", (i) => `//\uff41cme.atlassian.net/${i}|//\uff41cme.atlassian.net/|//\uff41cme.atlassian.net/../wiki/spaces/OLD/overview `],
    ];
    for (const [name, unit] of units) {
      const [hostile, benign] = bestInTurns(redact, [vary(unit), prose]);
      expect(hostile, `${name}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(15 * benign);
    }
    // And runs of many schemes: one as long as the text (each a host's start, each read on to where
    // its host ends took 250×: read once, backwards);
    // alike, each read once; and each different in its last segment, so that most of a run's
    // candidates' verdicts are found and not parsed, though each found is still spent.
    const schemes = (k: number, tail: string) => `${'"https:'.repeat(k)}${tail}/900/.. `;
    // And one run of letters each joined to a mark, each a SUB, so each a host's start that no closer
    // opens: each one's token tested whole read the run's host again from it, about 190× (review,
    // round 14: read once, backwards, for any token). With a host's dots and without, and a quote
    // before each (`’`, a SUB that maps to nothing, which a host may follow).
    const oneRun = (unit: string, tail: string) => `See x${unit.repeat(Math.floor((N - 5 - tail.length) / unit.length))}${tail}`;
    for (const [name, text] of [
      ["one run of schemes", schemes(9300, "")],
      ["runs of schemes alike", vary(() => schemes(256, ""))],
      ["runs of schemes, each different last", vary((i) => schemes(256, `/${i}`))],
      ["letters joined to marks", oneRun("a\u034f", "/wiki/spaces/SEC/pages/x/../900 now.")],
      ["letters joined to marks, then a host's dots", oneRun("a\u034f", ".atlassian.net/wiki/spaces/SEC/pages/x/../900 now.")],
      ["a quote before each letter joined to a mark", oneRun("\u2019a\u034f", ".atlassian.net/wiki/spaces/SEC/pages/x/../900 now.")],
      // And an opening bracket before each letter, each a start (review, round 15).
      ["an opening bracket before each letter", oneRun("(a[b{c", "/wiki/spaces/SEC/pages/x/../900 now.")],
      // And a corner bracket before each full-width letter, each a start inside a SUB: one SUB, and one
      // SUB for each pair (review, round 16).
      ["a corner bracket before each full-width letter, in one SUB", oneRun("\u300c\uff41", "/wiki/spaces/SEC/pages/x/../900 now.")],
      ["a corner bracket before each full-width letter, a letter after it", oneRun("\u300c\uff41a", "/wiki/spaces/SEC/pages/x/../900 now.")],
      // And a `(//` before each letter, each a start, and each `(` and `/` an end (review, round 17).
      ["a `(//` before each letter", oneRun("(//a", "/wiki/spaces/SEC/pages/x/../900 now.")],
    ] as const) {
      const [hostile, benign] = bestInTurns(redact, [text.slice(0, N), prose]);
      expect(hostile, `${name}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(15 * benign);
    }
    // And where a hidden page's host is an address, so a run is read where it may hold one (a `/` or a
    // `:`): a pattern that read a host with a dot backtracked on `1.1.1.…` (review, 2026-12-01).
    {
      const at = mirrorPage("OLD", "911", "Overview", "x", { acl: "security", url: "http://10.0.0.1/wiki/OLD/overview" });
      const redactAt = (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, at], RESTRICTED);
      for (const unit of ["1.", "1/", "1:"]) {
        const [hostile, benign] = bestInTurns(redactAt, [vary(() => unit), prose]);
        expect(hostile, `${JSON.stringify(unit)} with an address hidden: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(15 * benign);
      }
      const [hostile, benign] = bestInTurns(redactAt, [vary((i) => `see 10.0.0.${i % 250}/wiki/x${i} and a/b:${i} `), prose]);
      expect(hostile, `paths with an address hidden: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(15 * benign);
    }
    // And runs alike, each with as many spans that name page 900 as fit in what one may spend (host
    // starts each read to each markup end): a run alike yields its spans merged, no more than it's
    // long (review, 2026-12-01: yielded one by one, about 27× at 256 KB, and it grows faster than the
    // text; about 1.6× merged). At 256 KB, against prose of that size.
    {
      const run = `${'"//a'.repeat(44)}/pages/x/../900${"*".repeat(44)} `;
      const size = 256 * 1024;
      const [hostile, benign] = bestInTurns(redact, [run.repeat(Math.ceil(size / run.length)).slice(0, size), prose.repeat(4)]);
      expect(hostile, `runs alike, many spans each: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
    }
    // And one SUB of 256 KB, a corner bracket before each full-width letter: what a parser maps of it,
    // asked whether what was built so far ended in a SUB with `endsWith`, read it whole each time, 84×
    // (review, round 16; about 4× now).
    {
      const size = 256 * 1024;
      const tail = "/wiki/spaces/SEC/pages/x/../900 now.";
      const text = `See x${"\u300c\uff41".repeat(Math.floor((size - 5 - tail.length) / 2))}${tail}`;
      const [hostile, benign] = bestInTurns(redact, [text, prose.repeat(4)]);
      expect(hostile, `one SUB of 256 KB: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(10 * benign);
    }
    // And five thousand pages hidden, in runs each read for what a parser resolves (a `;`): a run's ids
    // are looked up by what it holds, not each sought in it, and a run alike is found before it's read
    // (review, round 13: with 1,000 hidden, each sought and read again, 69× prose; here about 2×, and
    // each sought, about 27× for the runs each different).
    {
      const many = Array.from({ length: 5000 }, (_, i) => mirrorPage("SEC", String(100000 + i), `P${i}`, "x", { acl: "security" }));
      const redactMany = (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), many, RESTRICTED);
      for (const [name, unit] of [["runs alike", () => "a; "], ["runs each different", (i: number) => `a${i};b; `]] as const) {
        const [hostile, benign] = bestInTurns(redactMany, [vary(unit), prose]);
        expect(hostile, `${name}, five thousand pages hidden: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(15 * benign);
      }
    }
    // And one run as long as the text, sixteen of its host's starts at its head and sixteen ends at its
    // tail, each after a `..`: each candidate as long as the run (about 4× here; with the limit
    // counting candidates and not their length, about 300×).
    const long = `${"//acme.atlassian.net/x".repeat(16)}/${"a/".repeat((N - 800) / 2)}${"/..|".repeat(16)}/wiki/spaces/OLD/overview `;
    const [hostile, benign] = bestInTurns(redact, [long, prose]);
    expect(hostile, `one long run: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(15 * benign);
  }, 120_000);
});

describe("redactHiddenLinks: input size, a URL then a run of what may close it", () => {
  it("reads a URL's closing punctuation in linear time", () => {
    // Self-review: read by a pattern anchored at its end, each start in a run of `)` or `"`
    // read to the run's end: 64 KB took seconds. Against prose of that size.
    // And a page whose URL holds no id, so the sweep reads URLs by their letters too.
    const old = mirrorPage("OLD", "901", "Old rotation", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/OLD/Old+rotation" });
    const N = 64 * 1024;
    const redact = (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, old], RESTRICTED);
    const prose = numbered(`Before a deploy see [the checklist](${ENG_OTHER.url}) first.\n`.repeat(N / 64));
    for (const run of ['")', ".,", "]'"]) {
      const [hostile, benign] = bestInTurns(redact, [`See https://x.example/${run.repeat(N / 2)}a`, prose]);
      expect(hostile, `${JSON.stringify(run)}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
    }
    // Self-review, round 3: and runs read by other patterns anchored at the end: a tiny id's
    // `A`s, a URL's slashes (as text and as a destination).
    for (const page of [`See ${"(//a".repeat(N / 4)}/./ now.`, `See https://x.io/${"(".repeat(N / 2)}${")".repeat(N / 2)} now.`, `See https://acme.atlassian.net/wiki/x/${"A".repeat(N)}B now.`, `See https://x.example/${"/".repeat(N)}a now.`, `See https://x.example/display/SEC/${"/".repeat(N)}a now.`, `[x](x${"/".repeat(N)}a)`]) {
      const [hostile, benign] = bestInTurns(redact, [page, prose]);
      expect(hostile, `${JSON.stringify(page.slice(0, 40))}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
    }
    // Self-review, round 2: and an id's leading zeros, read by `0*` then `\d+`, which split a
    // run of zeros every way (32 KB took 3.5 s).
    for (const id of ["0", "00"]) {
      const [hostile, benign] = bestInTurns(redact, [`See https://x.example/pages/${id.repeat(N / id.length)}x now.`, prose]);
      expect(hostile, `${JSON.stringify(id)}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
    }
  });
});

describe("redactHiddenLinks: input size, runs of tags", () => {
  it("reads runs of tags to a hidden page in linear time", () => {
    // Each tag's end read by reading every tag in the 4,000 characters after it: 64 KB of
    // `<img src=/pages/900>` took ~450 ms, against ~10 ms for prose (code review, round 11).
    // Held against the same tags naming a visible page, not prose: they're read the same way,
    // and only a hidden page's tag reaches for its end, so only that work differs. Against
    // prose, CI's runner measured 21× for this code (151 ms against 7 ms, 2026-12-20) where
    // this machine measures 7–14×, and a window read with a regex per tag, 23–35×.
    const N = 128 * 1024;
    const fill = (u: string) => u.repeat(Math.ceil(N / u.length)).slice(0, N);
    const redact = (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE], RESTRICTED);
    // Within 2× of the visible page's (1.0–1.3× here, on Node 25's thread clock and Node 22's
    // wall clock; that regex window, 3.0–4.3×). At 128 KB each takes the best of three turns.
    for (const unit of ["<img src=/pages/900>\n", "<a href=/pages/900>x\n"]) {
      const visible = unit.replace("/pages/900", `/pages/${ENG_OTHER.native_id}`);
      // Read as hidden and as visible: the same, and the two would do the same work.
      expect(redact(fill(unit))).toContain(RESTRICTED);
      expect(redact(fill(visible))).not.toContain(RESTRICTED);
      const [hostile, benign] = bestInTurns(redact, [fill(unit), fill(visible)]);
      expect(hostile, `${JSON.stringify(unit)}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(2 * benign);
    }
  });
});

describe("redactMirror: an iframe's srcdoc", () => {
  // Merge gate, PR 13, round 9: a srcdoc is a document a browser shows in its own right,
  // so the id sweep reads it as one; there an id split by markup shows whole.
  it.each([
    ['<iframe srcdoc="see /wiki/spaces/SEC/pages/9<b></b>00 now"></iframe>'],
    ['<iframe srcdoc="see /wiki/spaces/SEC/pages/9&lt;b&gt;&lt;/b&gt;00 now"></iframe>'],
  ])("redacts a hidden page's id in %s", (text) => {
    expect(redactMirror(mirrorPage("ENG", "557", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(RESTRICTED);
  });

  // Merge gate, PR 13, round 10: a relative link under a `<base href>` at the wiki's space.
  it("redacts a hidden page's link resolved against a base", () => {
    const text = '<base href="https://acme.atlassian.net/wiki/spaces/SEC/">\n\n[x](pages/900)';
    expect(redactMirror(mirrorPage("ENG", "558", "probe", text), [SEC_PAGE], RESTRICTED)).toBe(`<base href="https://acme.atlassian.net/wiki/spaces/SEC/">\n\n${RESTRICTED}`);
  });
});

describe("redactHiddenLinks: a URL a browser resolves to a hidden page", () => {
  // Each names page 900 only once resolved, as a browser resolves a URL: its dot segments
  // (`%2e` a dot), and in an href, `\` a `/`. Read as written, neither the pass in place nor
  // the sweep read the id, and each stayed (2026-11-30).
  const html = (text: string) => new HtmlRenderer().render(new Parser().parse(text));
  const origin = new URL(SEC_PAGE.url).origin;
  const base = SEC_PAGE.url.slice(0, SEC_PAGE.url.indexOf("/pages/900"));
  const page = `${new URL(base).pathname}/pages/900`;
  // Where the link in `text` leads: the href commonmark.js writes, or bare, the URL as written,
  // resolved as a browser resolves it on the wiki.
  const leadsTo = (text: string, written: string) => new URL(/<a href="([^"]*)"/.exec(html(text))?.[1]?.replace(/&amp;/g, "&") ?? written, origin).pathname;
  const notion = mirrorPage("NOT", "0f3a2b4c5d6e7f8091a2b3c4d5e6f708", "Notion keys", "x", { source: "notion", acl: "security", url: "https://www.notion.so/acme/Notion-keys-0f3a2b4c5d6e7f8091a2b3c4d5e6f708" });
  const probe = (text: string) => redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, notion], RESTRICTED);
  const leak = /Tok6|900|hAM|Payroll|0f3a2b4c/;
  const spellings = (href: string) => [`See [Tok6](${href}) now.`, `See <a href="${href}">Tok6</a> now.`, `See <${href}> now.`, `See ${href} now.`];

  it.each([
    ["`..`", `${base}/pages/x/../900`, page],
    ["`.`", `${base}/pages/./900`, page],
    ["`%2e%2e`", `${base}/pages/x/%2e%2e/900`, page],
    ["`.%2E`", `${base}/pages/x/.%2E/900`, page],
    ["`%2e`", `${base}/pages/%2e/900`, page],
    ["`..` in the editor's link", `${base}/pages/edit-v2/x/../900`, page.replace("/900", "/edit-v2/900")],
    // A browser keeps `%2F` in its segment, which a `..` then climbs out of whole.
    ["`..` climbing out of a segment holding `%2F`", `${base}/pages/a%2F..%2F..%2Fb/../900`, page],
    ["`..` in a `/display/` link", `${origin}/wiki/display/SEC/x/../Payroll+key+rotation`, "/wiki/display/SEC/Payroll+key+rotation"],
    // A tiny link too, its id decoded (review, round 1: read by the sweep alone, a `..` before an
    // anchor's `">` wasn't one, nor a segment holding a space).
    ["`..` in a tiny link", `${origin}/wiki/x/y/../${tinyId("900")}`, `/wiki/x/${tinyId("900")}`],
    // Padded past the 16 letters a page id takes: its `A`s are zero bytes.
    ["`%2e%2e` in a tiny link padded with `A`s", `${origin}/wiki/x/y/%2e%2e/${tinyId("900")}${"A".repeat(14)}`, `/wiki/x/${tinyId("900")}${"A".repeat(14)}`],
  ])("takes a link with %s in place, in every spelling", (_name, href, path) => {
    for (const text of spellings(href)) {
      expect(leadsTo(text, href), text).toBe(path);
      expect(probe(text), text).toBe(`See ${RESTRICTED} now.`);
    }
  });

  it.each([
    ["backslashes", `${base}/pages/x\\..\\900`],
    ["a backslash after `..`", `${base}/pages/x/..\\900`],
    ["a backslash after its id", `${base}/pages/900\\Payroll`],
  ])("takes an anchor or a bare URL with %s in place, as a browser reads `\\` in a URL", (_name, href) => {
    for (const text of [`See <a href="${href}">Tok6</a> now.`, `See ${href} now.`]) {
      expect(leadsTo(text, href), text).toMatch(new RegExp(`^${page}/?(?:Payroll)?$`));
      expect(probe(text), text).toBe(`See ${RESTRICTED} now.`);
    }
  });

  it("takes a link whose escapes make its dot segments in place, as CommonMark reads them", () => {
    const text = `See [Tok6](${base}/pages/x/\\.\\./900) now.`;
    expect(leadsTo(text, ""), "commonmark.js writes `..`").toBe(page);
    expect(probe(text)).toBe(`See ${RESTRICTED} now.`);
  });

  it("takes a link a server reads as the page, its `%2F` decoded, in place", () => {
    const href = `${base}/pages/x%2F..%2F900`;
    const text = `See [Tok6](${href}) now.`;
    // A browser keeps one segment; the server decodes it and resolves its `..` (as `slashes`
    // reads a repo page's path).
    const sent = leadsTo(text, href);
    expect(sent).toBe(`${page.replace("/900", "")}/x%2F..%2F900`);
    expect(new URL(decodeURIComponent(sent), origin).pathname).toBe(page);
    expect(probe(text)).toBe(`See ${RESTRICTED} now.`);
  });

  it.each([
    ["root-relative", "/wiki/spaces/SEC/pages/x/../900"],
    ["scheme-relative", "//acme.atlassian.net/wiki/spaces/SEC/pages/x/../900"],
  ])("takes a %s link with `..` in place, and written bare, its line", (_name, href) => {
    for (const text of [`See [Tok6](${href}) now.`, `See <a href="${href}">Tok6</a> now.`, `See ${href} now.`]) expect(leadsTo(text, href), text).toBe(page);
    expect(probe(`See [Tok6](${href}) now.`)).toBe(`See ${RESTRICTED} now.`);
    expect(probe(`See <a href="${href}">Tok6</a> now.`)).toBe(`See ${RESTRICTED} now.`);
    expect(probe(`See ${href} now.`)).not.toMatch(leak);
  });

  it.each([
    // A tiny link relative or encoded, which the pass in place doesn't read as a URL.
    ["a relative tiny link with `..`, bare", `See /wiki/x/y/../${tinyId("900")} now.`, `/wiki/x/y/../${tinyId("900")}`, `/wiki/x/${tinyId("900")}`],
    ["an encoded tiny link with `%2e%2e`, bare", `See https:&#47;&#47;acme.atlassian.net&#47;wiki&#47;x&#47;y&#47;%2e%2e&#47;${tinyId("900")} now.`, `${origin}/wiki/x/y/%2e%2e/${tinyId("900")}`, `/wiki/x/${tinyId("900")}`],
    // Nor a relative `/display/` link written bare, a URL whose `//` is a reference, or a link
    // across a quote's lines.
    ["a relative `/display/` link with `..`, bare", "See /wiki/display/SEC/x/../Payroll+key+rotation now.", "/wiki/display/SEC/x/../Payroll+key+rotation", "/wiki/display/SEC/Payroll+key+rotation"],
    ["an encoded URL with `..`, bare", "See https:&#47;&#47;acme.atlassian.net&#47;wiki&#47;spaces&#47;SEC&#47;pages&#47;x&#47;..&#47;900 now.", `${base}/pages/x/../900`, page],
    ["a link with `..` across a quote's lines", `> See [Tok6](${base}/pages/x/..\n> /900) now.`, `${base}/pages/x/../900`, page],
    // A browser keeps `%2F` in its segment while it resolves `..`: decoded first, the `..`
    // climbed out of `b` alone (found by a fuzz, 2026-11-30).
    ["a scheme-relative URL with `..` climbing out of a segment holding `%2F`, bare", "See //acme.atlassian.net/wiki/spaces/SEC/pages/a%2Fb/%2E%2e/900 now.", "//acme.atlassian.net/wiki/spaces/SEC/pages/a%2Fb/%2E%2e/900", page],
    ["a relative `/display/` link with `..` climbing out of a segment holding `%2F`, bare", "See /wiki/display/SEC/a%2Fb/../Payroll+key+rotation now.", "/wiki/display/SEC/a%2Fb/../Payroll+key+rotation", "/wiki/display/SEC/Payroll+key+rotation"],
    // A `..` at a URL's root stays there: not climbing out of what's before the URL in its run
    // (found by a fuzz: `</../pages/./edit-v2/900>` read as `pages/edit-v2/900`, no `/` before).
    ["a root-relative URL with `..` first, in angle brackets", "See </../pages/./edit-v2/900> now.", "/../pages/./edit-v2/900", "/pages/edit-v2/900"],
    ["a root-relative tiny link with `..` first, in parentheses", `See (/../x/./${tinyId("900")}) now.`, `/../x/./${tinyId("900")}`, `/x/${tinyId("900")}`],
    // Backslashes for its slashes, as a browser reads them: each view reads a `\` as a `/`.
    ["a scheme-relative URL with `\\` for its slashes, bare", "See //acme.atlassian.net\\wiki\\spaces\\SEC\\pages\\x\\..\\900 now.", "//acme.atlassian.net\\wiki\\spaces\\SEC\\pages\\x\\..\\900", page],
    // After a URL no parser reads (its port past 65535), no space between: read from just after the
    // `,`, which ends a URL, as a URL of its own, and from the run's start with its host as written
    // (no parser reads that host), and from just after its port's `:`.
    ["a root-relative link with `..` after a URL whose port no parser reads", "See //acme.atlassian.net:99999/x,/wiki/spaces/SEC/pages/x/../900 now.", "/wiki/spaces/SEC/pages/x/../900", page],
    // After a word and a colon, no space between: from the run's start, a scheme whose path is opaque,
    // where a server's reading takes `%2F` for a `/`; read from just after the `:`, which ends a URL,
    // as a URL of its own (and from just after the `(`, which may open one, and from the run's start
    // with its first segment, `Docs:(`, kept whole).
    ["a root-relative link after a word and a colon, its `..` climbing out of a segment holding `%2F`", "See Docs:(/wiki/spaces/SEC/pages/a%2Fb/../900) now.", "/wiki/spaces/SEC/pages/a%2Fb/../900", page],
    // Nor is a `%3F` a query, a `%23` a fragment, or a `%20` a space, to a browser.
    ["a scheme-relative URL with `..` climbing out of a segment holding `%3F`, bare", "See //acme.atlassian.net/wiki/spaces/SEC/pages/a%3F/../900 now.", "//acme.atlassian.net/wiki/spaces/SEC/pages/a%3F/../900", page],
    ["a scheme-relative URL with `..` climbing out of a segment holding `%23`, bare", "See //acme.atlassian.net/wiki/spaces/SEC/pages/a%23/../900 now.", "//acme.atlassian.net/wiki/spaces/SEC/pages/a%23/../900", page],
    ["a scheme-relative URL with `..` climbing out of a segment holding `%20`, bare", "See //acme.atlassian.net/wiki/spaces/SEC/pages/a%20b/../900 now.", "//acme.atlassian.net/wiki/spaces/SEC/pages/a%20b/../900", page],
  ])("takes %s with its line, as the sweep reads it", (_name, text, href, path) => {
    expect(new URL(href, origin).pathname).toBe(path);
    expect(probe(text)).not.toMatch(leak);
  });

  // A URL whose host no parser reads, its path right after it: read from its host's start, nothing
  // parses, so it's read with its host as written, in front of its path resolved (review, 2026-12-01).
  // (The first is read from just after its port's `:` too, which ends a URL; only the second needs
  // its host as written.)
  it.each([
    ["its port past 65535", "See //acme.atlassian.net:99999/wiki/spaces/SEC/pages/x/../900 now.", "//acme.atlassian.net:99999/wiki/spaces/SEC/pages/x/../900"],
    ["a `%` in its host", "See https://bad%zzhost/wiki/spaces/SEC/pages/x/../900 now.", "https://bad%zzhost/wiki/spaces/SEC/pages/x/../900"],
  ])("takes a URL with `..` after a host no parser reads, with its line: %s", (_name, text, href) => {
    expect(() => new URL(href, origin)).toThrow();
    expect(new URL(href.slice(href.indexOf("/wiki")), origin).pathname).toBe(page);
    expect(probe(text)).not.toMatch(leak);
  });

  it("takes a URL only the sweep reads that a server reads as the page, its `%2F` decoded, with its line", () => {
    const href = "//acme.atlassian.net/wiki/spaces/SEC/pages/x%2F..%2F900";
    const sent = new URL(href, origin).pathname;
    expect(sent).toBe(`${page.replace("/900", "")}/x%2F..%2F900`);
    expect(new URL(decodeURIComponent(sent), origin).pathname).toBe(page);
    expect(probe(`See ${href} now.`)).not.toMatch(leak);
  });

  // The server reads the path the browser sends: resolved first with each `%2F` in its segment
  // (`..%2Fz/..` goes whole), then decoded and resolved again. Decoded first, a `..` climbed out
  // of `900` instead (review, round 1).
  const served = (href: string, against = origin) => new URL(decodeURIComponent(new URL(href, against).pathname), origin).pathname;
  it.each([
    ["written bare, scheme-relative", "See //acme.atlassian.net/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/../Payroll now.", `${page}/Payroll`],
    // A dot segment last in a run, before a space, a `)` or a `"`.
    ["written bare, scheme-relative, a dot segment last", "See //acme.atlassian.net/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/.. now.", `${page}/`],
    ["written bare, relative, in parentheses, a dot segment last", "See (/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..) now.", `${page}/`],
    [`a relative tiny link, written bare in parentheses, a dot segment last`, `See (/wiki/x/y%2F..%2F${tinyId("900")}/..%2Fz/..) now.`, `/wiki/x/${tinyId("900")}/`],
    ["written bare, relative, in quotes, a dot segment last", 'See "/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/.." now.', `${page}/`],
  ])("takes a URL a server reads as the page after a browser resolves it, with its line: %s", (_name, text, path) => {
    const href = (/\]\(([^)]*)\)/.exec(text) ?? /href="([^"]*)"/.exec(text) ?? /See [("]?([^\s)"]+)/.exec(text))![1]!;
    expect(served(href)).toBe(path);
    expect(probe(text)).not.toMatch(leak);
  });

  it.each([
    ["a page id", `${base}/pages/x%2F..%2F900/..%2Fz/..`, `${page}/`],
    ["a tiny link", `${origin}/wiki/x/y%2F..%2F${tinyId("900")}/..%2Fz/..`, `/wiki/x/${tinyId("900")}/`],
  ])("takes a link to %s whose last segment is `..` in place, read whole: no sentence's `.`", (_name, href, path) => {
    expect(served(href)).toBe(path);
    for (const text of [`See [Tok6](${href}) now.`, `See <a href="${href}">Tok6</a> now.`]) expect(probe(text), text).toBe(`See ${RESTRICTED} now.`);
  });

  it("takes an anchor to a tiny link whose `..` climbs out of a segment holding a space in place", () => {
    const href = `${origin}/wiki/x/y z/../${tinyId("900")}`;
    expect(new URL(href).pathname).toBe(`/wiki/x/${tinyId("900")}`);
    expect(probe(`See <a href="${href}">Tok6</a> now.`)).toBe(`See ${RESTRICTED} now.`);
  });

  // As `slashes` reads a repo page's path: `%2F` decoded, then normalized, `//` merged (review,
  // round 2). And a `%3F` or `%23` decoded is in the path, no query, nor is a byte not UTF-8
  // the end of what's decoded.
  const normalized = (href: string) => posix.normalize(new URL(href, origin).pathname.replace(/%2F/gi, "/"));
  it.each([
    ["an empty segment merged", `${base}/pages/x%2F%2F..%2F900`],
    ["an empty segment written, then an encoded `..`", `${base}/pages/x//..%2F900`],
    ["a `%3F` beside a `%2F`", `${base}/pages/a%3F%2F..%2F900`],
    ["a `%23` beside a `%2F`", `${base}/pages/a%23%2F..%2F900`],
    ["a byte not UTF-8 beside a `%2F`", `${base}/pages/x%FF%2F..%2F900`],
  ])("takes a link a server reads as the page in place: %s", (_name, href) => {
    expect(normalized(href)).toBe(page);
    for (const text of [`See [Tok6](${href}) now.`, `See <a href="${href}">Tok6</a> now.`]) expect(probe(text), text).toBe(`See ${RESTRICTED} now.`);
  });

  it.each([
    ["an empty segment merged", "//acme.atlassian.net/wiki/spaces/SEC/pages/x%2F%2F..%2F900"],
    // A server merges `//` with no `%2F` or `..` about it, and a run of them, which isn't a host.
    ["an empty segment, written", "//acme.atlassian.net/wiki/spaces/SEC/pages//900"],
    ["empty segments, written", "//acme.atlassian.net/wiki/spaces/SEC/pages/////900"],
    // A `//` in a path starts no host, for a browser either: a `..` after it climbs (review, round 3).
    ["a `..` after empty segments", "//acme.atlassian.net/wiki/spaces/SEC/pages///x/../900"],
    ["a `..` after empty segments, root-relative", "/wiki/spaces/SEC/pages///x/../900"],
    ["a `..` after empty segments in a tiny link", `/wiki/x///y/../${tinyId("900")}`],
    ["a `..` after empty segments in a `/display/` link", "/wiki/display/SEC///x/../Payroll+key+rotation"],
    // Nor after any other character a path holds: a sub-delim, `:` or `@` (review, round 5).
    ["a `..` after empty segments after a `=`", "//acme.atlassian.net/wiki/spaces/SEC/pages/a=//../../900"],
    ["a `..` after empty segments after a `=`, root-relative", "/wiki/spaces/SEC/pages/a=//../../900"],
    ["a `..` after empty segments after a `(` in a tiny link", `/wiki/x/a(//../../${tinyId("900")}`],
    ["a `..` after empty segments after a `'` in a `/display/` link", "/wiki/display/SEC/a'//../../Payroll+key+rotation"],
    ["a `..` after empty segments after a `:`", "/wiki/spaces/SEC/pages/a/https://x/../../../../900"],
    // A `..` that a host starts in, after a scheme and one slash, climbs out of the scheme's segment
    // read with no hosts (found by a fuzz: the readings without hosts were skipped there).
    ["a `..` after `https:/`", "//acme.atlassian.net/wiki/spaces/SEC/pages/https:/.%2e/900"],
    ["a `..` after `https:/`, root-relative", "/wiki/spaces/SEC/pages/https:/../900"],
    ["a `%3F` beside a `%2F`", "//acme.atlassian.net/wiki/spaces/SEC/pages/a%3F%2F..%2F900"],
    ["a `%23` beside a `%2F`", "//acme.atlassian.net/wiki/spaces/SEC/pages/a%23%2F..%2F900"],
  ])("takes a URL only the sweep reads that a server reads as the page, with its line: %s", (_name, href) => {
    expect([page, `/wiki/x/${tinyId("900")}`, "/wiki/display/SEC/Payroll+key+rotation"]).toContain(normalized(href));
    expect(probe(`See ${href} now.`)).not.toMatch(leak);
  });

  it("takes a `/display/` link in a space `X` in place: no tiny link's `/x/`", () => {
    const x = mirrorPage("X", "905", "Payroll", "x", { acl: "security" });
    const text = `See [Tok6](${origin}/wiki/display/X/Payroll) now.`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [x], RESTRICTED)).toBe(`See ${RESTRICTED} now.`);
  });

  // A last `..` read both ways, as the pass in place reads it: a segment of its own (`..)` ends
  // no URL a browser reads, and main's sweep read it so), and a dot segment (review, round 4).
  it.each([
    ["ids, in parentheses", "See (/wiki/spaces/SEC/pages/x/../900/..) now.", "/wiki/spaces/SEC/pages/x/../900/..)"],
    // A browser reads this one as `/pages/`: the row holds the last `..` read as a segment of its
    // own, as main read it, which over-redacts.
    ["ids, bare", "See /wiki/spaces/SEC/pages/x/../900/.. now.", "/wiki/spaces/SEC/pages/x/../900/"],
  ])("takes a URL only the sweep reads whose last `..` is read both ways: %s", (_name, text, href) => {
    expect(new URL(href, origin).pathname.startsWith(`${page}/`)).toBe(true);
    expect(probe(text)).not.toMatch(leak);
  });

  it("sweeps a page whose URL holds no id by its URL, its own host holding a `..` and a `//` after it none", () => {
    // A browser stays at the root, and `a=`, the empty segment and two `..` cancel: read with
    // every `//` a host or none, it stayed (review, round 6).
    const overview = mirrorPage("OLD", "910", "Overview", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/overview" });
    const href = "//acme.atlassian.net/../wiki/spaces/OLD/a=//../../overview";
    expect(new URL(href, origin).pathname).toBe("/wiki/spaces/OLD/overview");
    for (const text of [`See ${href} now.`, `See ${href.replace(/\//g, "&#47;")} now.`]) {
      expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED), text).not.toMatch(/overview/);
    }
  });

  it("sweeps a page whose URL holds no id by its URL, written scheme-relative with three slashes", () => {
    // A browser skips every slash before a host: read past two, the host was empty, and the
    // first `..` climbed out of the real one (review, round 7).
    const overview = mirrorPage("OLD", "910", "Overview", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/overview" });
    const href = "///acme.atlassian.net/../sub/../wiki/spaces/OLD/overview";
    expect(new URL(href, "https://w.io/").href).toBe(overview.url);
    for (const text of [`See ${href} now.`, `See ${href.replace(/\//g, "&#47;")} now.`, `See (${href}) now.`]) {
      expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED), text).not.toMatch(/overview/);
    }
  });

  it("takes a URL with `..` in a table's row written without spaces, past a `?` before it", () => {
    // Its run's path was cut at the first `?`, which was the text's before the URL (review, round 7).
    const href = "//acme.atlassian.net/wiki/spaces/SEC/pages/x/../900";
    expect(new URL(href, origin).pathname).toBe(page);
    expect(probe(`| Q | A |\n|---|---|\n|Q?|${href}|`)).not.toMatch(leak);
    expect(probe(`See |Q?|${href}| now.`)).not.toMatch(leak);
  });

  // Review, round 8: a `?` before the URL in its run still cut the URL's path where a `/` came
  // before the `?`, and so did another URL's query.
  it.each([
    ["a table's row, a `/` before the `?`", "See |Q/A?|//acme.atlassian.net/wiki/spaces/SEC/pages/x/../900| now."],
    ["two URLs in a code line, the first with a query", '`["https://example.com/?a=1","//acme.atlassian.net/wiki/spaces/SEC/pages/x/../900"]`'],
    ["a URL in another's query", "See https://example.com/login?next=//acme.atlassian.net/wiki/spaces/SEC/pages/x/../900 now."],
    ["a URL in another's fragment", "See https://example.com/#//acme.atlassian.net/wiki/spaces/SEC/pages/x/../900 now."],
    // A root-relative one too, which starts no host: read from the run's start, it's in the first's
    // query, so it's read from just after the `"` before it, a closer (review, round 14: these two
    // don't need the start after a `?`, which the rows after them do).
    ["a root-relative URL in a code line, the first with a query", '`["https://example.com/?a=1","/wiki/spaces/SEC/pages/x/../900"]`'],
    // And ones with no leading `/`: in a code line, read from just after the `"` before it; in
    // another's query or fragment, from just after the `?` or `#` (review, 2026-12-01: no start was
    // in a query, where the readings by run had started one).
    ["a relative URL in a code line, the first with a query", '`["https://example.com/?a=1","wiki/spaces/SEC/pages/x/../900"]`'],
    ["a relative URL in another's query", "See https://example.com/login?next=wiki/spaces/SEC/pages/x/../900 now."],
    ["a relative URL in another's fragment", "See https://example.com/#wiki/spaces/SEC/pages/x/../900 now."],
    // Read from just after a `?` or `#`, never from on one: all query, its path is `/`, and it stood
    // for the start after it (review, 2026-12-01).
    ["a relative URL after `#?`", "See https://example.com/#?next=wiki/spaces/SEC/pages/x/../900 now."],
    ["a relative URL after `??`", "See https://example.com/login??next=wiki/spaces/SEC/pages/x/../900 now."],
    ["a relative URL in a query that starts its run", "See ?next=wiki/spaces/SEC/pages/x/../900 now."],
    // And to the `&` that ends a query's value, before another value's `..` (review, 2026-12-01).
    ["a relative URL in another's query, before another value", "See https://example.com/login?next=wiki/spaces/SEC/pages/x/../900&back=../../x now."],
  ])("takes a URL with `..` past another's query in its run: %s", (_name, text) => {
    expect(new URL("//acme.atlassian.net/wiki/spaces/SEC/pages/x/../900", origin).pathname).toBe(page);
    expect(probe(text)).not.toMatch(leak);
  });

  // Review, round 8: read with only the run's first host a host, the first was an earlier URL's.
  const overview = mirrorPage("OLD", "910", "Overview", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/overview" });
  const climbing = "//acme.atlassian.net/../wiki/spaces/OLD/a=//../../overview";
  it.each([
    ["after another URL in a code line", `\`["https://example.com","${climbing}"]\``],
    ["after another URL on its host", `\`["//acme.atlassian.net/x","${climbing}"]\``],
    ["after another URL, each after a `=`", `See y=//example.com,x=${climbing} now.`],
    // A server reads `a/b///host` as empty segments, and a reader the URL from `//host` (found by a fuzz).
    ["after a path's `/`", `See a/b/${climbing} now.`],
    // And with no `//` read as a host, so only the reading from that start reads it, a `..` past
    // the root's keeping the URL's letters from naming the page as written.
    ["after a path's `/`, its only `//`", "See a/b///acme.atlassian.net/../x/../wiki/spaces/OLD/overview now."],
    ["after a path's `/`, its only `//`, in a code span", "`a/b///acme.atlassian.net/../x/../wiki/spaces/OLD/overview`"],
    // Written so, the pass in place reads none of it.
    ["after a path's `/`, its only `//`, as character references", "See a&#47;b&#47;&#47;&#47;acme.atlassian.net&#47;..&#47;x&#47;..&#47;wiki&#47;spaces&#47;OLD&#47;overview now."],
    // Each of its host's starts is read, however many (the readings by run read four at most, and
    // took a run with more whole).
    ["after three URLs on its host, each holding a `..`", `\`[${'"//acme.atlassian.net/../x",'.repeat(3)}"${climbing}"]\``],
    ["after four URLs on its host, each holding a `..`", `\`[${'"//acme.atlassian.net/../x",'.repeat(4)}"${climbing}"]\``],
    // Read on past them for one past a `/` (review, round 12: a fifth hid it, and the run was
    // neither read nor closed).
    ["past a `/`, after five URLs on its host", `\`[${'"//acme.atlassian.net/x",'.repeat(5)}"a/b///acme.atlassian.net/../x/../wiki/spaces/OLD/overview"]\``],
    // Read to where a reader's URL ends too: to the run's end, a later URL's `..` climbed back
    // into it (review, round 12).
    ["before another URL whose `..` climb past its root", `\`["${climbing}","//example.org/../../../.."]\``],
    ["before another URL whose `..` climb past its root, in single quotes", `\`['${climbing}','//example.org/../../../..']\``],
    ["before another URL after a `|`", `See |${climbing}|//example.org/../../../..| now.`],
    // Two of its host's starts before a closer (review, round 18: cut there, the piece read only its first).
    ["second of two in a piece, before another URL after a `|`", `See y=//acme.atlassian.net/a,x=${climbing}|//example.org/../../../..| now.`],
    // Whether a host stopped a `..` or not (review, round 13: read only where one had).
    ["unstopped, before a relative URL with a `..`", '`["//acme.atlassian.net/wiki/spaces/OLD/drafts/../overview","docs/../index.md"]`'],
    ["unstopped, before a relative URL with a `..`, in single quotes", "`['//acme.atlassian.net/wiki/spaces/OLD/drafts/../overview','docs/../index.md']`"],
    ["unstopped, before a relative URL with a `..`, after a `|`", "See |//acme.atlassian.net/wiki/spaces/OLD/drafts/../overview|docs/../index.md| now."],
    // Its own path holding one of what ends a URL another quote's (review, round 14).
    ["unstopped, its path holding an apostrophe, before a relative URL with a `..`", '`["//acme.atlassian.net/wiki/spaces/OLD/Bob\'s/../overview","docs/../index.md"]`'],
    ["unstopped, its path holding an apostrophe, after a `|`", "See |//acme.atlassian.net/wiki/spaces/OLD/Bob's/../overview|docs/../index.md| now."],
    ["unstopped, its path holding a quote, in single quotes", "`['//acme.atlassian.net/wiki/spaces/OLD/a\"b/../overview','docs/../index.md']`"],
    // Its URL in parentheses (review, round 16).
    ["unstopped, in parentheses, before a relative URL with a `..`", "See (//acme.atlassian.net/wiki/spaces/OLD/drafts/../overview)(docs/../index.md) now."],
    // Its host's start second in a segment, a quote between: read to the end of the first's
    // (review, round 15).
    ["unstopped, its host's start after another's in a segment", '`["https://example.com","https:acme.atlassian.net/wiki/spaces/OLD/drafts/../overview","docs/../index.md"]`'],
    // And after four URLs on its host (past four starts, the readings by run read from none).
    ["unstopped, after four URLs on its host, before a relative URL with a `..`", `\`[${'"//acme.atlassian.net/x",'.repeat(4)}"//acme.atlassian.net/wiki/spaces/OLD/drafts/../overview","docs/../index.md"]\``],
  ])("sweeps a page whose URL holds no id by its URL, its own host holding a `..`, %s", (_name, text) => {
    expect(new URL(climbing, origin).href).toBe(overview.url);
    expect(new URL("//acme.atlassian.net/wiki/spaces/OLD/drafts/../overview", origin).href).toBe(overview.url);
    for (const seg of ["Bob's", 'a"b']) expect(new URL(`//acme.atlassian.net/wiki/spaces/OLD/${seg}/../overview`, origin).href).toBe(overview.url);
    expect(new URL("https:acme.atlassian.net/wiki/spaces/OLD/drafts/../overview").href).toBe(overview.url);
    expect(new URL("//acme.atlassian.net/../x/../wiki/spaces/OLD/overview", origin).href).toBe(overview.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED), text).not.toMatch(/overview/);
  });

  it("sweeps a page whose URL holds no id by its URL, a `//` in its path a `..` climbs out of", () => {
    // Read with each `//` a host, `(//x` was one, which stopped each `..`; read with none, the
    // page's URL is there. Only those `..` say so: no dot segment starts a host.
    const href = "//acme.atlassian.net/wiki/spaces/OLD/a(//x/../../../overview";
    expect(new URL(href, origin).href).toBe(overview.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", `See ${href} now.`), [overview], RESTRICTED)).not.toMatch(/overview/);
  });

  it("sweeps a page whose URL holds no id by its URL, read from its host's start where a server reads it", () => {
    // The server's reading of the URL read from its host's start, after the browser's dropped a
    // `..` before it in the run: the host where it stands in what that left.
    const href = "//acme.atlassian.net/a%2F..%2F..%2Fwiki/spaces/OLD/b=//../../overview";
    expect(new URL(href, origin).host).toBe("acme.atlassian.net");
    expect(served(href)).toBe("/wiki/spaces/OLD/overview");
    const text = `\`["https://example.com/${"a".repeat(60)}/../b","${href}"]\``;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED)).not.toMatch(/overview/);
  });

  // Its dot segments only a server reads, and a later URL's `..` taking its path to its host, so
  // no `..` a browser reads in the run reaches a host (review, round 20).
  const toItsHost = "//acme.atlassian.net/a%2F..%2F..%2Fwiki/spaces/OLD/overview";
  it.each([
    ["in double quotes", `\`["${toItsHost}","b/../../../../c"]\``],
    ["in single quotes", `\`['${toItsHost}','b/../../../../c']\``],
    ["after a `|`", `See |${toItsHost}|b/../../../../c| now.`],
    // Its own start the sixth: each found is read.
    ["after five URLs on its host", `\`[${'"//acme.atlassian.net/x",'.repeat(5)}"${toItsHost}","b/../../../../c"]\``],
  ])("sweeps a page whose URL holds no id by its URL, a later URL's `..` taking it to its host before a server reads it, %s", (_name, text) => {
    expect(new URL(toItsHost, origin).host).toBe("acme.atlassian.net");
    expect(served(toItsHost)).toBe("/wiki/spaces/OLD/overview");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED), text).not.toMatch(/overview/);
  });

  // And a piece holding such a start is still read with no hosts too: from the run's start, the
  // server's `..` climb out of the host and the URL before it, `["/pages/x","/acme…/a/../../../900`
  // read as `["/pages/900` (review of round 20: read only from the start, it went unnamed).
  it.each([
    ["cut at a `|`", '`["/pages/x","//acme.atlassian.net/a%2F..%2F..%2F..%2F900|b/../c"]`'],
    ["cut at an apostrophe", "`[\"/pages/x\",\"//acme.atlassian.net/a%2F..%2F..%2F..%2F900','b/../c\"]`"],
    ["its space's path before it", '`["/wiki/spaces/SEC/pages/x","//acme.atlassian.net/a%2F..%2F..%2F..%2F900|b/../c"]`'],
  ])("sweeps a name by id a server reads across a hidden page's host start in a cut piece, %s", (_name, text) => {
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, overview], RESTRICTED), text).not.toMatch(leak);
  });

  // A name by id, a tiny link's or a `/display/` link's, before another URL whose `..` climbs back
  // into it: no reading but each read to the run's end (review, round 15).
  it.each([
    ["an id", '`["/wiki/spaces/SEC/pages/x/../900","docs/../index.md"]`', "/wiki/spaces/SEC/pages/x/../900"],
    ["an id, in single quotes", "`['/wiki/spaces/SEC/pages/x/../900','docs/../index.md']`", "/wiki/spaces/SEC/pages/x/../900"],
    ["an id, after a `|`", "See |/wiki/spaces/SEC/pages/x/../900|docs/../index.md| now.", "/wiki/spaces/SEC/pages/x/../900"],
    ["a tiny link", `\`["/wiki/x/y/../${tinyId("900")}","docs/../index.md"]\``, `/wiki/x/y/../${tinyId("900")}`],
    ["a `/display/` link", '`["/wiki/display/SEC/x/../Payroll+key+rotation","docs/../index.md"]`', "/wiki/display/SEC/x/../Payroll+key+rotation"],
    // Or a closing bracket (review, round 16).
    ["an id, in parentheses", "See (/wiki/spaces/SEC/pages/x/../900)(docs/../index.md) now.", "/wiki/spaces/SEC/pages/x/../900"],
    ["an id, in braces", "See {/wiki/spaces/SEC/pages/x/../900}{docs/../index.md} now.", "/wiki/spaces/SEC/pages/x/../900"],
    ["an id, in angle brackets", "`</wiki/spaces/SEC/pages/x/../900><docs/../index.md>`", "/wiki/spaces/SEC/pages/x/../900"],
  ])("takes %s before another URL in its run whose `..` climbs back into it", (_name, text, href) => {
    expect([page, `/wiki/x/${tinyId("900")}`, "/wiki/display/SEC/Payroll+key+rotation"]).toContain(new URL(href, origin).pathname);
    expect(probe(text)).not.toMatch(leak);
  });

  // A URL that holds its own closer before its `..` (`Foo_(bar)`, `Bob''s`, `a""b`), then another
  // in its run whose `..` climbs back into it: cut at its own closer, its `..` started a piece of its
  // own, and read whole, it took the later `..` (a known gap of the readings by run, 2026-12-01).
  it.each([
    ["an id, in parentheses", "See (/wiki/spaces/SEC/pages/Foo_(bar)/../900)(docs/../index.md) now.", "/wiki/spaces/SEC/pages/Foo_(bar)/../900"],
    ["an id, in single quotes, a doubled apostrophe", "`['/wiki/spaces/SEC/pages/Bob''s/../900','docs/../index.md']`", "/wiki/spaces/SEC/pages/Bob''s/../900"],
    ["its URL, in parentheses", "See (//acme.atlassian.net/wiki/spaces/OLD/Foo_(bar)/../overview)(docs/../index.md) now.", "//acme.atlassian.net/wiki/spaces/OLD/Foo_(bar)/../overview"],
    ["its URL, in single quotes, a doubled apostrophe", "`['//acme.atlassian.net/wiki/spaces/OLD/Bob''s/../overview','docs/../index.md']`", "//acme.atlassian.net/wiki/spaces/OLD/Bob''s/../overview"],
    ["its URL, in quotes, a doubled quote", '`["//acme.atlassian.net/wiki/spaces/OLD/a""b/../overview","docs/../index.md"]`', '//acme.atlassian.net/wiki/spaces/OLD/a""b/../overview'],
  ])("takes a URL holding its own closer before its `..`, then another whose `..` climbs back into it: %s", (_name, text, href) => {
    expect([page, "/wiki/spaces/OLD/overview"]).toContain(new URL(href, origin).pathname);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, overview], RESTRICTED)).not.toMatch(/900|overview/);
  });

  // A character that isn't ASCII between two URLs, no space: one a reader ends at, which the views
  // read as SUB (review, 2026-12-01: read as part of the URL, the second's `..` climbed out of `900`).
  it.each([
    ["a no-break space", "See /wiki/spaces/SEC/pages/x/../900\u00a0/../x now."],
    ["an ideographic comma", "See /wiki/spaces/SEC/pages/x/../900\u3001/../x now."],
    ["corner brackets", "\u300c/wiki/spaces/SEC/pages/x/../900\u300d\u3068\u300c/../x\u300d"],
  ])("takes a URL only the sweep reads before a character that isn't ASCII and another URL's `..`: %s", (_name, text) => {
    expect(new URL("/wiki/spaces/SEC/pages/x/../900", origin).pathname).toBe(page);
    expect(probe(text)).not.toMatch(leak);
  });

  // A `..` right before what ends its URL mid-run, with no dot segment after it in its run: read to
  // the run's end, it was a segment of its own (`..|A|`), and the page stayed (a known gap of the
  // readings by run; then found by a fuzz with a sentence's `.` before the closer).
  it.each([
    ["an id, before a table's `|` and a cell", "See /wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..|A| now."],
    ["an id, before an apostrophe", "See /wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..'A' now."],
    ["an id, before a `)`", "See /wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..)A) now."],
    ["an id, in parentheses, text after them", "See (/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..)A now."],
    ["an id, in a code span", "`/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..|A|`"],
    ["an id, before a sentence's `.` and a `|`", "See /wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/...|A| now."],
    ["its URL, before a `|`", "See //acme.atlassian.net/wiki/spaces/OLD/x%2F..%2Foverview/..%2Fz/..|A| now."],
  ])("takes a URL only the sweep reads whose last `..` ends it mid-run, as a server reads it: %s", (_name, text) => {
    expect(served("/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..")).toBe(`${page}/`);
    expect(served("//acme.atlassian.net/wiki/spaces/OLD/x%2F..%2Foverview/..%2Fz/..")).toBe("/wiki/spaces/OLD/overview/");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, overview], RESTRICTED)).not.toMatch(/900|overview/);
  });

  // A URL right before another's start, no closer between, the other's `..` climbing back into it
  // when read as one: it ends where the other starts (review, round 17: #126 read a host after each
  // `(//`; read on to the run's end only, this left the line).
  it.each([
    ["by id, before `(//`", "See /wiki/spaces/SEC/pages/x/../900(//example.com/../../../a) now.", "/wiki/spaces/SEC/pages/x/../900"],
    ["by id, before `[//`", "See /wiki/spaces/SEC/pages/x/../900[//example.com/../../../a] now.", "/wiki/spaces/SEC/pages/x/../900"],
    ["by id, before `{//`", "See /wiki/spaces/SEC/pages/x/../900{//example.com/../../../a} now.", "/wiki/spaces/SEC/pages/x/../900"],
    ["by id, before `=//`", "See /wiki/spaces/SEC/pages/x/../900=//example.com/../../../a now.", "/wiki/spaces/SEC/pages/x/../900"],
    ["by id, before `(` and a host written without a scheme", "See /wiki/spaces/SEC/pages/x/../900(example.com/../../../a) now.", "/wiki/spaces/SEC/pages/x/../900"],
    ["by its URL, before `(//`", "See //acme.atlassian.net/wiki/spaces/OLD/x/../overview(//example.com/../../../a) now.", "//acme.atlassian.net/wiki/spaces/OLD/x/../overview"],
    ["by its URL, before `=//`", "See //acme.atlassian.net/wiki/spaces/OLD/x/../overview=//example.com/../../../a now.", "//acme.atlassian.net/wiki/spaces/OLD/x/../overview"],
    // Its last segment a `..`, so it ends before the punctuation, not at the other's start, and a
    // segment before its page's that only a server's reading takes out (found by the fuzz with these
    // shapes: ended at the `//`, its last segment was `..=`).
    ["by id, its last segment `..`, before `(//`", "See /wiki/spaces/SEC/pages/a%2F../900/..%2Fz/..(//example.com/../../../a) now.", "/wiki/spaces/SEC/pages/a%2F../900/..%2Fz/.."],
    ["by its URL, its last segment `..`, before `=//`", "See //acme.atlassian.net/wiki/spaces/OLD/a%2F../overview/..%2Fz/..=//x/../../.. now.", "//acme.atlassian.net/wiki/spaces/OLD/a%2F../overview/..%2Fz/.."],
    ["by its URL, its last segment `..`, before `{//`", "See //acme.atlassian.net/wiki/spaces/OLD/a%2F../overview/..%2Fz/..{//x/../../..} now.", "//acme.atlassian.net/wiki/spaces/OLD/a%2F../overview/..%2Fz/.."],
  ])("takes a URL that ends where another starts, the other's `..` after it: %s", (_name, text, href) => {
    // Its own URL names the page, as a server reads it; read on into the other's, it doesn't.
    expect(text).toContain(href);
    expect(served(href).replace(/\/$/, "")).toMatch(/^\/wiki\/spaces\/(?:SEC\/pages\/900|OLD\/overview)$/);
    expect(served(text.slice(4, -5)).replace(/\/$/, "")).not.toMatch(/^\/wiki\/spaces\/(?:SEC\/pages\/900|OLD\/overview)$/);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, overview], RESTRICTED)).not.toMatch(/900|overview/);
  });

  // Each run holds the page's letters in order, so it's read (`could`), with an `x` between two of them
  // that no `..` takes, so it names none (review, round 16: without them, none was read).
  it("leaves a run with four starts of a hidden page's host, each with a `..` after it, naming none", () => {
    // Each read, none goes whole: a run goes whole only past what the sweep parses in all (review,
    // round 11: a cap was held only against leaks).
    const text = `\`[${'"//acme.atlassian.net/../a",'.repeat(4)}"wiki/spaces/OLD/x/overview"]\``;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED)).toBe(text);
  });

  it("leaves a run with many starts of another host, each with a `..` after it", () => {
    // Another host's starts, however many, name no hidden page.
    const text = `\`[${'"//example.com/../a",'.repeat(5)}"acme.atlassian.net/wiki/spaces/OLD/x/overview"]\``;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED)).toBe(text);
  });

  it("leaves a run with many starts of a hidden page's host but no dot segment after them", () => {
    // Read from each start to each end, none names the page: the one `..` stays at its host's root,
    // and the rest hold none.
    const text = `\`["//acme.atlassian.net/../wiki/spaces/ENG/pages/102",${'"//acme.atlassian.net/wiki/a",'.repeat(5)}"x/spaces/OLD/x/overview"]\``;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED)).toBe(text);
  });

  it("sweeps a page at an address by its URL, written without a scheme with an empty port, after a path's `/`", () => {
    // A parser reads an empty port as none (review, round 16: an address's start needed a digit).
    const at = mirrorPage("OLD", "911", "Overview", "x", { acl: "security", url: "http://10.0.0.1/wiki/OLD/overview" });
    expect(new URL("http://10.0.0.1:/../x/../wiki/OLD/overview").href).toBe(at.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", "See a/b/10.0.0.1:/../x/../wiki/OLD/overview now."), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  // An address after a full stop that isn't ASCII, which a parser maps to a dot: a run is read for it
  // by the address as the view holds it (review, round 18: read as mapped, the stop was a dot before
  // the address, and no address was read).
  it.each([
    ["one number, after an ideographic full stop", "See x\u3002167772161/wiki/OLD/overview now.", "//167772161/wiki/OLD/overview"],
    ["one number, in Japanese prose", "\u65e7\u30a6\u30a3\u30ad\u306f\u3002167772161/wiki/OLD/overview \u3067\u3059\u3002", "//167772161/wiki/OLD/overview"],
    ["in hex, after a full-width full stop", "See x\uff0e0xa.0.0.1/wiki/OLD/overview now.", "//0xa.0.0.1/wiki/OLD/overview"],
    ["short, after a half-width full stop", "See x\uff6110.1/wiki/OLD/overview now.", "//10.1/wiki/OLD/overview"],
    // Its digits full-width, in the SUB with the stop: read from just after the stop, inside the SUB
    // (review, round 21: mapped, the stop was a dot, and no start fell after it).
    ["one number full-width, after an ideographic full stop", "See x\u3002\uff11\uff16\uff17\uff17\uff17\uff12\uff11\uff16\uff11/wiki/OLD/overview now.", "//\uff11\uff16\uff17\uff17\uff17\uff12\uff11\uff16\uff11/wiki/OLD/overview"],
    ["one number full-width, after a full-width full stop", "See x\uff0e\uff11\uff16\uff17\uff17\uff17\uff12\uff11\uff16\uff11/wiki/OLD/overview now.", "//\uff11\uff16\uff17\uff17\uff17\uff12\uff11\uff16\uff11/wiki/OLD/overview"],
    ["one number full-width, in Japanese prose", "\u65e7\u30a6\u30a3\u30ad\u306f\u9589\u9396\u3002\uff11\uff16\uff17\uff17\uff17\uff12\uff11\uff16\uff11/wiki/OLD/overview \u3067\u3059\u3002", "//\uff11\uff16\uff17\uff17\uff17\uff12\uff11\uff16\uff11/wiki/OLD/overview"],
  ])("sweeps a page at an address by its URL after a full stop that isn't ASCII: %s", (_name, text, href) => {
    const at = mirrorPage("OLD", "911", "Overview", "x", { acl: "security", url: "http://10.0.0.1/wiki/OLD/overview" });
    expect(new URL(href, "http://w.io/").href).toBe(at.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  // An address's last digits full-width, which a parser maps, then what ends a URL, all one SUB: the
  // URL ends inside it (review, round 18: no end there, each candidate held the `」` or none of them).
  it.each([
    ["before a corner bracket", "See \u300c//192.168.100.\uff12\uff10\uff10\u300d now."],
    ["before a no-break space", "See //192.168.100.\uff12\uff10\uff10\u00a0now."],
  ])("sweeps a page that is an address alone, its last digits full-width: %s", (_name, text) => {
    const root = mirrorPage("OLD", "912", "Root", "x", { acl: "security", url: "http://192.168.100.200/" });
    expect(new URL("//192.168.100.\uff12\uff10\uff10", "http://w.io/").href).toBe(root.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [root], RESTRICTED)).not.toMatch(/192/);
  });

  // A page whose port is another scheme's default (`:21` on `http:`, `:443` on `http:`, `:80` on
  // `https:`), which its URL keeps: a host is read with its port as given too (review, round 19: each
  // reading dropped it, and none named the page; #126 kept `:21`).
  it.each([
    ["`:21` on `http:`, scheme-relative", "http://intranet.corp:21/wiki/OLD/overview", "See //intranet.corp:21/wiki/OLD/x/../overview now."],
    ["`:21` on `http:`, written without a scheme", "http://intranet.corp:21/wiki/OLD/overview", "See intranet.corp:21/wiki/OLD/x/../overview now."],
    ["`:443` on `http:`, scheme-relative", "http://intranet.corp:443/wiki/OLD/overview", "See //intranet.corp:443/wiki/OLD/x/../overview now."],
    ["`:80` on `https:`, scheme-relative", "https://intranet.corp:80/wiki/OLD/overview", "See //intranet.corp:80/wiki/OLD/x/../overview now."],
    // Its zeros before its digits, which a parser drops (review, round 23: one pattern took `:0443`
    // whole, and no reading kept `:443`).
    ["`:0443` on `http:`, scheme-relative", "http://intranet.corp:443/wiki/OLD/overview", "See //intranet.corp:0443/wiki/OLD/overview now."],
    ["`:0443` on `http:`, written without a scheme", "http://intranet.corp:443/wiki/OLD/overview", "See intranet.corp:0443/wiki/OLD/overview now."],
    // Its host written as a parser rewrites it, so only the parser's host names it, which an `https:`
    // base gives without `:443` (review, round 24: and the host as written, with it, isn't the page's).
    // Read against an `http:` base from the `//` and from the host's start after it, each holds the
    // scheme-relative ones alone; the one without a scheme needs the second, and the dotless one the
    // first (no host's start follows its `//`).
    ["`:443` on `http:`, an address as one number, scheme-relative", "http://10.0.0.1:443/wiki/OLD/overview", "See //167772161:443/wiki/OLD/x/../overview now."],
    ["`:443` on `http:`, an address as one number, written without a scheme", "http://10.0.0.1:443/wiki/OLD/overview", "See 167772161:443/wiki/OLD/overview now."],
    ["`:0443` on `http:`, an address as one number, scheme-relative", "http://10.0.0.1:443/wiki/OLD/overview", "See //167772161:0443/wiki/OLD/overview now."],
    ["`:443` on `http:`, a full-width letter in its host, scheme-relative", "http://intranet.corp:443/wiki/OLD/overview", "See //\uff49ntranet.corp:443/wiki/OLD/overview now."],
    // A host with no dot, so no host's start after its `//`: only the URL from the `//` names it.
    ["`:443` on `http:`, a full-width letter in a host with no dot, scheme-relative", "http://intranet:443/wiki/OLD/overview", "See //\uff49ntranet:443/wiki/OLD/overview now."],
  ])("sweeps a page whose port is another scheme's default, its URL keeping it: %s", (_name, url, text) => {
    const at = mirrorPage("OLD", "913", "Overview", "x", { acl: "security", url });
    expect(new URL(text.slice(4, -5).replace(/^(?!\/\/)/, "//"), url).href).toBe(url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  // A URL parser reads `0xa.0.0.1` as `10.0.0.1`: digits the run as written doesn't hold, so a run
  // isn't passed over for lacking a hidden page's letters when its host is an address, nor, where it
  // holds a host, for lacking a dot segment (review, 2026-12-01).
  it.each([
    ["in hex, with a `..`", "//0xa.0.0.1/wiki/x/../OLD/overview"],
    ["in hex", "//0xa.0.0.1/wiki/OLD/overview"],
    ["as one number", "//167772161/wiki/OLD/overview"],
    // (Scheme-relative: with `http:`, the pass in place reads it.)
    ["short", "//10.1/wiki/OLD/overview"],
  ])("sweeps a page whose URL holds no id by its URL, its host an address written another way: %s", (_name, href) => {
    const at = mirrorPage("OLD", "911", "Overview", "x", { acl: "security", url: "http://10.0.0.1/wiki/OLD/overview" });
    expect(new URL(href, "http://w.io/").href).toBe(at.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", `See ${href} now.`), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  it.each([
    ["in hex", "0xa.0.0.1/wiki/OLD/overview"],
    ["short", "10.1/wiki/OLD/overview"],
    // With no dot at all (review, 2026-12-01: the run was read only where it held one).
    ["as one number", "167772161/wiki/OLD/overview"],
    ["as one number, in hex", "0xa000001/wiki/OLD/overview"],
  ])("sweeps a page whose URL holds no id by its URL, its host an address written another way, without a scheme: %s", (_name, href) => {
    // A run that holds a host written without a scheme is read where a hidden page's host is an
    // address, though it holds no dot segment (review, 2026-12-01).
    const at = mirrorPage("OLD", "911", "Overview", "x", { acl: "security", url: "http://10.0.0.1/wiki/OLD/overview" });
    expect(new URL(`//${href}`, "http://w.io/").href).toBe(at.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", `See ${href} now.`), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  it.each([
    // Scheme-relative, which only the sweep reads (the pass in place parses `https://…` itself).
    ["a `..`", "//acme\u3002atlassian\u3002net/wiki/spaces/OLD/x/../overview"],
    ["a default port", "//acme\u3002atlassian\u3002net:443/wiki/spaces/OLD/overview"],
    // Its path read as a path after the host as written: `//wiki` is an empty segment, no host (found
    // by a fuzz, before a table's `|`).
    ["a default port, then an empty segment", "https://acme\u3002atlassian\u3002net:443//wiki/spaces/OLD/overview", "|A|"],
  ])("sweeps a page whose URL holds no id by its URL, its host's dots not ASCII: %s", (_name, href, after = "") => {
    // A parser maps `。` to `.`, and each SUB is parsed as what it stands for (review, 2026-12-01:
    // the views keep no character that isn't ASCII, so the host was read as written).
    expect(new URL(href, "https://w.io/").href.replace("//wiki", "/wiki")).toBe(overview.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", `See ${href}${after} now.`), [overview], RESTRICTED)).not.toMatch(/overview/);
  });

  // A host after a scheme with no slashes, with no dot: a name (an intranet's), or an address as one
  // number, in parentheses or at a run's start, where against an `https:` base `https:host` is a path
  // (review, 2026-12-01).
  it.each([
    ["a name, after a path's `/`", "http://intranet/wiki/OLD/overview", "See a/b/http:intranet/../x/../wiki/OLD/overview now."],
    // Any special scheme, the page's or another: a URL's letters name it on any.
    ["a name after `ftp:`, after a path's `/`", "http://intranet/wiki/OLD/overview", "See a/b/ftp:intranet/../x/../wiki/OLD/overview now."],
    ["a name after `wss:`, after a path's `/`", "http://intranet/wiki/OLD/overview", "See a/b/wss:intranet/../x/../wiki/OLD/overview now."],
    ["an address, in parentheses", "http://10.0.0.1/wiki/OLD/overview", "See (http:167772161/wiki/OLD/overview) now."],
    ["an address, its scheme `https:`", "https://10.0.0.1/wiki/OLD/overview", "See https:167772161/wiki/OLD/overview now."],
  ])("sweeps a page whose URL holds no id by its URL, after a scheme with no slashes, its host with no dot: %s", (_name, url, text) => {
    const at = mirrorPage("OLD", "914", "Overview", "x", { acl: "security", url });
    const written = text.slice(text.search(/(?:https?|ftp|wss):/), text.indexOf(" now") - (text.includes(")") ? 1 : 0));
    expect(new URL(written).href.replace(/^(?:ftp|wss):/, "http:")).toBe(at.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  it("leaves prose alone where a hidden page's host is an address", () => {
    // Each line holds a word with a `/`, which may hold a host, so the address gate reads it; it's left
    // alone because it holds neither the page's path letters in order nor an address (`could`'s
    // branch for such a page, as a whole: the two "page of links" rows hold each half). Read as
    // URLs, these words spent what the sweep parses in all, and the rest went whole.
    const at = mirrorPage("OLD", "911", "Overview", "x", { acl: "security", url: "http://10.0.0.1/wiki/OLD/overview" });
    // Words that differ line to line, as a page's do: a run alike is read once.
    const prose = Array.from({ length: 1000 }, (_, i) => `Before deploy${i}: see step${i}/notes [the checklist](${ENG_OTHER.url}) then rotate${i}: key${i}: value${i}.`).join("\n");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", prose), [at], RESTRICTED)).toBe(prose);
  });

  it("sweeps a page whose URL is an address alone, in parentheses", () => {
    // A closer in a host is an end: read to the run's end, `//3232261320)` is no address, where
    // `//3232261320` is `192.168.100.200` (review, 2026-12-01).
    const root = mirrorPage("OLD", "912", "Root", "x", { acl: "security", url: "http://192.168.100.200/" });
    expect(new URL("//3232261320", "http://w.io/").href).toBe(root.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", "The old wiki (//3232261320) is gone."), [root], RESTRICTED)).not.toMatch(/3232261320/);
  });

  it("sweeps a page whose URL holds no id by its URL, its port written with a zero before it", () => {
    // A parser reads `:08080` as `:8080` (review, 2026-12-01).
    const intranet = mirrorPage("OLD", "913", "Intranet", "x", { acl: "security", url: "http://intranet.corp:8080/wiki/OLD/overview" });
    expect(new URL("//intranet.corp:08080/wiki/OLD/overview", "http://w.io/").href).toBe(intranet.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", "See //intranet.corp:08080/wiki/OLD/overview now."), [intranet], RESTRICTED)).not.toMatch(/overview/);
  });

  // A URL whose first segment a `..` would climb out of, read from a start with no scheme and no
  // leading `/`: its first segment is text before the URL, or its host, and stays (as the readings
  // by run read a run's first segment; review, 2026-12-01).
  it.each([
    ["written without a scheme", "See acme.atlassian.net/../x/../wiki/spaces/OLD/overview now.", "//acme.atlassian.net/../x/../wiki/spaces/OLD/overview"],
    ["written without a scheme, in angle brackets", "See <acme.atlassian.net/../x/../wiki/spaces/OLD/overview> now.", "//acme.atlassian.net/../x/../wiki/spaces/OLD/overview"],
    ["written without a scheme, in another's query", "See https://example.com/login?next=acme.atlassian.net/../x/../wiki/spaces/OLD/overview now.", "//acme.atlassian.net/../x/../wiki/spaces/OLD/overview"],
    // Read as a host, and kept whole, its default port dropped.
    ["written without a scheme, a default port", "See acme.atlassian.net:443/x/../wiki/spaces/OLD/overview now.", "//acme.atlassian.net:443/x/../wiki/spaces/OLD/overview"],
    // A character of its host percent-encoded, which a parser decodes (review, 2026-12-01).
    ["written without a scheme, a letter of its host percent-encoded, after a path's `/`", "See a/b/acme.atl%61ssian.net/../x/../wiki/spaces/OLD/overview now.", "//acme.atl%61ssian.net/../x/../wiki/spaces/OLD/overview"],
    // After a `|` in its first segment, which no parser reads as a host: read from the host after it.
    ["after a `|` in its first segment", "See a|acme.atlassian.net/../x/../wiki/spaces/OLD/overview now.", "//acme.atlassian.net/../x/../wiki/spaces/OLD/overview"],
    // A host after a scheme with no slashes, whatever it holds: no ASCII dot, or none at all
    // (review, 2026-12-01: read only where a host written without a scheme holds one).
    ["after `https:` with no slashes, its dots not ASCII, after a path's `/`", "See a/b/https:acme\u3002atlassian\u3002net/../x/../wiki/spaces/OLD/overview now.", "https:acme\u3002atlassian\u3002net/../x/../wiki/spaces/OLD/overview"],
    // Its host partway through a run, where a server's `..` would climb out of it: read from there.
    ["written without a scheme, after another URL in quotes", "See 'Bob''s/../x','acme.atlassian.net/b=%2F%2F..%2F../wiki/spaces/OLD/overview' now.", "//acme.atlassian.net/b=%2F%2F..%2F../wiki/spaces/OLD/overview"],
    ["written without a scheme, in parentheses after another", "See (https://x.io/a)(acme.atlassian.net/b=%2F%2F..%2F../wiki/spaces/OLD/overview) now.", "//acme.atlassian.net/b=%2F%2F..%2F../wiki/spaces/OLD/overview"],
    ["written without a scheme, after a path's `/`", "See a/b/acme.atlassian.net/b=%2F%2F..%2F../wiki/spaces/OLD/overview now.", "//acme.atlassian.net/b=%2F%2F..%2F../wiki/spaces/OLD/overview"],
    // Read as a host, its default port dropped (with no dot segment).
    ["written without a scheme, a default port with a zero, after another URL in quotes", "See 'x','acme.atlassian.net:0443/wiki/spaces/OLD/overview' now.", "//acme.atlassian.net:0443/wiki/spaces/OLD/overview"],
    // A host that ends in a dot, or whose port is empty, which a parser reads as a host (review,
    // round 16: read without them, neither was a host's start).
    ["written without a scheme, its host ending in a dot, after a path's `/`", "See a/b/acme.atlassian.net./../x/../wiki/spaces/OLD/overview now.", "//acme.atlassian.net./../x/../wiki/spaces/OLD/overview"],
    ["written without a scheme, an empty port, after a path's `/`", "See a/b/acme.atlassian.net:/../x/../wiki/spaces/OLD/overview now.", "//acme.atlassian.net:/../x/../wiki/spaces/OLD/overview"],
    // Its first letter one a parser maps (`ａ` is `a`) after one it doesn't, in the same SUB: read from
    // inside it (review, round 16: the SUB was read whole, or not at all).
    ["written without a scheme, a full-width letter first, after a corner bracket", "See \u300c\uff41cme.atlassian.net/wiki/spaces/OLD/overview\u300d now.", "//\uff41cme.atlassian.net/wiki/spaces/OLD/overview"],
    ["written without a scheme, a full-width letter first, after a no-break space", "See x\u00a0\uff41cme.atlassian.net/wiki/spaces/OLD/overview now.", "//\uff41cme.atlassian.net/wiki/spaces/OLD/overview"],
    ["written without a scheme, a letter as a named reference first, after a curly quote", "See \u2019&aopf;cme.atlassian.net/wiki/spaces/OLD/overview now.", "//\u{1d552}cme.atlassian.net/wiki/spaces/OLD/overview"],
  ])("sweeps a page whose URL holds no id by its URL, its first segment a host: %s", (_name, text, href) => {
    // The URL a reader takes, as a parser reads its host (its dot after it dropped) and a server its path.
    const u = new URL(href, "http://w.io/");
    expect(`${u.hostname.replace(/\.$/, "")}${served(u.href)}`).toBe("acme.atlassian.net/wiki/spaces/OLD/overview");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED)).not.toMatch(/overview/);
  });

  it("takes a relative link after a word and a colon, its `..` climbing out of a segment holding `%2F`", () => {
    // `Docs:` reads as a scheme whose path is opaque, where a server's reading takes `%2F` for a `/`
    // (review, 2026-12-01): read from just after the `:`, which ends a URL, `wiki/…` is a relative
    // URL of its own (and from the run's start, its first segment, `Docs:wiki`, kept whole).
    expect(new URL("wiki/spaces/SEC/pages/a%2Fb/../900", origin).pathname).toBe(page);
    expect(probe("See Docs:wiki/spaces/SEC/pages/a%2Fb/../900 now.")).not.toMatch(leak);
  });

  // An address as one number partway through a run, after a character no host holds, or with
  // `http:`'s default port where a page's scheme may be `https:` (review, 2026-12-01).
  it.each([
    ["one number, in parentheses", "See (167772161/wiki/OLD/overview) now.", "//167772161/wiki/OLD/overview"],
    ["one number, in hex, in parentheses", "See (0xa000001/wiki/OLD/overview) now.", "//0xa000001/wiki/OLD/overview"],
    ["one number, in another's query", "See https://example.com/login?next=167772161/wiki/OLD/overview now.", "//167772161/wiki/OLD/overview"],
    ["one number, scheme-relative, `:80`", "See //167772161:80/wiki/OLD/overview now.", "//167772161:80/wiki/OLD/overview"],
    ["in hex, `:80`", "See 0xa.0.0.1:80/wiki/OLD/overview now.", "//0xa.0.0.1:80/wiki/OLD/overview"],
  ])("sweeps a page whose URL holds no id by its URL, its host an address written another way, partway through a run: %s", (_name, text, href) => {
    const at = mirrorPage("OLD", "911", "Overview", "x", { acl: "security", url: "http://10.0.0.1/wiki/OLD/overview" });
    // The URL a reader takes, as a parser reads it (its host written without a scheme read as one).
    expect(new URL(href, "http://w.io/").href).toBe(at.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  // A host's letters written in full width, which a parser maps to ASCII (UTS #46) and the views
  // keep none of: each candidate given the parser with what each SUB stands for (review, 2026-12-01).
  it.each([
    ["scheme-relative", "See //\uff41cme.atlassian.net/wiki/spaces/OLD/overview now."],
    ["scheme-relative, a `..`", "See //\uff41cme.atlassian.net/wiki/spaces/OLD/x/../overview now."],
  ])("sweeps a page whose URL holds no id by its URL, a letter of its host full width: %s", (_name, text) => {
    expect(new URL(text.slice(4, -5), "https://w.io/").href).toBe(overview.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED)).not.toMatch(/overview/);
  });

  // A host a parser reads another way than its characters are written: a ligature (`ﬀ` is `ff`),
  // an `_` in its name, an IPv6 address in brackets (review, 2026-12-01).
  it.each([
    ["a ligature, scheme-relative", "https://staff.corp.example/wiki/OLD/overview", "See //sta\ufb00.corp.example/x/../wiki/OLD/overview now."],
    ["an `_` in its name, written without a scheme, after a path's `/`", "https://my_wiki.corp.example/wiki/OLD/overview", "See a/b/my_wiki.corp.example/../x/../wiki/OLD/overview now."],
    ["an IPv6 address, written without a scheme, after a path's `/`", "http://[fe80::abcd]/wiki/OLD/overview", "See a/b/[fe80::abcd]/../x/../wiki/OLD/overview now."],
  ])("sweeps a page whose URL holds no id by its URL, its host written another way: %s", (_name, url, text) => {
    const at = mirrorPage("OLD", "915", "Overview", "x", { acl: "security", url });
    const written = text.slice(text.indexOf(text.includes("//") ? "//" : "a/b/") + (text.includes("//") ? 0 : 4), text.indexOf(" now"));
    expect(new URL(text.includes("//") ? written : `//${written}`, "https://w.io/").href.replace(/^https?:/, "")).toBe(at.url.replace(/^https?:/, ""));
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  // Tomcat (Confluence Data Center's) takes a segment's `;` parameters off: `..;` is `..`, and
  // `pages;x` is `pages` (review, 2026-12-01: read as segments of their own, and with no dot segment,
  // the run wasn't read at all).
  it.each([
    ["a `;` after its `..`", "See //acme.atlassian.net/wiki/spaces/SEC/pages/x/..;/900 now.", "/wiki/spaces/SEC/pages/x/..;/900"],
    ["parameters on a segment, no dot segment", "See //acme.atlassian.net/wiki/spaces/SEC/pages;x/900 now.", "/wiki/spaces/SEC/pages;x/900"],
    ["a session's parameter, root-relative", "See /wiki/spaces/SEC/pages;jsessionid=1/900 now.", "/wiki/spaces/SEC/pages;jsessionid=1/900"],
  ])("takes a URL a servlet container reads as the page: %s", (_name, text, path) => {
    expect(new URL(path, origin).pathname).toBe(path);
    expect(posix.normalize(path.replace(/;[^/]*/g, ""))).toBe(page);
    expect(probe(text)).not.toMatch(leak);
  });

  // An address's digits, or a host's letter in full width, percent-encoded or as a reference, which a
  // parser decodes before it reads the host (review, 2026-12-01).
  it.each([
    ["an address's digits percent-encoded, in parentheses", "http://10.0.0.1/wiki/OLD/overview", "See (1%36%37772161/wiki/OLD/overview) now."],
    ["a full-width letter percent-encoded, scheme-relative", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "See //%EF%BD%81cme.atlassian.net/wiki/spaces/OLD/overview now."],
    ["a full-width letter percent-encoded, scheme-relative, a `..`", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "See //%EF%BD%81cme.atlassian.net/wiki/spaces/OLD/x/../overview now."],
    ["a full-width letter as a reference, scheme-relative", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "See //&#xff41;cme.atlassian.net/wiki/spaces/OLD/overview now."],
    ["full-width digits of an address percent-encoded", "http://10.0.0.1/wiki/OLD/overview", "See //%EF%BC%91%EF%BC%90.0.0.1/wiki/OLD/overview now."],
  ])("sweeps a page whose URL holds no id by its URL, its host encoded: %s", (_name, url, text) => {
    const at = mirrorPage("OLD", "916", "Overview", "x", { acl: "security", url });
    const written = text.slice(text.indexOf(text.includes("(") ? "(" : "//") + (text.includes("(") ? 1 : 0), text.lastIndexOf(text.includes("(") ? ")" : " now")).replace("&#xff41;", "\uff41");
    expect(new URL(text.includes("(") ? `//${written}` : written, "http://w.io/").href.replace("https:", "http:")).toBe(at.url.replace("https:", "http:"));
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  // A character a parser maps in a host that NFKC doesn't: an ideographic full stop is a host's dot
  // (UTS #46), so an address may be written with one; and a letter as a named reference (`&aopf;`
  // is `\u{1d552}`, which is `a`), which the views don't decode (review, 2026-12-01: each mapped by
  // NFKC, and only a numeric reference decoded).
  it.each([
    ["an address's dots ideographic", "http://10.0.0.1/wiki/OLD/overview", "See //0xa\u30020\u30020\u30021/wiki/OLD/overview now."],
    ["an address's one dot ideographic, written short", "http://10.0.0.1/wiki/OLD/overview", "See //10\u30021/wiki/OLD/overview now."],
    ["an address's dots half-width ideographic", "http://10.0.0.1/wiki/OLD/overview", "See //0xa\uff610\uff610\uff611/wiki/OLD/overview now."],
    ["an address's ideographic dot percent-encoded", "http://10.0.0.1/wiki/OLD/overview", "See //0xa%E3%80%820.0.1/wiki/OLD/overview now."],
    ["an address's ideographic dot as a reference", "http://10.0.0.1/wiki/OLD/overview", "See //0xa&#x3002;0.0.1/wiki/OLD/overview now."],
    ["an address's dots ideographic, in parentheses", "http://10.0.0.1/wiki/OLD/overview", "See (0xa\u30020\u30020\u30021/wiki/OLD/overview) now."],
    ["a letter as a named reference", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "See //&aopf;cme.atlassian.net/wiki/spaces/OLD/overview now."],
    ["a capital as a named reference, a `..`", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "See //&Aopf;cme.atlassian.net/wiki/spaces/OLD/x/../overview now."],
    ["a letter as a named reference, partway through", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "See //acme.atl&ascr;ssian.net/wiki/spaces/OLD/overview now."],
  ])("sweeps a page whose URL holds no id by its URL, its host mapped as a parser maps it: %s", (_name, url, text) => {
    const at = mirrorPage("OLD", "917", "Overview", "x", { acl: "security", url });
    const bracketed = text.includes("(");
    const written = decodeHTMLStrict(text.slice(text.indexOf(bracketed ? "(" : "//") + (bracketed ? 1 : 0), text.lastIndexOf(bracketed ? ")" : " now")));
    expect(new URL(bracketed ? `//${written}` : written, "http://w.io/").href.replace("https:", "http:")).toBe(at.url.replace("https:", "http:"));
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  // A URL that ends where a character that isn't ASCII stands, its host one a parser maps; and a
  // host's character a view decodes in layers (a reference, then percent-encoding), or from a
  // reference HTML reads without a `;` (review, 2026-12-01: the text swept again with every such
  // character mapped lost the end it made, and the mapping decoded each layer alone and only `;`).
  it.each([
    ["a full-width letter in its host, an ideographic full stop after it", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "See //\uff41cme.atlassian.net/wiki/spaces/OLD/x/../overview\u3002/../y now.", "//\uff41cme.atlassian.net/wiki/spaces/OLD/x/../overview"],
    ["a full-width letter in its host, another after it", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "See //\uff41cme.atlassian.net/wiki/spaces/OLD/x/../overview\uff41/../y now.", "//\uff41cme.atlassian.net/wiki/spaces/OLD/x/../overview"],
    ["an address's dots ideographic, an ideographic full stop after it", "http://10.0.0.1/wiki/OLD/overview", "See //0xa\u30020\u30020\u30021/wiki/OLD/x/../overview\u3002/../y now.", "//0xa\u30020\u30020\u30021/wiki/OLD/x/../overview"],
    ["a full-width letter percent-encoded, its `%` a reference", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "See //&#37;EF%BD%81cme.atlassian.net/wiki/spaces/OLD/overview now.", "//%EF%BD%81cme.atlassian.net/wiki/spaces/OLD/overview"],
    ["a full-width letter as a reference without a `;`, in raw HTML", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "<div>//acme.a&#xff54lassian.net/wiki/spaces/OLD/overview</div>", "//acme.a\uff54lassian.net/wiki/spaces/OLD/overview"],
    ["a letter as a legacy name without a `;`, in raw HTML", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "<div>//&ordfcme.atlassian.net/wiki/spaces/OLD/overview</div>", "//\u00aacme.atlassian.net/wiki/spaces/OLD/overview"],
    ["a soft hyphen as a legacy name without a `;`, in raw HTML", "https://acme.atlassian.net/wiki/spaces/OLD/overview", "<div>//ac&shyme.atlassian.net/wiki/spaces/OLD/overview</div>", "//ac\u00adme.atlassian.net/wiki/spaces/OLD/overview"],
  ])("sweeps a page whose URL holds no id by its URL, read where it ends or as decoded: %s", (_name, url, text, read) => {
    const at = mirrorPage("OLD", "918", "Overview", "x", { acl: "security", url });
    expect(new URL(read, "http://w.io/").href.replace("https:", "http:")).toBe(at.url.replace("https:", "http:"));
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  // A host written without a scheme with a letter a parser maps, in a text that holds nothing else
  // a parser resolves; and a combining mark a parser ignores, which a view folds into the letter
  // before it (`c` and U+034F are one SUB), with nothing to decode and with a reference elsewhere:
  // the letter is still part of what the SUB stands for (review, 2026-12-01).
  it.each([
    ["a full-width letter, written without a scheme", "See \uff41cme.atlassian.net/wiki/spaces/OLD/overview now.", "//\uff41cme.atlassian.net/wiki/spaces/OLD/overview"],
    ["a combining grapheme joiner after a letter", "See //ac\u034fme.atlassian.net/wiki/spaces/OLD/overview now.", "//ac\u034fme.atlassian.net/wiki/spaces/OLD/overview"],
    ["a combining grapheme joiner after a letter, a reference elsewhere", "See //ac\u034fme.atlassian.net/wiki/spaces/OLD/overview now, &amp; then.", "//ac\u034fme.atlassian.net/wiki/spaces/OLD/overview"],
  ])("sweeps a page whose URL holds no id by its URL, a character in its host a parser maps: %s", (_name, text, read) => {
    const at = mirrorPage("OLD", "919", "Overview", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/overview" });
    expect(new URL(read, "https://w.io/").href).toBe(at.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  // A combining mark a parser ignores after a letter decoded from percent-encoding, the mark decoded
  // too, written, or a reference: a browser decodes the `%63` first (review, round 13: decoded, the
  // view's SUB for the two was read as an ASCII character decoded, `%1A`; written, the mark joined the
  // `3` and the `%63` was never decoded).
  it.each([
    ["the mark percent-encoded", "See //a%63%CD%8Fme.atlassian.net/wiki/spaces/OLD/overview now.", "//a%63%CD%8Fme.atlassian.net/wiki/spaces/OLD/overview"],
    ["the mark written", "See //a%63\u034fme.atlassian.net/wiki/spaces/OLD/overview now.", "//a%63\u034fme.atlassian.net/wiki/spaces/OLD/overview"],
    ["the mark as a reference", "See //a%63&#x34f;me.atlassian.net/wiki/spaces/OLD/overview now.", "//a%63\u034fme.atlassian.net/wiki/spaces/OLD/overview"],
  ])("sweeps a page whose URL holds no id by its URL, a mark after a letter of its host percent-encoded: %s", (_name, text, read) => {
    const at = mirrorPage("OLD", "919", "Overview", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/overview" });
    expect(new URL(read, "https://w.io/").href).toBe(at.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  // A page on a host a parser writes in punycode, which text writes as itself: its URL's letters
  // (`xn--bcher-kva`) aren't there, so a run is read where it holds its path's letters in order and a
  // character that isn't ASCII, though nothing in it resolves (review, round 13).
  const idn = mirrorPage("OLD", "920", "Overview", "x", { acl: "security", url: "https://wiki.b\u00fccher.example/wiki/OLD/overview" });
  it.each([
    ["scheme-relative", "See //wiki.b\u00fccher.example/wiki/OLD/overview now."],
    ["scheme-relative, a `..`", "See //wiki.b\u00fccher.example/wiki/OLD/x/../overview now."],
    ["in parentheses", "See (//wiki.b\u00fccher.example/wiki/OLD/overview) now."],
    ["as a reference", "See //wiki.b&uuml;cher.example/wiki/OLD/overview now."],
    ["percent-encoded", "See //wiki.b%C3%BCcher.example/wiki/OLD/overview now."],
    ["decomposed", "See //wiki.bu\u0308cher.example/wiki/OLD/overview now."],
    ["written without a scheme, after a path's `/`", "See a/b/wiki.b\u00fccher.example/../x/../wiki/OLD/overview now."],
  ])("sweeps a page on a host a parser writes in punycode, by its URL: %s", (_name, text) => {
    expect(new URL(idn.url).host).toBe("wiki.xn--bcher-kva.example");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [idn], RESTRICTED)).not.toMatch(/overview/);
  });

  it("leaves a link to another page on a host a parser writes in punycode alone", () => {
    const text = "See //wiki.b\u00fccher.example/wiki/OLD/other and \u65e5\u672c\u8a9e/wiki/OLD/overview now.";
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [idn], RESTRICTED)).toBe(text);
  });

  // A Confluence page whose title holds `&` before a legacy name's letters (`&reg`): markdown reads no
  // reference without its `;`, nor does an attribute before a letter, so a reader follows the link as
  // written; only raw HTML's text reads `&reg` as `®` (review, round 13: every view read it so, and the
  // `/display/` link stayed).
  it.each([
    ["bare", "See /display/SEC/Rules&regulations now."],
    ["in an attribute", 'See <a href="/display/SEC/Rules&regulations">the rules</a> now.'],
  ])("takes a link to a page whose title holds `&` and a legacy name's letters: %s", (_name, text) => {
    const at = mirrorPage("SEC", "921", "Rules&regulations", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/display/SEC/Rules&regulations" });
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/regulations/);
  });

  // A `/display/` link to a page whose title holds a character that isn't ASCII, which each view makes
  // a SUB: `display` as written matches it in no view, so a run holding one and `display` is read,
  // and the parser is given the character (review, round 20: passed over, nothing in it resolving).
  it.each([
    ["written as itself", "See /display/SEC/Caf\u00e9 now."],
    ["percent-encoded", "See /display/SEC/Caf%C3%A9 now."],
    ["as a named reference", "See /display/SEC/Caf&eacute; now."],
    ["decomposed", "See /display/SEC/Cafe\u0301 now."],
    // Decomposed and encoded, which a reading decodes to `e` then the mark (review, round 23: read so,
    // it wasn't the title's `é`).
    ["decomposed, its mark percent-encoded", "See /display/SEC/Cafe%CC%81 now."],
    ["decomposed, its mark a numeric reference", "See /display/SEC/Cafe&#x301; now."],
    // `display` split by markup, which `named` reads with it out (review, round 21: the run was read
    // only where it held `display` as written).
    ["`display` split by emphasis", "See /dis*play/SEC/Caf\u00e9 now."],
    ["`display` split by an underscore", "See /dis_play/SEC/Caf\u00e9 now."],
    ["`display` split by strong emphasis, in a link's destination", "See [x](/dis**play**/SEC/Caf\u00e9) now."],
  ])("takes a root-relative `/display/` link to a page whose title isn't ASCII: %s", (_name, text) => {
    const at = mirrorPage("SEC", "921", "Caf\u00e9", "x", { acl: "security" });
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/Caf/);
  });

  // A host whose first or last letter a parser writes in punycode (`ü`, `é`), beside what ends a URL
  // in the same SUB: a start or an end falls between them, as a reader reads them, a letter part of
  // the URL and punctuation or a space not (review, round 22: read as what a parser maps to ASCII,
  // `ü` was no URL's, and no start fell on it).
  it.each([
    ["its first letter after a no-break space", "https://\u00fcbersicht.example/wiki/OLD/overview", "See x\u00a0\u00fcbersicht.example/wiki/OLD/overview now.", /overview/],
    ["its first letter after a corner bracket", "https://\u00fcbersicht.example/wiki/OLD/overview", "See \u300c\u00fcbersicht.example/wiki/OLD/overview\u300d now.", /overview/],
    ["its first letter first in its run, no dot in its host", "http://\u00fcbersicht/wiki/OLD/overview", "See \u00fcbersicht/wiki/OLD/overview now.", /overview/],
    ["its last letter before a no-break space, the page its host alone", "https://wiki.caf\u00e9/", "See //wiki.caf\u00e9\u00a0now.", /caf/],
    // Before a full stop and more prose in the same SUB: held by the run's whole candidate, whose host
    // a parser reads with the prose a label of its own (`wiki.xn--caf-dma.xn--…`), the page's letters
    // in it (review, round 23).
    ["its last letter before an ideographic full stop and prose", "https://wiki.caf\u00e9/", "See //wiki.caf\u00e9\u3002\u6b21\u306b now.", /caf/],
  ])("sweeps a page on a host a parser writes in punycode, a letter of it beside what ends a URL: %s", (_name, url, text, leak) => {
    const at = mirrorPage("OLD", "950", "Overview", "x", { acl: "security", url });
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(leak);
  });

  // A host written without a scheme and with no dot, right after what ends another URL, or a
  // bracket that opens one: its first segment kept, as the readings by run kept each piece's
  // (review, 2026-12-01: read from the run's start only, a `..` climbed out of it; and round 15,
  // after an opening bracket no closer before it).
  it.each([
    ["in a code line, after another URL", '`["a/b","intranet/../y/../wiki/OLD/overview"]`'],
    ["in parentheses, after another", "See (a/b)(intranet/../y/../wiki/OLD/overview) now."],
    ["after a `|`", "See a/b|intranet/../y/../wiki/OLD/overview| now."],
    ["after an opening parenthesis", "See a/b(intranet/../y/../wiki/OLD/overview) now."],
    ["after an opening square bracket", "See a/b[intranet/../y/../wiki/OLD/overview] now."],
    ["after an opening brace", "See a/b{intranet/../y/../wiki/OLD/overview} now."],
    // Its first letter full-width (`ｉ`, which a parser maps to `i`), a SUB that ends a URL too: read
    // on it (review, round 16: no start on a SUB).
    ["its first letter full-width, after a `|`", "See a/b|\uff49ntranet/../y/../wiki/OLD/overview| now."],
    ["its first letter full-width, first in its run", "See \uff49ntranet/../y/../wiki/OLD/overview now."],
    ["its first letter full-width, first in its run, no `..`", "See \uff49ntranet/wiki/OLD/overview now."],
    // After a reference that stands for nothing (`&zzz;`), which a view keeps in the SUB with the
    // full-width letter: its `;` ends a URL there as in the view (review, round 24).
    ["its first letter full-width, after a reference that stands for nothing", "See a/b&zzz;\uff49ntranet/../y/../wiki/OLD/overview now."],
  ])("sweeps a page whose URL holds no id by its URL, its host with no dot after another URL: %s", (_name, text) => {
    const at = mirrorPage("OLD", "914", "Overview", "x", { acl: "security", url: "http://intranet/wiki/OLD/overview" });
    expect(new URL("//intranet/../y/../wiki/OLD/overview", "http://w.io/").href).toBe(at.url);
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).not.toMatch(/overview/);
  });

  it("leaves a page of links alone where a hidden page is an address alone", () => {
    // Its path holds no letters, so a run that could name it holds an address, however written
    // (review, 2026-12-01: any run that held a host was read, and each link spent the budget).
    const root = mirrorPage("OLD", "912", "Root", "x", { acl: "security", url: "http://192.168.100.200/" });
    const links = Array.from({ length: 1000 }, (_, i) => `- [PR ${i}](https://github.com/acme/repo${i}/pull/x) by https://github.com/user${i}`).join("\n");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", links), [root], RESTRICTED)).toBe(links);
  });

  it("leaves lines that hold a hidden address page's path but no host alone", () => {
    // Only a run that may hold a host (a `/`, or a `:` before a port or a path) is read for such a
    // page: each `key:` read spent the budget, and the rest of the page went whole (review, 2026-12-01).
    const at = mirrorPage("OLD", "911", "Overview", "x", { acl: "security", url: "http://10.0.0.1/wiki/OLD/overview" });
    const text = Array.from({ length: 1000 }, (_, i) => `wiki-old-overview-${i}: value ${i}, 10.0.${i % 250}.1 up`).join("\n");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [at], RESTRICTED)).toBe(text);
  });

  // A parser may write an address another way, but not the letters of the path after it: a run is
  // read for a page at an address only where it holds those in order, and an address where a host
  // is. Read wherever it held a host, each link spent what the sweep parses in all, and the rest of
  // the page went whole (found on a repository's docs, 2026-12-01).
  it.each([
    ["links to addresses, not its path", (i: number) => `- [PR ${i}](https://10.0.${i % 250}.1/pull/${i}) by https://10.1.${i % 250}.2/user${i}/x/..`],
    ["links that hold its path's letters, at no address", (i: number) => `- [Page ${i}](https://github.com/wiki/old/overview${i}/x/..) by https://github.com/wiki-old-overview/u${i}`],
  ])("leaves a page of links alone where a hidden page's host is an address: %s", (_name, line) => {
    const at = mirrorPage("OLD", "911", "Overview", "x", { acl: "security", url: "http://10.0.0.1/wiki/OLD/overview" });
    const links = Array.from({ length: 1000 }, (_, i) => line(i)).join("\n");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", links), [at], RESTRICTED)).toBe(links);
  });

  it("sweeps a page whose URL holds no id by its URL, written with `ftp:`'s default port", () => {
    // A parser drops it as it does `:443` (review, 2026-12-01).
    const href = "ftp://acme.atlassian.net:21/wiki/spaces/OLD/overview";
    expect(new URL(href).host).toBe("acme.atlassian.net");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", `See ${href} now.`), [overview], RESTRICTED)).not.toMatch(/overview/);
  });

  // A URL that starts where no `/` does: at its run's start, written without a scheme or a leading
  // `/`, or at `https:` with no slashes after it partway through its run (read from the run's start,
  // its first `..` climbs out of the host's letters, and as written, `x` is between them and the path's).
  it.each([
    ["its URL written without a scheme", "See acme.atlassian.net/wiki/spaces/OLD/x/../overview now.", "https://acme.atlassian.net/wiki/spaces/OLD/x/../overview"],
    ["its URL after `https:` with no slashes, after a path's `/`", "See a/b/https:acme.atlassian.net/../x/../wiki/spaces/OLD/overview now.", "https:acme.atlassian.net/../x/../wiki/spaces/OLD/overview"],
    // Any special scheme reads a host with no slashes, and the sweep reads a URL with any scheme (review, 2026-12-01).
    ["its URL after `ftp:` with no slashes, after a path's `/`", "See a/b/ftp:acme.atlassian.net/../x/../wiki/spaces/OLD/overview now.", "ftp:acme.atlassian.net/../x/../wiki/spaces/OLD/overview"],
    ["its URL after `wss:` with no slashes, after a path's `/`", "See a/b/wss:acme.atlassian.net/../x/../wiki/spaces/OLD/overview now.", "wss:acme.atlassian.net/../x/../wiki/spaces/OLD/overview"],
    ["an id, a relative link with no leading `/`", "See wiki/spaces/SEC/pages/x/../900 now.", "https://acme.atlassian.net/wiki/spaces/SEC/pages/x/../900"],
  ])("sweeps a URL that starts where no `/` does: %s", (_name, text, href) => {
    expect([overview.url, SEC_PAGE.url.slice(0, SEC_PAGE.url.indexOf("/pages/900") + 10)]).toContain(new URL(href).href.replace(/^[a-z]+:/, "https:"));
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [SEC_PAGE, overview], RESTRICTED)).not.toMatch(/900|overview/);
  });

  it("takes a URL only the sweep reads whose id holds markup, read to a markup character", () => {
    // Markup taken out of a name joins what's either side of it, so a URL read to a `*` names what
    // it read to the run's end doesn't (`9*00` is `900`, `9*00*1` is `9001`): each such end is read.
    expect(new URL("/wiki/spaces/SEC/pages/x/../9*00", origin).pathname.replace(/\*/g, "")).toBe(page);
    expect(probe("See /wiki/spaces/SEC/pages/x/../9*00*1 now.")).not.toMatch(/9\*00/);
  });

  it("leaves a page holding the same URL many times, naming none, as each is read once", () => {
    // Read anew each time, its candidates spent what the sweep parses in all, and the rest went
    // whole: each run is read once by what it holds.
    // (Its markup's ends are each read, so a line spends more than it adds however many views read it.)
    const text = "See **/wiki/spaces/SEC/pages/x/../9001** now.\n".repeat(2000);
    expect(new URL("/wiki/spaces/SEC/pages/x/../9001", origin).pathname).not.toBe(page);
    expect(probe(text)).toBe(text);
  });

  it("takes a run past what the sweep parses in all, whole", () => {
    // Its candidate URLs are parsed up to `65536 + 2 * length` characters in all; past that, each run
    // that could name a hidden page goes whole, the last here too, which names page 900 only resolved.
    let filler = "";
    for (let i = 0; filler.length < 64 * 1024; i++) filler += `"/pages/x${i}/../9001","a/../b" `;
    // Page 900 only resolved, and page 9001, which only going whole takes.
    for (const last of ["See /wiki/spaces/SEC/pages/x/../900 now.", "See /wiki/spaces/SEC/pages/x/../9001 now."]) {
      expect(probe(`${filler}\n\n${last}`).split("\n").at(-1)).toBe(RESTRICTED);
    }
    expect(new URL("/wiki/spaces/SEC/pages/x/../900", origin).pathname).toBe(page);
    // Alone, each is read, not closed: page 900 named, page 9001 left, and the filler before it too.
    expect(probe("See /wiki/spaces/SEC/pages/x/../900 now.")).toBe(RESTRICTED);
    expect(probe("See /wiki/spaces/SEC/pages/x/../9001 now.")).toBe("See /wiki/spaces/SEC/pages/x/../9001 now.");
    expect(probe('"/pages/x0/../9001","a/../b"')).toBe('"/pages/x0/../9001","a/../b"');
  });

  it("takes a run whose own candidates spend what the sweep parses in all, whole", () => {
    // One run, its candidates read from each start to each end: they spend the budget partway
    // through, before the end after page 900's URL is read, and the run goes whole. (Once a run met
    // past the budget went whole before it was read, the row above no longer reached this: deleted,
    // what was found so far was kept, and page 900's URL stayed.)
    const filler = '"/a/../b",'.repeat(200);
    expect(probe(`See ${filler}"/wiki/spaces/SEC/pages/x/../900" now.`)).toBe(RESTRICTED);
    // Page 9001, which only going whole takes; with a few before it, read and left.
    expect(probe(`See ${filler}"/wiki/spaces/SEC/pages/x/../9001" now.`)).toBe(RESTRICTED);
    const few = `See ${'"/a/../b",'.repeat(5)}"/wiki/spaces/SEC/pages/x/../9001" now.`;
    expect(probe(few)).toBe(few);
  });

  // Review, round 8: a run's last `..` before a `|`, or a sentence's `.`, was never a dot segment.
  it.each([
    ["before a `|`", "See |Q|/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..| now."],
    ["before a sentence's `.`", "See /wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/... Then more."],
    // Its dots taken with it: left, the server's reading read `...` as another `..` (found by a fuzz).
    ["before a sentence's `...`", "See /wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..... Then more."],
    // And before what ends a URL, then a sentence's `.` (review, round 11).
    ["before a `)`, then a sentence's `.`", "See (/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..). Then more."],
    ["before a quote, then a sentence's `.`", 'See "/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..". Then more.'],
    ["before a code span's end, then a sentence's `.`", "See `/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..`. Then more."],
    // A tag goes in the reader's view, which reads the `..` last.
    ["before a tag", "See /wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..<br> now."],
    ["before a query", "See /wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..?q=1 now."],
    ["before a fragment", "See /wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..#f now."],
  ])("takes a URL only the sweep reads whose last `..` ends it, as a server reads it: %s", (_name, text) => {
    expect(served("/wiki/spaces/SEC/pages/x%2F..%2F900/..%2Fz/..")).toBe(`${page}/`);
    expect(probe(text)).not.toMatch(leak);
  });

  it("takes a URL only the sweep reads whose last `..` is a dot segment, a `...` before it a segment", () => {
    // Review, round 9: read as a dot segment that ended its URL, `...` mid-path climbed out of
    // `pages`, and the reading that kept it kept the last `..` too.
    const href = "/wiki/spaces/SEC/pages/.../..%2F900/..%2Fz/..";
    expect(served(href)).toBe(`${page}/`);
    expect(probe(`See ${href} now.`)).not.toMatch(leak);
  });

  it("sweeps a page whose URL holds no id by its URL, its own host's dot segments only a server reads", () => {
    // Review, round 9: its starts were found only where a browser read a dot segment.
    const href = "//acme.atlassian.net/..%2Fwiki/spaces/OLD/x/b=%2F%2F..%2F..%2Foverview";
    expect(new URL(href, origin).host).toBe("acme.atlassian.net");
    expect(normalized(href)).toBe("/wiki/spaces/OLD/overview");
    expect(redactMirror(mirrorPage("ENG", "555", "probe", `See ${href} now.`), [overview], RESTRICTED)).not.toMatch(/overview/);
  });

  it("reads a long tiny-looking link in place in linear time", () => {
    // A page id is 11 letters at most: read past that, a long `/x/<word>` decoded in quadratic
    // time (review, round 7).
    const [hostile, benign] = bestInTurns(probe, [
      `See [x](${origin}/wiki/x/${"B".repeat(64 * 1024)}) now.`,
      `Before a deploy see [the checklist](${ENG_OTHER.url}) first.\n`.repeat(1024),
    ]);
    expect(hostile, `${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
  });

  it("still sweeps a page whose URL holds no id by its URL, its last `..` a segment of its own", () => {
    const overview = mirrorPage("OLD", "910", "Overview", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/overview" });
    const text = "See (https:&#47;&#47;acme.atlassian.net&#47;wiki&#47;sub&#47;..&#47;spaces&#47;OLD&#47;overview&#47;..) for Signing.";
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [overview], RESTRICTED)).not.toMatch(/overview|Signing/);
  });

  // A page whose URL holds no id, though it holds `/x/`: read in place by that URL, as on main
  // (review, round 3: read as a tiny link, a link to it named another id, and stayed).
  const xUrl = mirrorPage("OLD", "913", "Old x", "x", { acl: "security", url: "https://w.io/x/ab" });
  it.each([
    ["a link", `See [Old](${xUrl.url}) now.`, `See ${RESTRICTED} now.`],
    ["an anchor", `See <a href="${xUrl.url}">Old</a> now.`, `See ${RESTRICTED} now.`],
    ["a definition and its use", `[ref]: ${xUrl.url} "Old"\n\nSee [Old][ref] now.`, `\n\nSee ${RESTRICTED} now.`],
  ])("takes %s to a page whose URL holds `/x/` and no id in place", (_name, text, want) => {
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [xUrl], RESTRICTED)).toBe(want);
  });

  it("hides no page by the id a hidden page's URL would hold as a tiny link", () => {
    // Its URL isn't one: read so, page 102 (visible) went too.
    const looks = mirrorPage("OLD", "914", "Old y", "x", { acl: "security", url: `https://w.io/x/${tinyId("102")}` });
    const text = `See [Canary](${ENG_OTHER.url}) now.`;
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [looks], RESTRICTED)).toBe(text);
  });

  it("still sweeps a page whose URL holds no id by its URL, though it holds `/x/`", () => {
    // A hidden page's own URL isn't read as a tiny link: read so, it held an id, and its URL
    // went unswept (review, round 2).
    const old = mirrorPage("OLD", "912", "Old x", "x", { acl: "security", url: "https://acme.atlassian.net/wiki/spaces/OLD/x/overview" });
    const text = "See https:&#47;&#47;acme.atlassian.net&#47;wiki&#47;spaces&#47;OLD&#47;x&#47;overview now.";
    expect(redactMirror(mirrorPage("ENG", "555", "probe", text), [old], RESTRICTED)).not.toMatch(/overview/);
  });

  it.each([
    // Read in place now, a tiny link's text goes with it where the sweep's pairing is tested.
    ["its text wrapped around a tag whose attribute holds `[`", `[Signing\n<b title="[">x</b> text](${origin}/wiki/x/${tinyId("900")})`],
    ["its text wrapped, holding an image whose title holds `[(`", `[Signing\n![a](x "[(") text](${origin}/wiki/x/${tinyId("900")})`],
    ["after a link whose `)` it read", `Intro.\nSee [a](x) and [Runbook\ntext](${origin}/wiki/x/${tinyId("900")})`],
  ])("takes a tiny link with its text: %s", (_name, text) => {
    expect(probe(text)).not.toMatch(/Signing|Runbook|x\/hAM/);
  });

  it("takes a link in place whose id the browser resolves to, though the server's decoding climbs out of it", () => {
    // Sent as `/pages/900/a%2F..%2F..%2Fb`, a path under page 900's; decoded and normalized,
    // `/pages/b`: the browser's reading alone names it.
    const href = `${base}/pages/x/../900/a%2F..%2F..%2Fb`;
    expect(new URL(href).pathname.startsWith(`${page}/`)).toBe(true);
    expect(normalized(href)).not.toContain("900");
    expect(probe(`See [Tok6](${href}) now.`)).toBe(`See ${RESTRICTED} now.`);
  });

  it("takes the line a server's reading names the page on, past what the browser's dropped", () => {
    // The browser drops `x/../` on the quote's first line; the server's reading names page 900
    // with the `900` on its second. Its offsets read in the browser's view, the second line
    // stayed (review, round 5).
    const text = "> See //acme.atlassian.net/wiki/spaces/SEC/pages/x/../a%2F..%2F\n> 900 now.";
    expect(normalized("//acme.atlassian.net/wiki/spaces/SEC/pages/x/../a%2F..%2F900")).toBe(page);
    expect(probe(text)).not.toMatch(leak);
  });

  it("takes a link a server reads as the page against a `<base href>`", () => {
    const at = `${base}/pages/`;
    // Apart, so no view joins the base's URL to the link's (`…/pages/">[Tok6](x/../900)`).
    const text = `<base href="${at}">\n\nSome prose here.\n\n[Tok6](x%2F..%2F900)`;
    expect(served("x%2F..%2F900", at)).toBe(page);
    expect(probe(text)).not.toMatch(leak);
  });

  it.each([
    // Neither breaks across segments: these held already.
    ["a `pageId=` past `..`", `${origin}/wiki/pages/x/../viewpage.action?pageId=900`],
    ["a Notion id past `..`", "https://www.notion.so/acme/x/../Notion-keys-0f3a2b4c5d6e7f8091a2b3c4d5e6f708"],
    ["a Notion id past backslashes", "https://www.notion.so/acme/x\\..\\Notion-keys-0f3a2b4c5d6e7f8091a2b3c4d5e6f708"],
  ])("takes %s in place", (_name, href) => {
    for (const text of [`See <a href="${href}">Tok6</a> now.`, `See ${href} now.`]) expect(probe(text), text).toBe(`See ${RESTRICTED} now.`);
  });

  it("leaves a link that resolves to a visible page alone", () => {
    for (const text of spellings(`${origin}/wiki/spaces/ENG/pages/x/../102`)) expect(probe(text), text).toBe(text);
  });

  it("leaves a `%252e` alone: decoded once, by a browser or a server, it's no dot", () => {
    const href = `${base}/pages/x/%252e%252e/900`;
    const sent = new URL(href).pathname;
    expect(sent).toBe(`${page.replace("/900", "")}/x/%252e%252e/900`);
    expect(new URL(decodeURIComponent(sent).replace(/%/g, "%25"), origin).pathname).not.toBe(page);
    for (const text of spellings(href)) expect(probe(text), text).toBe(text);
  });
});
