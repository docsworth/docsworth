import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GIT, type GitRunner } from "../src/core/git.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService, resetSourceCaches, type ToolError } from "../src/core/service.js";
import { pageStatus } from "../src/core/gate.js";
import { FAKE_REPO_ID, FakeGitHub } from "./fake-github.js";
import { FakeSourceRepos } from "./fake-source-repos.js";
import { gitAt } from "./git-fixture.js";
import { mirrorPage, serveMirror, writeMirror } from "./mirror-helpers.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW, page } from "./helpers.js";

// The web app's wiki views (docs/security-model.md, "docsworth serve"): the sidebar's folders,
// the index of pages, a page's backlinks, history, gone files and sources, a page's neighbours,
// and recently changed. Every list goes through visiblePages; a hidden id and an unknown one
// read the same; what a view draws taints the tab, and only that: a tab reading an internal
// page must still be able to edit it.

const SAM: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };
const DRAFT = { type: "runbook", title: "Drain a Kafka partition", owner_team: "platform", body: "# Drain a Kafka partition\n\n## Steps\n\n1. Pause the consumer.\n", reason: "r" } as const;
const EDIT = { id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" };
const REFUSED = { code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") };

const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();

/** acme with: a security page among the runbooks, a security page linking to the deploy runbook, and an internal page whose title links to a security page. */
const EXTRA: Record<string, string> = {
  "knowledge/runbooks/rotate-keys.md": page({ id: "rb-rotate-keys", title: "Rotate the signing keys", owner_team: "platform", acl: "security", last_verified: "2026-10-20" }),
  "knowledge/security/deploy-notes.md": page({ id: "sec-deploy-notes", title: "Deploy notes", owner_team: "security", acl: "security", last_verified: "2026-10-20" }, "# Deploy notes\n\nSee [the deploy](../runbooks/deploy-production.md).\n"),
  "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Deploy ([key rotation](../security/rotate-db-credentials.md))", type: "guide", owner_team: "devex", last_verified: "2026-10-20" }),
};

function write(root: string, files: Record<string, string>) {
  for (const [p, text] of Object.entries(files)) writeFileSync(join(root, p), text);
}

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  acme = acmeOnGitHub();
  write(acme.root, EXTRA);
  gh = new FakeGitHub("acme/knowledge", "acme", { sam: { login: "sam", teams: ["security"], push: true }, alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
});
const others: (() => void)[] = [];
afterEach(() => {
  acme.cleanup();
  for (const c of others.splice(0)) c();
  resetSourceCaches();
  expect(gh.violations).toEqual([]);
});

const as = (login: string, root = acme.root, fetch = gh.fetch) => new KnowledgeService(root, new IdentityProvider(loadConfig(root), new GitHubClient(login, { fetch })), () => NOW);
const local = (root = acme.root) => new KnowledgeService(root, fixedIdentity(LOCAL_IDENTITY), () => NOW);

/** A second acme copy with `remove`d, for "a hidden id reads like a missing one". */
function without(...remove: string[]) {
  const c = copyAcme();
  write(c.root, EXTRA);
  for (const p of remove) rmSync(join(c.root, p));
  others.push(c.cleanup);
  return c.root;
}

