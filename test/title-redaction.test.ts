import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, asPr, fixedIdentity, NOW } from "./helpers.js";

// A title is free text in a page the caller can see, so a hidden page it names reads
// `[restricted page]`, as the same text in the body does: in every answer that shows it,
// in the search index's ranking, and in what `propose_edit` will replace.

const HIDDEN_PATH = "knowledge/security/rotate-db-credentials.md";
// What would name the security-only page alice can't see.
const HIDDEN = ["rb-rotate-db-creds", "rotate-db-credentials", "Rotate database credentials"];
const R = "[restricted page]";

const fm = (lines: string[], body: string) => `---\n${lines.join("\n")}\n---\n${body}`;
const PAGE = (id: string, title: string, verified: string, body: string) =>
  fm([`title: ${JSON.stringify(title)}`, `id: ${id}`, "type: runbook", "status: canonical", "owner_team: platform", `last_verified: ${verified}`, "review_every: 90d"], body);
const FIXTURES: Record<string, string> = {
  // The repro: a title that is a hidden page's path, and the body's identical line. First, as a
  // path in text also takes the lines above it for now (a follow-up of its own).
  "knowledge/runbooks/titled.md": PAGE("rb-titled", `See ${HIDDEN_PATH}`, "2026-10-20", `See ${HIDDEN_PATH}\n\n# Titled\n`),
  // A Markdown link in a title: only the link goes, as in the body.
  "knowledge/runbooks/titled-link.md": PAGE("rb-titled-link", "Rotate [the creds](../security/rotate-db-credentials.md) first", "2026-10-20", "# Titled link\n\nText.\n"),
  // Past its SLA (stale, and search's `excluded`) and due soon (the overview's list).
  "knowledge/runbooks/titled-overdue.md": PAGE("rb-titled-overdue", `Overdue, see ${HIDDEN_PATH}`, "2026-01-05", "# Overdue kestrel\n\nText.\n"),
  "knowledge/runbooks/titled-due.md": PAGE("rb-titled-due", `Due, see ${HIDDEN_PATH}`, "2026-08-10", "# Due otter\n\nText.\n"),
};

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  acme = acmeOnGitHub();
  for (const [path, text] of Object.entries(FIXTURES)) writeFileSync(join(acme.root, path), text);
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      alice: { login: "alice", teams: ["platform"], push: true },
      sam: { login: "sam", teams: ["security"], push: true },
      pat: { login: "pat", teams: ["security", "payments"], push: true },
    },
    acme.root,
  );
});
afterEach(() => {
  acme.cleanup();
  expect(gh.violations).toEqual([]);
});

const service = (token: string) => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch: gh.fetch, sleep: async () => {} })), () => NOW);
const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a refusal");
    },
    (e: { code: string; message: string }) => ({ code: e.code, message: e.message }),
  );
const names = (response: unknown) => HIDDEN.filter((h) => JSON.stringify(response).includes(h));
const titleOf = (entries: { id: string; title: string }[], id: string) => entries.find((e) => e.id === id)?.title;