describe("ui_tree: the sidebar's folders", () => {
  it("lists a folder's pages and only the subfolders holding a visible page", async () => {
    const root = await local().uiTree();
    expect(root.dirs).not.toContain("security");
    expect((await as("sam").uiTree()).dirs).toContain("security");
    const runbooks = await local().uiTree({ path: "runbooks" });
    expect(runbooks.pages.map((p) => p.id)).not.toContain("rb-rotate-keys");
    expect(runbooks.others).toBe(0);
  });

  it("with_acl keeps internal pages and that audience's, and counts the rest", async () => {
    const all = await as("sam").uiTree({ path: "runbooks" });
    expect(all.pages.map((p) => p.id)).toContain("rb-rotate-keys");
    const internal = await as("sam").uiTree({ path: "runbooks", with_acl: "internal" });
    expect(internal.pages.map((p) => p.id)).not.toContain("rb-rotate-keys");
    expect(internal.others).toBe(1);
    expect((await as("sam").uiTree({ path: "runbooks", with_acl: "security" })).pages.map((p) => p.id)).toContain("rb-rotate-keys");
  });

  it("a folder listed for one team's pages alone taints with that team, filtered or not", async () => {
    const s = as("sam");
    expect((await s.uiTree({ with_acl: "security" })).dirs).toContain("security");
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("with_acl lists only folders holding a page it keeps; unfiltered, a team's own folder taints", async () => {
    const filtered = as("sam");
    const root = await filtered.uiTree({ with_acl: "internal" });
    expect(root.dirs).not.toContain("security");
    expect(root.others).toBeGreaterThan(0);
    expect(taintOf(filtered)).toEqual([]);
    const all = as("sam");
    expect((await all.uiTree()).dirs).toContain("security");
    expect(taintOf(all)).toEqual(["security"]);
  });

  it("with_acl also leaves out an internal page whose title names another audience's page", async () => {
    write(acme.root, { "knowledge/runbooks/named.md": page({ id: "rb-named", title: "Steps ([keys](../security/rotate-db-credentials.md))", type: "runbook", owner_team: "platform" }) });
    const s = as("sam");
    const r = await s.uiTree({ path: "runbooks", with_acl: "internal" });
    expect(r.pages.map((p) => p.id)).not.toContain("rb-named");
    expect(r.others).toBe(2);
    expect(taintOf(s)).toEqual([]);
    expect((await s.proposeEdit(EDIT)).pr_url).toMatch(/pull\/\d+$/);
  });

  it("keeps the page being read in its folder whatever the filter, and refuses a hidden one as an unknown one", async () => {
    write(acme.root, { "knowledge/runbooks/named.md": page({ id: "rb-named", title: "Steps ([keys](../security/rotate-db-credentials.md))", type: "runbook", owner_team: "platform" }) });
    const r = await as("sam").uiTree({ path: "runbooks", with_acl: "internal", current: "rb-named" });
    expect(r.pages.map((p) => p.id)).toContain("rb-named");
    expect(r.pages.map((p) => p.id)).not.toContain("rb-rotate-keys");
    const hidden = await rejection(local().uiTree({ path: "runbooks", with_acl: "internal", current: "pol-secrets" }));
    const missing = await rejection(local(without("knowledge/security/index.md")).uiTree({ path: "runbooks", with_acl: "internal", current: "pol-secrets" }));
    expect(hidden).toMatchObject({ code: "not_found", message: "no page with id `pol-secrets`" });
    expect({ code: hidden!.code, message: hidden!.message }).toEqual({ code: missing!.code, message: missing!.message });
  });

  it("keeps editing working: a tab that opened the deploy runbook's folder with its audience can still propose an edit to it", async () => {
    const s = as("sam");
    await s.uiTree({ path: "runbooks", with_acl: "internal" });
    expect(taintOf(s)).toEqual([]);
    expect((await s.proposeEdit(EDIT)).pr_url).toMatch(/pull\/\d+$/);
    const t = as("sam");
    await t.uiTree({ path: "runbooks" });
    expect(await rejection(t.proposeEdit(EDIT))).toMatchObject(REFUSED);
  });

  it("answers a folder of hidden pages as it answers one that isn't there, and refuses one outside the root", async () => {
    const hidden = await rejection(local().uiTree({ path: "security" }));
    const missing = await rejection(local(without("knowledge/security/index.md", "knowledge/security/rotate-db-credentials.md", "knowledge/security/deploy-notes.md")).uiTree({ path: "security" }));
    expect(hidden).toMatchObject({ code: "not_found" });
    expect({ code: hidden!.code, message: hidden!.message }).toEqual({ code: missing!.code, message: missing!.message });
    expect(await rejection(local().uiTree({ path: "../.." }))).toMatchObject({ code: "invalid", message: "path must stay inside the knowledge root" });
  });
});

describe("ui_pages: the index", () => {
  it("lists exactly the visible pages, by the title shown", async () => {
    const r = await local().uiPages();
    const visible = loadRepo(acme.root).pages.filter((p) => p.acl === "internal");
    expect(r.pages.map((p) => p.id).sort()).toEqual(visible.map((p) => p.id).sort());
    expect(r.total).toBe(visible.length);
    expect(r.pages.map((p) => p.title)).toEqual([...r.pages.map((p) => p.title)].sort((a, b) => a.localeCompare(b)));
    expect(JSON.stringify(r)).not.toMatch(/rb-rotate-keys|pol-secrets|Rotate database credentials/);
  });

  it("sorts by the title its reader is shown, not the title as written", async () => {
    write(acme.root, {
      "knowledge/runbooks/zebra.md": page({ id: "rb-zebra", title: "[Zebra](../security/rotate-db-credentials.md)", owner_team: "platform" }),
      "knowledge/runbooks/tiger.md": page({ id: "rb-tiger", title: "[Tiger] notes", owner_team: "platform" }),
    });
    const order = (r: Awaited<ReturnType<KnowledgeService["uiPages"]>>) => r.pages.map((p) => p.id).filter((id) => id === "rb-zebra" || id === "rb-tiger");
    // Shown "[restricted page]", it comes before "[Tiger] notes"; as written, "[Zebra]…" after.
    expect(order(await local().uiPages())).toEqual(["rb-zebra", "rb-tiger"]);
    expect(order(await as("sam").uiPages())).toEqual(["rb-tiger", "rb-zebra"]);
  });

  it("filters by type, team, status and folder", async () => {
    const s = local();
    expect((await s.uiPages({ type: "policy" })).pages.every((p) => p.type === "policy")).toBe(true);
    expect((await s.uiPages({ owner_team: "devex" })).pages.every((p) => p.owner_team === "devex")).toBe(true);
    const repo = loadRepo(acme.root);
    const overdue = repo.pages.filter((p) => p.acl === "internal" && p.status !== "deprecated" && pageStatus(p, repo, NOW).sla.state === "overdue").map((p) => p.id);
    expect(overdue.length).toBeGreaterThan(0);
    expect((await s.uiPages({ status: "overdue" })).pages.map((p) => p.id).sort()).toEqual(overdue.sort());
    expect((await s.uiPages({ status: "draft" })).pages.every((p) => p.status === "draft")).toBe(true);
    expect((await s.uiPages({ path: "services" })).pages.every((p) => p.path.startsWith("knowledge/services/"))).toBe(true);
    expect((await s.uiPages({ path: "services/payments" })).pages.length).toBeGreaterThan(0);
    // A folder of hidden pages answers as a missing one: empty.
    expect(await s.uiPages({ path: "security" })).toMatchObject({ pages: [], total: 0 });
    expect(await s.uiPages({ path: "nowhere" })).toMatchObject({ pages: [], total: 0 });
    expect(await rejection(s.uiPages({ path: "../x" }))).toMatchObject({ code: "invalid" });
    expect(await rejection(s.uiPages({ status: "stale" }))).toMatchObject({ code: "invalid", message: "unknown status `stale`" });
  });

  it("dates each page from git, sorts by it, and says why there are no dates outside git", async () => {
    expect(await local().uiPages({ limit: 1 })).toMatchObject({ changed_why: "the served folder isn't a git checkout with commits" });
    const g = gitAt(acme.root);
    g.commit("2026-09-01");
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex" }, "# Titled\n\nchanged\n") });
    g.commit("2026-10-05");
    const r = await local().uiPages({ sort: "changed" });
    expect(r.pages[0]).toMatchObject({ id: "rb-titled", changed: "2026-10-05" });
    expect(r.pages[1]!.changed).toBe("2026-09-01");
    expect(r).not.toHaveProperty("changed_why");
    const due = (await local().uiPages({ sort: "due" })).pages.map((p) => p.due);
    expect(due).toEqual([...due].sort((a, b) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a.localeCompare(b))));
  });

  it("taints with what it returns and no more", async () => {
    const adr = as("sam");
    await adr.uiPages({ type: "adr" });
    expect(await rejection(adr.draftPage(DRAFT))).toBeUndefined();
    const policies = as("sam");
    await policies.uiPages({ type: "policy" });
    expect(await rejection(policies.draftPage(DRAFT))).toMatchObject(REFUSED);
  });
});

describe("ui_backlinks: linked from", () => {
  it("lists the visible pages linking to a page, internal and its own audience's first, the rest counted", async () => {
    const repo = loadRepo(acme.root);
    const deploy = repo.byId.get("rb-deploy-prod")!;
    const linking = repo.pages.filter((p) => p !== deploy && p.links.some((l) => join("/", p.path, "..", l).slice(1).replace(/#.*/, "") === deploy.path));
    const l = await local().uiBacklinks({ id: "rb-deploy-prod" });
    expect(l.pages.map((p) => p.id).sort()).toEqual(linking.filter((p) => p.acl === "internal").map((p) => p.id).sort());
    expect(l.others).toBe(0);
    const s = await as("sam").uiBacklinks({ id: "rb-deploy-prod" });
    expect(s.pages.map((p) => p.id)).not.toContain("sec-deploy-notes");
    expect(s.others).toBe(1);
    expect((await as("sam").uiBacklinks({ id: "rb-deploy-prod", all: true })).pages.map((p) => p.id)).toContain("sec-deploy-notes");
  });

  it("taints with what it lists: the default leaves a tab free to draft, all doesn't", async () => {
    const s = as("sam");
    await s.uiBacklinks({ id: "rb-deploy-prod" });
    expect(await rejection(s.draftPage(DRAFT))).toBeUndefined();
    const t = as("sam");
    await t.uiBacklinks({ id: "rb-deploy-prod", all: true });
    expect(await rejection(t.draftPage(DRAFT))).toMatchObject(REFUSED);
  });
});

describe("a page's own facts, on a team's page and in a session that read nothing else", () => {
  it.each([
    ["ui_byline", (s: KnowledgeService) => s.uiByline({ id: "pol-secrets" })],
    ["ui_links_out", (s: KnowledgeService) => s.uiLinksOut({ id: "pol-secrets" })],
    ["ui_related", (s: KnowledgeService) => s.uiRelated({ id: "pol-secrets" })],
  ])("%s taints it, by default too: an internal draft is refused", async (_name, call) => {
    const s = as("sam");
    await call(s);
    expect(await rejection(s.draftPage(DRAFT))).toMatchObject(REFUSED);
  });
});

describe("every id tool: a hidden id reads like one that isn't there", () => {
  const tools: [string, (s: KnowledgeService) => Promise<unknown>][] = [
    ["ui_backlinks", (s) => s.uiBacklinks({ id: "pol-secrets" })],
    ["ui_history", (s) => s.uiHistory({ id: "pol-secrets" })],
    ["ui_history with a commit", (s) => s.uiHistory({ id: "pol-secrets", commit: "a".repeat(40) })],
    ["ui_history with a version", (s) => s.uiHistory({ id: "pol-secrets", at: "a".repeat(40) })],
    ["ui_history with two", (s) => s.uiHistory({ id: "pol-secrets", from: "a".repeat(40), commit: "b".repeat(40) })],
    ["ui_history with two that don't go together", (s) => s.uiHistory({ id: "pol-secrets", from: "a".repeat(40) })],
    ["ui_history with a malformed commit", (s) => s.uiHistory({ id: "pol-secrets", commit: "abc" })],
    ["ui_byline", (s) => s.uiByline({ id: "pol-secrets" })],
    ["ui_links_out", (s) => s.uiLinksOut({ id: "pol-secrets" })],
    ["ui_related", (s) => s.uiRelated({ id: "pol-secrets" })],
    ["ui_gone", (s) => s.uiGone({ id: "pol-secrets" })],
    ["ui_since_verified", (s) => s.uiSinceVerified({ id: "pol-secrets" })],
    ["ui_sources", (s) => s.uiSources({ id: "pol-secrets" })],
    ["ui_source_change", (s) => s.uiSourceChange({ id: "pol-secrets", source: 0 })],
    ["ui_graph around", (s) => s.uiGraph({ around: "pol-secrets" })],
  ];
  it.each(tools)("%s", async (_name, call) => {
    const hidden = await rejection(call(local()));
    const missing = await rejection(call(local(without("knowledge/security/index.md"))));
    expect(hidden).toMatchObject({ code: "not_found", message: "no page with id `pol-secrets`" });
    expect({ code: hidden!.code, message: hidden!.message }).toEqual({ code: missing!.code, message: missing!.message });
  });
});

describe("ui_graph around: a page and its neighbours", () => {
  it("draws the page, the visible pages it links to and that link to it, and nothing hidden", async () => {
    const g = await local().uiGraph({ around: "rb-deploy-prod" });
    const ids = g.nodes.map((n) => n.id);
    expect(ids).toContain("rb-deploy-prod");
    expect(ids).toContain("rb-deploy-legacy"); // it links there
    expect(ids).toContain("rb-rollback-deploy"); // it links here
    expect(ids).not.toContain("sec-deploy-notes");
    expect(ids.length).toBeLessThan((await local().uiGraph()).nodes.length);
    for (const e of g.edges) expect(ids).toEqual(expect.arrayContaining([e.from, e.to]));
    const s = as("sam");
    expect((await s.uiGraph({ around: "rb-deploy-prod" })).nodes.map((n) => n.id)).toContain("sec-deploy-notes");
    expect(taintOf(s)).toEqual(["security"]);
  });
});

describe("titles: a listing taints with the teams a title it shows names", () => {
  const listings: [string, (s: KnowledgeService) => Promise<unknown>][] = [
    ["list", (s) => s.list({ path: "onboarding" })],
    ["list by type", (s) => s.list({ type: "guide" })],
    // Unfiltered ("Show N more"): with_acl leaves such a page out (its own test).
    ["ui_tree", (s) => s.uiTree({ path: "onboarding" })],
    ["ui_pages", (s) => s.uiPages({ type: "guide" })],
    ["ui_graph", (s) => s.uiGraph({ owner_team: "devex" })],
  ];
  it.each(listings)("%s", async (_name, call) => {
    const s = as("sam");
    await call(s);
    expect(taintOf(s)).toEqual(["security"]);
    expect(await rejection(s.draftPage(DRAFT))).toMatchObject(REFUSED);
  });

  it("stale and the overview's stale list once asked for, where the titled page is stale", async () => {
    write(acme.root, { "knowledge/onboarding/titled.md": readFileSync(join(acme.root, "knowledge/onboarding/titled.md"), "utf8").replace("last_verified: 2026-10-20", "last_verified: 2025-01-01") });
    for (const call of [(s: KnowledgeService) => s.stale({ owner_team: "devex" }), (s: KnowledgeService) => s.uiOverview({ stale_all: true })]) {
      const s = as("sam");
      await call(s);
      expect(taintOf(s)).toContain("security");
    }
  });

  it("not where a response leaves the page out", async () => {
    const s = as("sam");
    await s.uiPages({ type: "adr" });
    await s.uiOverview({ list_limit: 1 });
    await s.uiTree({ path: "decisions" });
    expect(taintOf(s)).toEqual([]);
  });
});

describe("ui_overview: recently changed", () => {
  function dated() {
    const g = gitAt(acme.root);
    g.commit("2026-09-01");
    write(acme.root, { "knowledge/security/deploy-notes.md": `${readFileSync(join(acme.root, "knowledge/security/deploy-notes.md"), "utf8")}\nmore\n` });
    g.commit("2026-10-10");
    write(acme.root, { "knowledge/runbooks/flush-cdn-cache.md": `${readFileSync(join(acme.root, "knowledge/runbooks/flush-cdn-cache.md"), "utf8")}\nmore\n` });
    g.commit("2026-10-01");
    return g;
  }

  it("lists the newest internal pages, counts the team pages it left out, and all of them on asking", async () => {
    dated();
    const o = await as("sam").uiOverview({});
    expect(o.recent![0]).toMatchObject({ id: "rb-flush-cdn", changed: "2026-10-01" });
    expect(o.recent!.every((p) => !["sec-deploy-notes", "rb-rotate-keys", "pol-secrets"].includes(p.id))).toBe(true);
    expect(o.recent).toHaveLength(10);
    expect(o.recent_others).toBeGreaterThan(0);
    const all = await as("sam").uiOverview({ recent_all: true });
    expect(all.recent![0]).toMatchObject({ id: "sec-deploy-notes", changed: "2026-10-10" });
    // Local mode sees no team page either way.
    expect(JSON.stringify((await local().uiOverview({ recent_all: true })).recent)).not.toMatch(/sec-deploy-notes|rb-rotate-keys/);
  });

  it("leaves the landing page free to draft and edit; recent_all doesn't", async () => {
    // The page whose title names a security page is among the newest: left out by the filter.
    dated();
    const s = as("sam");
    await s.uiOverview({ list_limit: 20 });
    expect(await rejection(s.draftPage(DRAFT))).toBeUndefined();
    const t = as("sam");
    await t.uiOverview({ list_limit: 20, recent_all: true });
    expect(await rejection(t.draftPage(DRAFT))).toMatchObject(REFUSED);
  });

  it("says why there's nothing outside git", async () => {
    expect(await local().uiOverview({})).toMatchObject({ recent: [], recent_why: "the served folder isn't a git checkout with commits" });
  });
});

describe("ui_overview: the longest pages your teams own", () => {
  // Sam is on security. Each page's words are its title's and `n` more.
  const long = (id: string, n: number, fm: Record<string, unknown> = {}, extra = "") => page({ id, title: `Page ${id}`, owner_team: "security", ...fm }, `# Page\n\n${Array.from({ length: n - 1 }, (_, i) => `w${i}`).join(" ")}\n${extra}`);
  const PAGES = {
    "knowledge/security/edge.md": long("sec-edge", 1501),
    "knowledge/security/under.md": long("sec-under", 1500),
    "knowledge/security/longest.md": long("sec-longest", 2600, { status: "draft" }),
    // More text, and fewer words: it's words that count.
    "knowledge/security/urls.md": long("sec-urls", 1700, {}, `\n[a](https://acme.example/${"x".repeat(20_000)})\n`),
    "knowledge/security/ours.md": long("sec-ours", 3000, { acl: "security" }),
    "knowledge/security/theirs.md": long("sec-theirs", 3000, { acl: "platform" }),
    "knowledge/security/old.md": long("sec-old", 3000, { status: "deprecated" }),
    "knowledge/security/2026-10-02-outage.md": long("sec-outage", 3000),
    "knowledge/runbooks/not-ours.md": long("rb-not-ours", 3000, { owner_team: "platform" }),
  };
  const ids = (o: { long: { id: string; words: number }[] }) => o.long.map((p) => [p.id, p.words]);

  it("lists those over 1,500 words, longest first: no retired page, record, other team's page, or one for a team, which is counted", async () => {
    write(acme.root, PAGES);
    const o = await as("sam").uiOverview({});
    expect(ids(o)).toEqual([["sec-longest", 2600], ["sec-urls", 1701], ["sec-edge", 1501]]);
    expect(o.long[0]).toMatchObject({ title: "Page sec-longest", owner_team: "security", status: "draft" });
    // The one for platform's eyes is security's, but Sam can't see it: neither listed nor counted.
    expect(o.long_others).toBe(1);
    const asked = await as("sam").uiOverview({ long_all: true });
    expect(ids(asked)[0]).toEqual(["sec-ours", 3000]);
    expect(asked.long_others).toBe(0);
    expect(JSON.stringify([o, asked])).not.toContain("sec-theirs");
    expect(await local().uiOverview({})).toMatchObject({ long: [], long_others: 0 });
  });

  it("leaves the landing page free to draft and edit; long_all doesn't", async () => {
    write(acme.root, PAGES);
    const s = as("sam");
    await s.uiOverview({ list_limit: 20 });
    expect(await rejection(s.draftPage(DRAFT))).toBeUndefined();
    const t = as("sam");
    await t.uiOverview({ list_limit: 20, long_all: true });
    expect(await rejection(t.draftPage(DRAFT))).toMatchObject(REFUSED);
  });

  it("counts the text someone on no team is shown, so a length doesn't say how much a page hides", async () => {
    const hides = (n: number) => long("sec-edge", 1600, {}, `\n[${Array.from({ length: n }, (_, i) => `h${i}`).join(" ")}](hidden.md)\n`);
    const words = async (n: number) => {
      write(acme.root, { "knowledge/security/hidden.md": page({ id: "pay-hidden", title: "Hidden", owner_team: "payments", acl: "payments" }), "knowledge/security/edge.md": hides(n) });
      return ids(await as("sam").uiOverview({}));
    };
    expect(await words(1)).toEqual(await words(400));
  });

  it("lists ten, and finds the longest among more pages than it reads", async () => {
    write(acme.root, Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`knowledge/security/p${i}.md`, long(`sec-p${i}`, 1600 + i * 10)])));
    const s = as("sam");
    const o = await s.uiOverview({ list_limit: 20 });
    expect(ids(o)).toEqual(Array.from({ length: 10 }, (_, i) => [`sec-p${39 - i}`, 1990 - i * 10]));
    // Of the 40, the 30 with the most text were read.
    expect((s as unknown as { loaded: { lengths: Map<unknown, number> } }).loaded.lengths.size).toBe(30);
  });

  it("shows on asking each one it counted, though everyone's are all longer, and still shows those", async () => {
    write(acme.root, { ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`knowledge/security/p${i}.md`, long(`sec-p${i}`, 3000 + i)])), "knowledge/security/ours.md": long("sec-ours", 1600, { acl: "security" }) });
    const o = await as("sam").uiOverview({ list_limit: 20 });
    expect([o.long.length, o.long_others]).toEqual([10, 1]);
    const asked = await as("sam").uiOverview({ list_limit: 20, long_all: true });
    expect([ids(asked), asked.long_others]).toEqual([[...ids(o), ["sec-ours", 1600]], 0]);
  });

  it("finds a long page in Japanese, whose characters are each a word, among more English ones than it reads", async () => {
    write(acme.root, { ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`knowledge/security/p${i}.md`, long(`sec-p${i}`, 1600)])), "knowledge/security/ja.md": page({ id: "sec-ja", title: "Ja", owner_team: "security" }, `${"\u624b\u9806\u3092".repeat(1700)}\n`) });
    expect(ids(await as("sam").uiOverview({}))[0]).toEqual(["sec-ja", 5100]);
  });
});

describe("ui_overview: drafts your teams own", () => {
  // Sam is on security. Security owns two internal drafts, one for its own audience, and one for
  // platform's, which Sam can't see; platform owns another. Acme's own draft is payments'. The
  // first two files sort the other way from their titles: ordering by title isn't by path.
  const DRAFTS = {
    purge: ["knowledge/security/dlq-purge.md", page({ id: "sec-purge-dlq", title: "Purge a dead-letter queue", owner_team: "security", status: "draft" })],
    rotate: ["knowledge/security/certs-rotate.md", page({ id: "sec-rotate-tls", title: "Rotate the TLS certificates", owner_team: "security", status: "draft" })],
    vault: ["knowledge/security/vault-audit.md", page({ id: "sec-vault-audit", title: "Audit the vault", owner_team: "security", acl: "security", status: "draft" })],
    hidden: ["knowledge/security/hidden-draft.md", page({ id: "sec-hidden-draft", title: "A draft for platform's eyes", owner_team: "security", acl: "platform", status: "draft" })],
    scale: ["knowledge/runbooks/scale-workers.md", page({ id: "rb-scale-workers", title: "Scale the workers", owner_team: "platform", status: "draft" })],
  } as const;
  const all = (...keys: (keyof typeof DRAFTS)[]) => Object.fromEntries(keys.map((k) => DRAFTS[k]));
  const ids = (o: { drafts?: { id: string }[] }) => o.drafts?.map((p) => p.id);

  /** The drafts committed on their own days: newest last, so the order by date isn't the order by title. */
  function dated() {
    const g = gitAt(acme.root);
    g.commit("2026-09-01");
    write(acme.root, all("purge", "hidden", "scale"));
    g.commit("2026-10-05");
    write(acme.root, all("rotate"));
    g.commit("2026-10-12");
    write(acme.root, all("vault"));
    g.commit("2026-10-20");
    return g;
  }

  it("lists the drafts your teams own, newest first, and no other team's", async () => {
    dated();
    const o = await as("sam").uiOverview({});
    expect(o.drafts).toEqual([
      expect.objectContaining({ id: "sec-rotate-tls", title: "Rotate the TLS certificates", owner_team: "security", status: "draft", changed: "2026-10-12" }),
      expect.objectContaining({ id: "sec-purge-dlq", changed: "2026-10-05" }),
    ]);
    expect(o.drafts_total).toBe(2);
    expect(ids(await as("alice").uiOverview({}))).toEqual(["rb-scale-workers"]);
  });

  it("leaves out a draft for its team's eyes, counts it, and lists it on asking", async () => {
    dated();
    const o = await as("sam").uiOverview({});
    expect(ids(o)).not.toContain("sec-vault-audit");
    // The draft for platform's audience is security's, but Sam can't see it: neither listed nor counted.
    expect(o.drafts_others).toBe(1);
    const asked = await as("sam").uiOverview({ drafts_all: true });
    expect(ids(asked)).toEqual(["sec-vault-audit", "sec-rotate-tls", "sec-purge-dlq"]);
    expect(asked.drafts_others).toBe(0);
    expect(JSON.stringify(asked)).not.toContain("sec-hidden-draft");
  });

  it("leaves the landing page free to draft and edit; drafts_all doesn't", async () => {
    dated();
    const s = as("sam");
    await s.uiOverview({ list_limit: 20 });
    expect(await rejection(s.draftPage(DRAFT))).toBeUndefined();
    const t = as("sam");
    await t.uiOverview({ list_limit: 20, drafts_all: true });
    expect(await rejection(t.draftPage(DRAFT))).toMatchObject(REFUSED);
  });

  it("keeps to list_limit, saying how many there are", async () => {
    dated();
    const o = await as("sam").uiOverview({ list_limit: 1 });
    expect([ids(o), o.drafts_total]).toEqual([["sec-rotate-tls"], 2]);
  });

  it("orders by title with no dates, outside git", async () => {
    write(acme.root, all("purge", "rotate", "scale"));
    const o = await as("sam").uiOverview({});
    expect(ids(o)).toEqual(["sec-purge-dlq", "sec-rotate-tls"]);
    expect(o.drafts![0]).not.toHaveProperty("changed");
  });

  it("in local mode, lists only the teams in the person's own file", async () => {
    write(acme.root, all("purge", "scale"));
    expect([ids(await local().uiOverview({})), (await local().uiOverview({})).drafts_others]).toEqual([[], 0]);
    const mine = new KnowledgeService(acme.root, fixedIdentity({ mode: "local", login: "me", teams: new Set(["security"]), repoAccess: true, canWrite: true }), () => NOW);
    expect(ids(await mine.uiOverview({}))).toEqual(["sec-purge-dlq"]);
  });
});