describe("a title that names a page the caller can't see", () => {
  it("reads `[restricted page]` in `read`, as the same line in the body does", async () => {
    const r = await service("alice").read({ id: "rb-titled" });
    expect(r.content).toBe(`${R}\n\n# Titled\n`);
    expect(r.title).toBe(R);
    expect(names(r)).toEqual([]);
    // Only the link, where the title holds a Markdown link: the body's rule.
    expect((await service("alice").read({ id: "rb-titled-link" })).title).toBe(`Rotate ${R} first`);
  });

  it("reads `[restricted page]` in every other answer that shows it", async () => {
    const s = service("alice");
    const runbooks = await s.list({ path: "runbooks" });
    expect(titleOf(runbooks.pages, "rb-titled")).toBe(R);
    const byType = await s.list({ type: "runbook" });
    expect(titleOf(byType.pages, "rb-titled-link")).toBe(`Rotate ${R} first`);
    const hits = await s.search({ query: "titled" });
    expect(titleOf(hits.results, "rb-titled")).toBe(R);
    // Past its SLA: not citable, so in `excluded`.
    const excluded = await s.search({ query: "overdue kestrel" });
    expect(titleOf(excluded.excluded, "rb-titled-overdue")).toBe(R);
    const stale = await s.stale();
    expect(titleOf(stale.pages, "rb-titled-overdue")).toBe(R);
    const overview = await s.uiOverview();
    expect(titleOf(overview.due_soon, "rb-titled-due")).toBe(R);
    expect(titleOf(overview.stale, "rb-titled-overdue")).toBe(R);
    const graph = await s.uiGraph();
    expect(titleOf(graph.nodes, "rb-titled")).toBe(R);
    const ui = await s.uiPage({ id: "rb-titled" });
    expect(ui.title).toBe(R);
    for (const [what, response] of Object.entries({ runbooks, byType, hits, excluded, stale, overview, graph, ui })) expect(names(response), what).toEqual([]);
  });

  it("shows the title as written to a reader who can see the page it names", async () => {
    const s = service("sam");
    expect((await s.read({ id: "rb-titled" })).title).toBe(`See ${HIDDEN_PATH}`);
    expect(titleOf((await s.list({ path: "runbooks" })).pages, "rb-titled-link")).toBe("Rotate [the creds](../security/rotate-db-credentials.md) first");
    expect(await s.uiPage({ id: "rb-titled" })).not.toHaveProperty("title_redacted");
  });

  it("ranks no page on the hidden page's path in its title", async () => {
    // The title is the only place rb-titled holds these words: its body's line is redacted.
    for (const query of ["rotate db credentials", "rotate-db-credentials"]) {
      const r = await service("alice").search({ query, include_stale: true });
      expect([...r.results, ...r.excluded].map((p) => p.id)).not.toContain("rb-titled");
    }
  });

  it("is said to be redacted in `ui_page`, so the form can lock it", async () => {
    expect(await service("alice").uiPage({ id: "rb-titled" })).toMatchObject({ title: R, title_redacted: true });
    expect(await service("alice").uiPage({ id: "rb-deploy-prod" })).not.toHaveProperty("title_redacted");
  });

  it("taints the session with the team page it names, as a link in the body does", async () => {
    const tainted = { code: "forbidden", message: "this session read pages restricted to @acme/security; propose_edit can only target pages with the same audience (this page is `internal`)" };
    for (const who of ["sam", "pat"]) {
      const s = service(who);
      await s.uiPage({ id: "rb-titled-link" });
      expect(await failure(s.proposeEdit({ id: "rb-deploy-prod", frontmatter: { status: "draft" }, reason: "r" }))).toEqual(tainted);
    }
    expect(gh.createdBranches.size).toBe(0);
  });

  it("can't be replaced from a view that shows it redacted", async () => {
    const s = service("alice");
    const path = "knowledge/runbooks/titled.md";
    const REFUSED = { code: "invalid", message: "this page's title links to a page you can't see, so it can't be replaced from your view" };
    expect(await failure(s.proposeEdit({ id: "rb-titled", frontmatter: { title: "Titled" }, reason: "r" }))).toEqual(REFUSED);
    expect(await failure(s.proposeEdit({ id: "rb-titled", edits: [{ old: "# Titled", new: "# Retitled" }], frontmatter: { title: "Retitled" }, reason: "r" }))).toEqual(REFUSED);
    expect(gh.createdBranches.size).toBe(0);
    // Another field: the title stays byte for byte.
    const r = await s.proposeEdit({ id: "rb-titled", frontmatter: { status: "draft" }, reason: "r" });
    expect(gh.file(path, r.branch)).toBe(gh.file(path)!.replace("status: canonical", "status: draft"));
    // Someone who sees the page it names can.
    const sam = await service("sam").proposeEdit({ id: "rb-titled", frontmatter: { title: "Titled" }, reason: "r" });
    expect(gh.file(path, sam.branch)).toContain("title: Titled\n");
  });

  it("is checked as the default branch has it, not the checkout", async () => {
    const path = "knowledge/runbooks/deploy-production.md";
    // Upstream retitled the page to name the hidden page; alice's copy still has the old title.
    gh.push("main", path, gh.file(path)!.replace(/^title: .*$/m, `title: Deploy, after ${HIDDEN_PATH}`));
    expect(await failure(service("alice").proposeEdit({ id: "rb-deploy-prod", frontmatter: { title: "Deploy" }, reason: "r" }))).toEqual({
      code: "invalid",
      message: "this page's title links to a page you can't see, so it can't be replaced from your view",
    });
  });

  it("reads `[restricted page]` in `check_pr`, on the default branch and in a PR's new page", async () => {
    const s = service("alice");
    const pr = asPr(await s.proposeEdit({ id: "rb-titled", edits: [{ old: "# Titled", new: "# Titled again" }], reason: "r" }));
    const checked = await s.checkPr({ pr_number: pr.pr_number });
    expect(checked.pages).toMatchObject([{ id: "rb-titled", title: R, on_default: true }]);
    // A page only the PR's head has: its title as that page's text.
    const added = "knowledge/runbooks/new-titled.md";
    const n = gh.rawPull({ head: "docsworth/draft/rb-new-titled-20261102T090000-abc123", files: [{ filename: added, status: "added", content: PAGE("rb-new-titled", `New, see ${HIDDEN_PATH}`, "2026-10-20", "# New\n") }] });
    const fresh = await s.checkPr({ pr_number: n });
    expect(fresh.pages).toMatchObject([{ id: "rb-new-titled", title: R, on_default: false }]);
    expect(names(checked)).toEqual([]);
    expect(names(fresh)).toEqual([]);
  });
});