describe("the editing case end to end", () => {
  it("a tab that opened the overview, then the deploy runbook and its rail, can propose an edit to it", async () => {
    const g = gitAt(acme.root);
    g.commit("2026-09-01");
    const s = as("sam");
    await s.uiOverview({ list_limit: 20 });
    await s.uiTree({ with_acl: "internal" });
    await s.uiPage({ id: "rb-deploy-prod" });
    await s.uiTree({ path: "runbooks", with_acl: "internal" });
    await s.uiBacklinks({ id: "rb-deploy-prod" });
    await s.uiHistory({ id: "rb-deploy-prod", limit: 5 });
    await s.uiGone({ id: "rb-deploy-prod" });
    await s.uiSources({ id: "rb-deploy-prod" });
    expect(taintOf(s)).toEqual([]);
    expect((await s.proposeEdit(EDIT)).pr_url).toMatch(/pull\/\d+$/);
  });
});

describe("ui_gone", () => {
  it("reports a deleted file named in the page as its reader sees it, and nothing a hidden link names", async () => {
    write(acme.root, {
      "knowledge/onboarding/titled.md": page(
        { id: "rb-titled", title: "Titled", owner_team: "platform" },
        "# Titled\n\nUses `src/payments/charge.ts`. See [the `src/payments/keys.ts` runbook](../security/rotate-db-credentials.md).\n",
      ),
    });
    const g = gitAt(acme.root);
    g.write({ "src/payments/charge.ts": "c", "src/payments/keys.ts": "k" });
    g.commit("2026-09-01");
    g.remove("src/payments/charge.ts", "src/payments/keys.ts");
    const gone = g.commit("2026-10-01");
    expect(await local().uiGone({ id: "rb-titled" })).toEqual({ checked: true, files: [{ path: "src/payments/charge.ts", removed: "2026-10-01", commit: gone.slice(0, 7) }], undated: false });
    // sam sees the link, and so its file: a security page named it, so the tab is tainted.
    const sam = as("sam");
    const forSam = await sam.uiGone({ id: "rb-titled" });
    expect(forSam.checked && forSam.files.map((f) => f.path)).toEqual(["src/payments/charge.ts", "src/payments/keys.ts"]);
    expect(taintOf(sam)).toEqual(["security"]);
  });

  it("reports a command's script from the page as its reader sees it, and none from a line redaction took", async () => {
    write(acme.root, {
      "knowledge/onboarding/titled.md": page(
        { id: "rb-titled", title: "Titled", owner_team: "platform" },
        "# Titled\n\n```sh\nsh src/payments/charge.sh\n```\n\n[Rotate with\n`src/payments/keys.sh`](../security/rotate-db-credentials.md):\n\n```sh\ncat knowledge/security/src/payments/dump.sh knowledge/security/rotate-db-credentials.md\n```\n",
      ),
    });
    const g = gitAt(acme.root);
    g.write({ "src/payments/charge.sh": "c", "src/payments/keys.sh": "k", "knowledge/security/src/payments/dump.sh": "d" });
    g.commit("2026-09-01");
    g.remove("src/payments/charge.sh", "src/payments/keys.sh", "knowledge/security/src/payments/dump.sh");
    g.commit("2026-10-01");
    const files = async (s: KnowledgeService) => {
      const got = await s.uiGone({ id: "rb-titled" });
      return got.checked && got.files.map((f) => f.path).sort();
    };
    expect((await local().uiPage({ id: "rb-titled" })).content).not.toMatch(/dump\.sh|keys\.sh/);
    expect(await files(local())).toEqual(["src/payments/charge.sh"]);
    expect(await files(as("sam"))).toEqual(["knowledge/security/src/payments/dump.sh", "src/payments/charge.sh", "src/payments/keys.sh"]);
  });

  it("dates a reference by its line in the page's file, as freshness does", async () => {
    const line = "Uses `src/payments/charge.ts`.";
    const titled = (body: string) => ({ "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", owner_team: "platform" }, body) });
    write(acme.root, titled(`# Titled\n\n${line}\n`));
    const g = gitAt(acme.root);
    g.write({ "src/payments/charge.ts": "c" });
    g.commit("2026-09-01");
    g.remove("src/payments/charge.ts");
    const gone = g.commit("2026-10-01");
    // The page's newest change came after the file went: only its line's date finds it.
    write(acme.root, titled(`# Titled\n\nIntro.\n\n${line}\n`));
    g.commit("2026-10-15");
    expect(await local().uiGone({ id: "rb-titled" })).toEqual({ checked: true, files: [{ path: "src/payments/charge.ts", removed: "2026-10-01", commit: gone.slice(0, 7) }], undated: false });
  });

  it("says why it couldn't check outside git, where nothing is said of what changed since", async () => {
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", owner_team: "platform" }, "# Titled\n\nUses `knowledge/x.sh`.\n"), "knowledge/x.sh": "c" });
    expect(await local().uiSinceVerified({ id: "rb-titled" })).toEqual({ since: null });
    expect(await local().uiGone({ id: "rb-deploy-prod" })).toEqual({ checked: false, why: "the served folder isn't a git checkout with commits" });
  });
});