describe("a title, where two pages share an id", () => {
  it("is the listed page's own, never a hidden page's with the same id (Codex branch review)", async () => {
    // Lint refuses a duplicate id, but the loader keeps both pages, and `byId` has the first.
    const SECRET = "Confidential acquisition target";
    writeFileSync(join(acme.root, "knowledge/aaa-dup.md"), PAGE("rb-dup", SECRET, "2026-01-05", "# Secret\n").replace("owner_team: platform", "owner_team: security\nacl: security"));
    writeFileSync(join(acme.root, "knowledge/runbooks/dup.md"), PAGE("rb-dup", "Public dup", "2026-01-05", "# Public dup\n"));
    expect(loadRepo(acme.root).byId.get("rb-dup")).toMatchObject({ title: SECRET, acl: "security" });
    const s = service("alice");
    const stale = await s.stale();
    const overview = await s.uiOverview();
    expect(stale.pages.find((e) => e.path === "knowledge/runbooks/dup.md")).toMatchObject({ title: "Public dup" });
    expect(overview.stale.find((e) => e.path === "knowledge/runbooks/dup.md")).toMatchObject({ title: "Public dup" });
    expect(JSON.stringify([stale, overview])).not.toContain(SECRET);
  });
});

describe("titles shown on a shared load", () => {
  // `docsworth serve` gives every session one load, and each title is redacted once per
  // audience on it: what one audience is shown is never another's.
  const who = (teams: string[]) => fixedIdentity({ mode: "github", login: "u", teams: new Set(teams), repoAccess: true, canWrite: false });

  it("keeps each audience's titles apart", async () => {
    const loader = new RepoLoader(acme.root);
    const on = (teams: string[]) => new KnowledgeService(acme.root, who(teams), () => NOW, loader);
    expect((await on(["security"]).read({ id: "rb-titled" })).title).toBe(`See ${HIDDEN_PATH}`);
    expect((await on(["platform"]).read({ id: "rb-titled" })).title).toBe(R);
    // Teams as given: a team written otherwise sees no team page (`canSee`), so it's another audience.
    expect((await on(["Security"]).read({ id: "rb-titled" })).title).toBe(R);
    expect((await on(["security"]).read({ id: "rb-titled" })).title).toBe(`See ${HIDDEN_PATH}`);
  });
});