describe("ui_sources", () => {
  function withSources() {
    const fake = new FakeSourceRepos();
    fake.add("acme/payments", { id: 10 });
    fake.add("acme/knowledge", { id: FAKE_REPO_ID });
    const old = fake.commit("acme/payments", { "docs/a.md": "A", "docs/b.md": "B" });
    fake.commit("acme/payments", { "docs/a.md": "A", "docs/b.md": "B2" });
    fake.rename("acme/old-name", "acme/knowledge");
    gh.sources = fake;
    const sources = [
      { repo: "acme/payments", path: "docs/a.md", commit: old },
      { repo: "acme/payments", path: "docs/b.md", commit: old },
      { repo: "acme/old-name", path: "knowledge/security/index.md", commit: old },
    ];
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex", sources }) });
    return { fake, old };
  }

  it("in local mode, says it needs GitHub, with the count and no repository or path", async () => {
    withSources();
    const r = await local().uiSources({ id: "rb-titled" });
    expect(r).toEqual({ checked: false, count: 3, problem: false, why: "reading sources needs GitHub mode, github.repo in .knowledge/config.yaml, and a token" });
    expect(await local().uiSources({ id: "rb-deploy-prod" })).toEqual({ checked: true, sources: [], problem: false });
  });

  it("says each file's state, naming a repository and path only once it's confirmed as one a page may name", async () => {
    const { old } = withSources();
    const r = await as("sam").uiSources({ id: "rb-titled" });
    expect(r.checked).toBe(true);
    expect(r.sources).toEqual([
      // No git here to say whether anyone checked the page against it: neither yes nor no.
      { repo: "acme/payments", path: "docs/a.md", commit: old.slice(0, 7), state: "unchanged", checked: null, day: "2025-01-01" },
      expect.objectContaining({ repo: "acme/payments", path: "docs/b.md", state: "changed", change: "modified", checked: null }),
      { state: "unchecked", reason: "it's in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files" },
    ]);
    expect(JSON.stringify(r)).not.toMatch(/knowledge\/security|old-name|"title"/);
  });

  it("keeps reads per caller: a second look reads no commit or tree, another login reads its own, and a page's new sources miss", async () => {
    const { fake, old } = withSources();
    await as("sam").uiSources({ id: "rb-titled" });
    const n = fake.requests.length;
    await as("sam").uiSources({ id: "rb-titled" });
    expect(fake.requests.slice(n).filter((q) => /\/git\/(commits|trees)\//.test(q))).toEqual([]);
    const m = fake.requests.length;
    await as("alice").uiSources({ id: "rb-titled" });
    expect(fake.requests.slice(m).some((q) => /\/git\/commits\//.test(q))).toBe(true);
    const third = fake.commit("acme/payments", { "docs/a.md": "A3", "docs/c.md": "C" });
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex", sources: [{ repo: "acme/payments", path: "docs/c.md", commit: third }] }) });
    const k = fake.requests.length;
    const again = await as("sam").uiSources({ id: "rb-titled" });
    // The head is kept for five minutes, so the state is as of then; the new pin is read now.
    expect(again.sources).toEqual([expect.objectContaining({ repo: "acme/payments", path: "docs/c.md", commit: third.slice(0, 7) })]);
    expect(fake.requests.slice(k).some((q) => q.includes(third))).toBe(true);
    expect(old).not.toBe(third);
  });

  it("refuses without github.repo, and reports a malformed field by that fact alone", async () => {
    withSources();
    const plain = copyAcme();
    others.push(plain.cleanup);
    write(plain.root, { "knowledge/onboarding/titled.md": readFileSync(join(acme.root, "knowledge/onboarding/titled.md"), "utf8") });
    // A GitHub identity, its client, and no github.repo to confirm a source against.
    const noRepo = new KnowledgeService(plain.root, { get: async () => SAM, fresh: async () => SAM, github: new GitHubClient("sam", { fetch: gh.fetch }) }, () => NOW);
    expect(await noRepo.uiSources({ id: "rb-titled" })).toMatchObject({ checked: false, count: 3 });
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex", sources: "acme/payments" }) });
    expect(await as("sam").uiSources({ id: "rb-titled" })).toEqual({ checked: true, sources: [], problem: true });
  });

  it("ui_source_change gives one changed file's two texts, by its place in that list, under the name that list gave it", async () => {
    const { fake, old } = withSources();
    const listed = (await as("sam").uiSources({ id: "rb-titled" })).sources!;
    const n = fake.requests.length;
    expect(await as("sam").uiSourceChange({ id: "rb-titled", source: 1 })).toEqual({ ...listed[1], before: "B", after: "B2" });
    expect(fake.requests.slice(n).filter((q) => q.includes("/git/blobs/"))).toHaveLength(2);
    // Unchanged by the time it's asked: said, with no text.
    expect(await as("sam").uiSourceChange({ id: "rb-titled", source: 0 })).toEqual({ repo: "acme/payments", path: "docs/a.md", commit: old.slice(0, 7), state: "unchanged", checked: null, day: "2025-01-01" });
  });

  it("ui_source_change says why where a file can't be shown", async () => {
    const { fake } = withSources();
    fake.commit("acme/payments", { "docs/a.md": "A", "docs/b.md": "B\0" });
    const r = await as("sam").uiSourceChange({ id: "rb-titled", source: 1 });
    expect(r).toMatchObject({ path: "docs/b.md", state: "changed", why: "the file isn't UTF-8 text" });
    expect(r).not.toHaveProperty("before");
  });

  it("ui_source_change names no source ui_sources won't, reads nothing of it, and refuses a place the page has none at alike", async () => {
    const { fake } = withSources();
    const r = await as("sam").uiSourceChange({ id: "rb-titled", source: 2 });
    expect(r).toEqual({ state: "unchecked", reason: "it's in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files" });
    expect(fake.requests.some((q) => /\/repos\/acme\/(old-name|knowledge)\/git\//.test(q))).toBe(false);
    const none = { code: "invalid", message: "the page names no such source now: load it again" };
    expect(await rejection(as("sam").uiSourceChange({ id: "rb-titled", source: 3 }))).toMatchObject(none);
    expect(await rejection(as("sam").uiSourceChange({ id: "rb-deploy-prod", source: 0 }))).toMatchObject(none);
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex", sources: "acme/payments" }) });
    expect(await rejection(as("sam").uiSourceChange({ id: "rb-titled", source: 0 }))).toMatchObject(none);
  });

  it("ui_source_change needs what ui_sources needs, and marks the tab with the page as it does", async () => {
    const { fake } = withSources();
    expect(await rejection(local().uiSourceChange({ id: "rb-titled", source: 1 }))).toMatchObject({ code: "unavailable", message: "reading sources needs GitHub mode, github.repo in .knowledge/config.yaml, and a token" });
    expect(fake.requests).toEqual([]);
    const file = join(acme.root, "knowledge/onboarding/titled.md");
    write(acme.root, { "knowledge/onboarding/titled.md": readFileSync(file, "utf8").replace("owner_team: devex", "owner_team: devex\nacl: security") });
    const sam = as("sam");
    await sam.uiSourceChange({ id: "rb-titled", source: 1 });
    expect(taintOf(sam)).toEqual(["security"]);
    // Refused, it marks the tab too: the refusal says how many sources the page has.
    const again = as("sam");
    await rejection(again.uiSourceChange({ id: "rb-titled", source: 9 }));
    expect(taintOf(again)).toEqual(["security"]);
  });

  it.each([
    ["ui_sources", (s: KnowledgeService) => s.uiSources({ id: "rb-titled" })],
    ["ui_source_change", (s: KnowledgeService) => s.uiSourceChange({ id: "rb-titled", source: 1 })],
  ])("%s, where policy refuses reading, asks GitHub nothing of the sources", async (_name, ask) => {
    const { fake } = withSources();
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8")}\npolicy:\n  tools:\n    read: { teams: [] }\n`);
    expect(await rejection(ask(as("sam")))).toMatchObject({ code: "forbidden" });
    // Who's asking is read of the knowledge repo; of the sources' repository, nothing.
    expect(fake.requests.filter((q) => q.includes("/acme/payments"))).toEqual([]);
  });

  it.each([
    ["ui_sources", (s: KnowledgeService) => s.uiSources({ id: "rb-titled" })],
    ["ui_source_change", (s: KnowledgeService) => s.uiSourceChange({ id: "rb-titled", source: 1 })],
  ])("%s answers from one look: a page hidden while GitHub is read is not found", async (_name, ask) => {
    withSources();
    let open!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const began = new Promise<void>((r) => (started = r));
    let paused = false;
    const slow: typeof gh.fetch = async (url, init) => {
      if (!paused && String(url).includes("acme/payments")) {
        paused = true;
        started();
        await gate;
      }
      return gh.fetch(url, init);
    };
    const s = as("alice", acme.root, slow);
    const call = rejection(ask(s));
    // Held at GitHub, after the first look at the page: the change lands between the looks.
    await began;
    write(acme.root, { "knowledge/onboarding/titled.md": readFileSync(join(acme.root, "knowledge/onboarding/titled.md"), "utf8").replace("owner_team: devex", "owner_team: devex\nacl: security") });
    s.invalidate();
    open();
    expect(await call).toMatchObject({ code: "not_found", message: "no page with id `rb-titled`" });
  });
});

/** A runner that holds its first call until `open`: a reload can happen meanwhile. */
function pausing(): { git: GitRunner; open: () => void; started: Promise<void> } {
  let open!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const began = new Promise<void>((r) => (started = r));
  let first = true;
  const hold = async () => {
    if (!first) return;
    first = false;
    started();
    await gate;
  };
  return {
    git: { run: async (cwd, args, opts) => (await hold(), GIT.run(cwd, args, opts)), lines: async (cwd, args, on, sep) => (await hold(), GIT.lines(cwd, args, on, sep)) },
    open,
    started: began,
  };
}

describe("ui_history and mirrored pages", () => {
  it("taints a shown side with a team only a mirrored page it links to is for", async () => {
    const LEGAL = mirrorPage("LEG", "800", "Legal hold procedure", "Hold everything.", { acl: "legal", owner_team: "legal" });
    await writeMirror(acme.root, { LEG: [LEGAL] });
    serveMirror(acme.root);
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex" }, `# Titled\n\nSee [the legal hold](${LEGAL.url}).\n`) });
    const g = gitAt(acme.root);
    const c = g.commit("2026-08-01");
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex" }, "# Titled\n\nNothing now.\n") });
    g.commit("2026-09-01");
    const LEE: Identity = { mode: "github", login: "lee", teams: new Set(["legal"]), repoAccess: true, canWrite: true };
    const s = new KnowledgeService(acme.root, fixedIdentity(LEE), () => NOW);
    const change = (await s.uiHistory({ id: "rb-titled", commit: c })) as unknown as { after: { body: string } };
    expect(change.after.body).toContain("the legal hold");
    expect(taintOf(s)).toEqual(["legal"]);
    expect((await local().uiHistory({ id: "rb-titled", commit: c }) as unknown as { after: { body: string } }).after.body).not.toContain("the legal hold");
  });
});

describe("ui_since_verified", () => {
  const FILES = { "src/charge.ts": "c", "src/keys.ts": "k", "src/plain.ts": "p", "tools/dump.sh": "d\nof it all\n" };
  const titled = (body: string) => ({ "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", owner_team: "platform", last_verified: "2026-09-01" }, `# Titled\n\n${body}\n`) });

  it("tells of the files the page names as its reader sees it, and neither names nor counts one a hidden link does", async () => {
    const g = gitAt(acme.root);
    g.write({ ...FILES, ...titled("Uses `src/charge.ts` and `src/plain.ts`. See [the `src/keys.ts` runbook](../security/rotate-db-credentials.md).") });
    g.commit("2026-09-01");
    g.write({ "src/charge.ts": "c2", "src/keys.ts": "k2" });
    const commit = g.commit("2026-10-01");
    const changed = (path: string) => ({ path, change: "changed", commits: 1, day: "2026-10-01", commit, url: `https://github.com/acme/knowledge/commit/${commit}` });
    expect(await local().uiSinceVerified({ id: "rb-titled" })).toEqual({ since: "2026-09-01", named: 2, busy: [], together: 0, files: [changed("src/charge.ts")] });
    // sam sees the link, and so its file: a security page named it, so the tab is tainted.
    const sam = as("sam");
    expect(await sam.uiSinceVerified({ id: "rb-titled" })).toMatchObject({ named: 3, files: [changed("src/charge.ts"), changed("src/keys.ts")] });
    expect(taintOf(sam)).toEqual(["security"]);
  });

  /** A page only security sees, among pages everyone does. */
  const HIDDEN = "knowledge/onboarding/keys";
  it.each([
    ["by a hidden page's path", "", `${HIDDEN}.md.d/dump.sh`],
    ["among a hidden page's attachments", "", `${HIDDEN}.assets/dump.sh`],
    ["in a folder of hidden pages, where the page's words find it too", "", "knowledge/security/scripts/tools/dump.sh"],
    ["among a hidden page's attachments, in a folder of the checkout", "kb", `${HIDDEN}.assets/dump.sh`],
  ])("says of a file moved out of its reader's sight just what it would had it been deleted, whatever is done to it there: %s", async (_where, dir, to) => {
    const TEXT = FILES["tools/dump.sh"];
    /** The pages at `dir` of a checkout, once the script went `to` there, or nowhere, and what's said to someone on no team after each of three commits. */
    const history = async (to: string | null) => {
      const top = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-since-")));
      others.push(() => rmSync(top, { recursive: true, force: true }));
      const root = join(top, dir);
      cpSync(acme.root, root, { recursive: true });
      const g = gitAt(top);
      g.write(Object.fromEntries(Object.entries({ ...FILES, ...titled("Run `tools/dump.sh`."), [`${HIDDEN}.md`]: page({ id: "keys", title: "Keys", owner_team: "platform", acl: "security" }) }).map(([path, text]) => [join(dir, path), text])));
      g.commit("2026-09-01");
      g.remove(join(dir, "tools/dump.sh"));
      const said: unknown[] = [];
      for (const [n, text] of [TEXT, `${TEXT}more\n`, "nothing alike\n"].entries()) {
        g.write({ "other.txt": `${n}`, ...(to ? { [join(dir, to)]: text } : {}) });
        g.commit(`2026-10-0${n + 1}`);
        const { files, ...rest } = (await local(root).uiSinceVerified({ id: "rb-titled" })) as unknown as { files: { commit: string; url: string }[] };
        said.push({ ...rest, files: files.map(({ commit: _commit, url: _url, ...f }) => f) });
      }
      return { root, g, said };
    };
    const deleted = { since: "2026-09-01", named: 1, busy: [], together: 0, files: [{ path: join(dir, "tools/dump.sh"), change: "removed", commits: 1, day: "2026-10-01" }] };
    expect((await history(null)).said).toEqual([deleted, deleted, deleted]);
    const { root, g, said } = await history(to);
    expect(said).toEqual([deleted, deleted, deleted]);
    // sam sees the pages there: told where it is, unless the page's own words find it. That's the security team's, and so is the tab.
    g.write({ [join(dir, to)]: TEXT });
    g.commit("2026-10-05");
    const sam = as("sam", root);
    const { files } = (await sam.uiSinceVerified({ id: "rb-titled" })) as unknown as { files: { to?: string }[] };
    if (to.endsWith("/tools/dump.sh")) expect(files).toEqual([]);
    else expect([files.map((f) => f.to), taintOf(sam)]).toEqual([[join(dir, to)], ["security"]]);
  }, 120_000);

  it("tells of a file outside the pages' folder by its text alone: it's beside no page of it, whatever its path is like", async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-since-")));
    others.push(() => rmSync(top, { recursive: true, force: true }));
    const root = join(top, "kb");
    cpSync(acme.root, root, { recursive: true });
    const g = gitAt(top);
    // Each is where a hidden page's attachment, or a folder of hidden pages, would be if it were in `kb/`.
    const [attached, inFolder] = ["knowledge/onboarding/keys.assets/run.sh", "knowledge/security/bin/run.sh"];
    // And one whose path has the hidden page's own in it, which redaction would take from any text.
    const byText = "tools/knowledge/onboarding/keys.md.d/parts/one.sh";
    g.write({
      ...Object.fromEntries(Object.entries({ ...titled(`Run \`${attached}\`.\n\nThen \`${inFolder}\`.`), "knowledge/onboarding/keys.md": page({ id: "keys", title: "Keys", owner_team: "platform", acl: "security" }), "knowledge/onboarding/other.md": page({ id: "rb-other", title: "Other", owner_team: "platform", last_verified: "2026-09-01" }, "Run `parts/one.sh`.\n") }).map(([path, text]) => [join("kb", path), text])),
      [attached]: "1\n",
      [inFolder]: "1\n",
      [byText]: "1\n",
    });
    g.commit("2026-09-01");
    g.write({ [attached]: "2\n", [inFolder]: "2\n", [byText]: "2\n" });
    g.commit("2026-10-01");
    const [sam, someone] = [as("sam", root), as("alice", root)];
    for (const s of [sam, someone]) {
      expect(await s.uiSinceVerified({ id: "rb-titled" })).toMatchObject({ named: 2, files: [{ path: attached }, { path: inFolder }] });
      expect(taintOf(s)).toEqual([]);
    }
    expect(await someone.uiSinceVerified({ id: "rb-other" })).toEqual({ since: null });
    expect(await sam.uiSinceVerified({ id: "rb-other" })).toMatchObject({ named: 1, files: [{ path: byText }] });
    expect(taintOf(sam)).toEqual(["security"]);
  });

  it("asks again whom a file is hidden from, where the pages changed while git was read", async () => {
    const g = gitAt(acme.root);
    const keys = (acl: string) => ({ "knowledge/onboarding/keys.md": page({ id: "keys", title: "Keys", owner_team: "platform", acl }) });
    const byText = "tools/knowledge/onboarding/keys.md.d/parts/one.sh";
    g.write({ ...titled("Run `parts/one.sh`."), ...keys("internal"), [byText]: "1\n" });
    g.commit("2026-09-01");
    g.write({ [byText]: "2\n" });
    g.commit("2026-10-01");
    const s = local();
    expect(await s.uiSinceVerified({ id: "rb-titled" })).toMatchObject({ files: [{ path: byText }] });
    const p = pausing();
    (s as unknown as { git: GitRunner }).git = p.git;
    const pending = s.uiSinceVerified({ id: "rb-titled" });
    await p.started;
    write(acme.root, keys("security"));
    s.invalidate();
    p.open();
    expect(await pending).toEqual({ since: null });
  });

  it("taints with the team that alone may know of a file in a folder of its sources, though nothing in it changed", async () => {
    const g = gitAt(acme.root);
    const inIt = "tools/knowledge/onboarding/keys.md.d/run.sh"; // by the path of a page that only security sees
    g.write({
      "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", owner_team: "platform", last_verified: "2026-09-01", sources: [{ repo: "acme/knowledge", path: "tools", commit: "a".repeat(40) }] }, "# Titled\n\nNothing named.\n"),
      "knowledge/onboarding/keys.md": page({ id: "keys", title: "Keys", owner_team: "platform", acl: "security" }),
      "tools/a.sh": "1\n",
      [inIt]: "1\n",
    });
    g.commit("2026-09-01");
    g.write({ "other.txt": "1" });
    g.commit("2026-10-01");
    const same = { since: "2026-09-01", named: 1, folders: 1, files: [], busy: [], together: 0 };
    const [sam, someone] = [as("sam"), as("alice")];
    expect(await sam.uiSinceVerified({ id: "rb-titled" })).toEqual(same);
    expect(await someone.uiSinceVerified({ id: "rb-titled" })).toEqual(same);
    expect([taintOf(sam), taintOf(someone)]).toEqual([["security"], []]);
  });

  it.each<[what: string, body: string, before: Record<string, string>, after: Record<string, string | null>, sams: object, others: object | null]>([
    ["one that moved there, where the page's words find it: `named` alone rests on it", "Run `tools/dump.sh`.", { "tools/dump.sh": "d\n" }, { "tools/dump.sh": null, "knowledge/security/bin/tools/dump.sh": "d\n" }, { named: 1, files: [] }, { named: 1, files: [{ change: "removed" }] }],
    ["one that changed with the page: `together` alone does", "Run `bin/run.sh`.", { "knowledge/security/bin/run.sh": "1\n" }, { "knowledge/security/bin/run.sh": "2\n", "knowledge/onboarding/titled.md": "" }, { named: 1, files: [], together: 1 }, null],
    ["one that makes a path mean two files: that nothing is said does", "Run `bin/run.sh`.", { "src/bin/run.sh": "1\n", "knowledge/security/bin/run.sh": "1\n" }, { "src/bin/run.sh": "2\n" }, { since: null }, { named: 1, files: [{ path: "src/bin/run.sh" }] }],
  ])("taints with the team whose file an answer rests on, told of or not: %s", async (_what, body, before, after, sams, theirs) => {
    const g = gitAt(acme.root);
    g.write({ ...titled(body), ...before });
    g.commit("2026-09-01");
    for (const [path, text] of Object.entries(after)) text === null ? g.remove(path) : g.write({ [path]: text || titled(`${body}\n\nMore.`)[path as never] });
    g.commit("2026-10-01");
    const [sam, someone] = [as("sam"), as("alice")];
    expect(await sam.uiSinceVerified({ id: "rb-titled" })).toMatchObject(sams);
    expect(taintOf(sam)).toEqual(["security"]);
    expect(await someone.uiSinceVerified({ id: "rb-titled" })).toMatchObject(theirs ?? { since: null });
    expect(taintOf(someone)).toEqual([]);
    // No answer says which files it looked at.
    expect(Object.keys(await sam.uiSinceVerified({ id: "rb-titled" }))).not.toContain("seen");
  });

  it("links to the change on GitHub, where the pages are there", async () => {
    const g = gitAt(acme.root);
    g.write({ ...FILES, "src/a b.ts": "1", "src/went.ts": "one\ntwo\n", ...titled("[One](<../../src/a b.ts>), `src/charge.ts`, `src/keys.ts` and `src/went.ts`.") });
    g.commit("2026-09-01");
    g.write({ "src/a b.ts": "2", "src/charge.ts": "c2", "src/keys.ts": "k2" }); // the last, once it's gone, took it
    g.remove("src/went.ts");
    g.write({ "my lib/went.ts": "one\ntwo\n" });
    const once = g.commit("2026-10-01");
    g.write({ "src/a b.ts": "3", "my lib/went.ts": "one\ntwo\nthree\n" });
    g.remove("src/keys.ts");
    const head = g.commit("2026-10-02");
    const got = (await local().uiSinceVerified({ id: "rb-titled" })) as unknown as { files: { path: string; url: string }[] };
    expect(got.files.map((f) => [f.path, f.url])).toEqual([
      ["src/a b.ts", `https://github.com/acme/knowledge/commits/${head}/src/a%20b.ts?since=2026-09-01`],
      ["src/keys.ts", `https://github.com/acme/knowledge/commit/${head}`],
      ["src/charge.ts", `https://github.com/acme/knowledge/commit/${once}`],
      // Its commits where it is: the one that moved it doesn't show what was done after.
      ["src/went.ts", `https://github.com/acme/knowledge/commits/${head}/my%20lib/went.ts?since=2026-09-01`],
    ]);
    const cfg = join(acme.root, ".knowledge/config.yaml");
    // On their own GitHub, where the config says it is.
    writeFileSync(cfg, readFileSync(cfg, "utf8").replace(/^( *)repo: .*$/m, "$&\n$1api_url: https://ghe.example.com/api/v3"));
    expect((await local().uiSinceVerified({ id: "rb-titled" }) as unknown as typeof got).files[2]!.url).toBe(`https://ghe.example.com/acme/knowledge/commit/${once}`);
    writeFileSync(cfg, readFileSync(cfg, "utf8").replace(/^ *repo: .*$/m, ""));
    expect((await local().uiSinceVerified({ id: "rb-titled" }) as unknown as typeof got).files.map((f) => f.url)).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe("ui_gone and ui_history answer under the policy in force when they answer", () => {
  it.each([
    ["ui_gone", (s: KnowledgeService) => s.uiGone({ id: "rb-titled" })],
    ["ui_since_verified", (s: KnowledgeService) => s.uiSinceVerified({ id: "rb-titled" })],
    ["ui_history", (s: KnowledgeService) => s.uiHistory({ id: "rb-titled" })],
  ])("%s: a policy that refuses read while git is read refuses the call", async (_name, call) => {
    // It names a file: of one that names none, git is asked nothing of what changed since.
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex" }, "Run `scripts/x.sh`.\n") });
    gitAt(acme.root).commit("2026-09-01");
    const s = local();
    const p = pausing();
    (s as unknown as { git: GitRunner }).git = p.git;
    const pending = rejection(call(s));
    await p.started;
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8")}\npolicy:\n  tools:\n    read: { teams: [] }\n`);
    s.invalidate();
    p.open();
    expect(await pending).toMatchObject({ code: "forbidden" });
  });
});

describe("ui_pages and ui_overview answer under the policy in force when they answer", () => {
  it.each([
    ["ui_pages", (s: KnowledgeService) => s.uiPages({})],
    ["ui_overview", (s: KnowledgeService) => s.uiOverview({})],
  ])("%s: a policy that refuses list while git is read refuses the call", async (_name, call) => {
    gitAt(acme.root).commit("2026-09-01");
    const s = local();
    const p = pausing();
    (s as unknown as { git: GitRunner }).git = p.git;
    const pending = rejection(call(s));
    await p.started;
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8")}\npolicy:\n  tools:\n    list: { teams: [] }\n`);
    s.invalidate();
    p.open();
    expect(await pending).toMatchObject({ code: "forbidden" });
  });
});

describe("ui_history with a commit answers its refusals after its last await", () => {
  it("a policy that refuses read while git is read refuses, whatever the commit", async () => {
    gitAt(acme.root).commit("2026-09-01");
    const s = local();
    const p = pausing();
    (s as unknown as { git: GitRunner }).git = p.git;
    const pending = rejection(s.uiHistory({ id: "rb-titled", commit: "c".repeat(40) }));
    await p.started;
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8")}\npolicy:\n  tools:\n    read: { teams: [] }\n`);
    s.invalidate();
    p.open();
    expect(await pending).toMatchObject({ code: "forbidden" });
  });

  it("a page hidden while git is read is not found, as an unknown id, whatever the commit", async () => {
    gitAt(acme.root).commit("2026-09-01");
    const s = local();
    const p = pausing();
    (s as unknown as { git: GitRunner }).git = p.git;
    const pending = rejection(s.uiHistory({ id: "rb-titled", commit: "c".repeat(40) }));
    await p.started;
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex", acl: "security" }) });
    s.invalidate();
    p.open();
    expect(await pending).toMatchObject({ code: "not_found", message: "no page with id `rb-titled`" });
  });
});

describe("ui_pages and ui_overview choose their pages after their last await", () => {
  it.each([
    ["ui_pages", (s: KnowledgeService) => s.uiPages({ type: "guide" }).then((r) => JSON.stringify(r))],
    ["ui_overview", (s: KnowledgeService) => s.uiOverview({}).then((r) => JSON.stringify(r))],
  ])("%s: a page hidden while git is read isn't listed", async (_name, call) => {
    // Stale, so the overview would list it.
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex", last_verified: "2025-01-01" }) });
    gitAt(acme.root).commit("2026-09-01");
    expect(await call(local())).toContain("rb-titled");
    const s = local();
    const p = pausing();
    (s as unknown as { git: GitRunner }).git = p.git;
    const pending = call(s);
    await p.started;
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex", last_verified: "2025-01-01", acl: "security" }) });
    s.invalidate();
    p.open();
    expect(await pending).not.toContain("rb-titled");
  });
});

describe("ui_gone and ui_history answer from one look", () => {
  it.each([
    ["ui_gone", (s: KnowledgeService) => s.uiGone({ id: "rb-titled" })],
    ["ui_since_verified", (s: KnowledgeService) => s.uiSinceVerified({ id: "rb-titled" })],
    ["ui_history", (s: KnowledgeService) => s.uiHistory({ id: "rb-titled" })],
  ])("%s: a page hidden while git is read is not found", async (_name, call) => {
    // It names a file: of one that names none, git is asked nothing of what changed since.
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex" }, "Run `scripts/x.sh`.\n") });
    gitAt(acme.root).commit("2026-09-01");
    const s = local();
    const p = pausing();
    (s as unknown as { git: GitRunner }).git = p.git;
    const pending = rejection(call(s));
    await p.started;
    write(acme.root, { "knowledge/onboarding/titled.md": page({ id: "rb-titled", title: "Titled", type: "guide", owner_team: "devex", acl: "security" }) });
    s.invalidate();
    p.open();
    expect(await pending).toMatchObject({ code: "not_found", message: "no page with id `rb-titled`" });
  });
});
