import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import { forgetPrFiles, KnowledgeService, type ToolError } from "../src/core/service.js";
import { FakeGitHub, type RawPullFile } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW, page } from "./helpers.js";

// ui_my_changes: the caller's changes that aren't in yet, for the app's overview. On GitHub, the open
// Docsworth PRs they opened, each by the page it's about; in a folder, the drafts another team's person
// verifies. A PR about no page they can see is neither listed nor counted, and no answer holds a PR's
// title, branch or files.

const DEPLOY = "knowledge/runbooks/deploy-production.md";
const ROLLBACK = "knowledge/runbooks/rollback-deploy.md";
const ROTATE = "knowledge/security/rotate-db-credentials.md";
const NEW = "knowledge/runbooks/brand-new.md";
let n = 0;
const branch = (verb = "propose", id = "rb-deploy-prod") => `docsworth/${verb}/${id}-20261102T090000-${String(++n).padStart(6, "0")}`;

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
const cleanups: (() => void)[] = [];
beforeEach(() => {
  forgetPrFiles();
  acme = acmeOnGitHub();
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      alice: { login: "alice", teams: ["platform"], push: true },
      sam: { login: "sam", teams: ["security"], push: true },
      ben: { login: "ben", teams: [], push: true },
      noprs: { login: "noprs", teams: ["platform"], push: true, noPulls: true },
    },
    acme.root,
  );
});
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  acme.cleanup();
  expect(gh.violations).toEqual([]);
});

const track = (s: KnowledgeService) => {
  cleanups.push(() => s.close());
  return s;
};
const service = (user: string, fetch: typeof gh.fetch = gh.fetch) => track(new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(user, { fetch, sleep: async () => {} })), () => NOW));
const onDisk = (path: string) => readFileSync(join(acme.root, path), "utf8");
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(acme.root, path)), { recursive: true });
  writeFileSync(join(acme.root, path), text);
};
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);
const modified = (path: string): RawPullFile => ({ filename: path, status: "modified", content: `${onDisk(path)}\nMore.\n` });
const added = (path: string, content: string): RawPullFile => ({ filename: path, status: "added", content });
const pull = (user: string, files: RawPullFile[], over: { head?: string; draft?: boolean } = {}) => gh.rawPull({ head: branch(), files, user, ...over });
/** An answer that asked GitHub, whole. */
async function changes(s: KnowledgeService | string, args: { all?: boolean; limit?: number } = {}) {
  const r = await (typeof s === "string" ? service(s) : s).uiMyChanges(args);
  if (!r.checked || "folder" in r) throw new Error(`not asked: ${JSON.stringify(r)}`);
  return r;
}
/** Nothing listed and nothing counted: what someone with no PR is told. */
const NOTHING = { checked: true, changes: [], total: 0, others: 0, truncated: false };

describe("ui_my_changes on GitHub: which pull requests", () => {
  it("lists what the caller opened through Docsworth, the newest first, and says exactly that much of each", async () => {
    const edit = await service("alice").proposeEdit({ id: "rb-deploy-prod", append: "## Notes\n\nMore.", reason: "Words of alice's own" });
    const made = await service("alice").draftPage({ title: "Drain a node", type: "runbook", body: "# Drain a node\n\nSteps.\n", owner_team: "platform", draft: true, reason: "r" });
    const r = await changes("alice");
    expect(r).toEqual({
      checked: true,
      changes: [
        // A page only its PR has: no id, so no link, and none in the audit log.
        { number: (made as { pr_number: number }).pr_number, url: (made as { pr_url: string }).pr_url, kind: "draft", opened: expect.stringMatching(/^2026-11-01T/), draft: true, page: { title: "Drain a node" }, more: 0 },
        { number: (edit as { pr_number: number }).pr_number, url: (edit as { pr_url: string }).pr_url, kind: "propose", opened: expect.stringMatching(/^2026-11-01T/), draft: false, page: { id: "rb-deploy-prod", title: "Deploy to production" }, more: 0 },
      ],
      total: 2,
      others: 0,
      truncated: false,
    });
    expect(JSON.stringify(r)).not.toMatch(/docsworth\/|Words of alice|deploy-production\.md/);
    expect(await changes("sam")).toEqual(NOTHING);
  });

  it("goes by who opened it, and by its shape: another's, a deleted account's, a fork's, and a branch that isn't Docsworth's are none", async () => {
    pull("sam", [modified(DEPLOY)]);
    gh.rawPull({ head: branch(), files: [modified(DEPLOY)], user: null });
    gh.rawPull({ head: branch(), files: [modified(DEPLOY)], user: "alice", headRepoId: 999 });
    pull("alice", [modified(DEPLOY)], { head: "alice/fix-the-deploy-page" });
    expect(await changes("alice")).toEqual(NOTHING);
    const hers = pull("Alice", [modified(DEPLOY)]);
    expect((await changes("alice")).changes.map((c) => c.number)).toEqual([hers]);
  });

  it("reads only the caller's own pull requests' files", async () => {
    pull("sam", [modified(DEPLOY)]);
    const hers = pull("alice", [modified(DEPLOY)]);
    await changes("alice");
    expect(gh.requests.filter((r) => /\/pulls\/\d+\/files$/.test(r.path)).map((r) => r.path)).toEqual([expect.stringMatching(new RegExp(`/pulls/${hers}/files$`))]);
  });

  it("names the page by the PR's files, never its branch: a moved one first, then its attachments' page", async () => {
    const forged = pull("alice", [modified(ROLLBACK)], { head: branch("propose", "rb-deploy-prod") });
    const moved = pull("alice", [modified(ROLLBACK), { filename: "knowledge/runbooks/deploy.md", previous_filename: DEPLOY, status: "renamed", content: onDisk(DEPLOY) }]);
    const split = pull("alice", [modified(ROLLBACK), added("knowledge/runbooks/deploy.md", onDisk(DEPLOY)), { filename: DEPLOY, status: "removed", content: onDisk(DEPLOY) }]);
    const attached = pull("alice", [added("knowledge/runbooks/deploy-production.assets/flow.png", "png")]);
    const r = await changes("alice");
    expect(r.changes.map((c) => [c.number, c.page.id, c.more])).toEqual([
      [attached, "rb-deploy-prod", 0],
      [split, "rb-deploy-prod", 1],
      [moved, "rb-deploy-prod", 1],
      [forged, "rb-rollback-deploy", 0],
    ]);
  });

  it("gives a pull request's address only where it's https", async () => {
    pull("alice", [modified(DEPLOY)]);
    const s = service("alice", async (url, init) => {
      const r = await gh.fetch(url, init);
      return /\/pulls\?/.test(String(url)) ? new Response((await r.text()).replaceAll("https://github.com/", "javascript:"), r) : r;
    });
    expect((await changes(s)).changes.map((c) => [c.number, c.url])).toEqual([[1, null]]);
  });

  it("says GitHub had more than it listed", async () => {
    for (let i = 0; i < 101; i++) pull(i === 100 ? "alice" : "sam", [modified(DEPLOY)]);
    expect(await changes("alice")).toMatchObject({ total: 1, truncated: true });
  });

  it("gives `limit` of how many", async () => {
    for (let i = 0; i < 22; i++) pull("alice", [modified(DEPLOY)]);
    const r = await changes("alice");
    expect([r.changes.length, r.total]).toEqual([20, 22]);
    expect((await changes("alice", { limit: 1000 })).changes).toHaveLength(22);
  });
});

describe("ui_my_changes on GitHub: pages the caller can't see", () => {
  it("neither lists nor counts a PR about them alone, and says nothing of them beside a page they can", async () => {
    pull("alice", [modified(ROTATE)]);
    expect(await changes("alice", { all: true })).toEqual(NOTHING);
    const mixed = pull("alice", [modified(ROTATE), modified(DEPLOY)]);
    expect(await changes("alice", { all: true })).toMatchObject({ changes: [{ number: mixed, page: { id: "rb-deploy-prod" }, more: 0 }], total: 1, others: 0 });
  });

  it("nor one about a file kept beside a page they can't see, under a page they can", async () => {
    const beside = ROTATE.replace(/\.md$/, ".assets/open.md");
    write(beside, page({ id: "open-one", title: "Open" }));
    pull("alice", [added(beside.replace(/\.md$/, ".assets/flow.png"), "png")]);
    expect(await changes("alice", { all: true })).toEqual(NOTHING);
    // The page itself is one they can see.
    const own = pull("alice", [modified(beside)]);
    expect((await changes("alice")).changes.map((c) => [c.number, c.page.id])).toEqual([[own, "open-one"]]);
  });

  it("nor a new page for a team they aren't on, one that isn't a page, or one over the size a page can be", async () => {
    pull("alice", [added(NEW, page({ id: "new", acl: "security", owner_team: "security" }))]);
    pull("alice", [added(NEW, "No frontmatter.\n")]);
    pull("alice", [added(NEW, page({ id: "new" }, "x".repeat(1024 * 1024 + 1)))]);
    pull("alice", [added("README.md", page({ id: "outside" }))]);
    expect(await changes("alice", { all: true })).toEqual(NOTHING);
  });

  it("shows a new page's title as its reader may see it", async () => {
    pull("alice", [added(NEW, page({ id: "new", title: "After [rotation](../security/rotate-db-credentials.md)" }))]);
    expect((await changes("alice")).changes.map((c) => c.page)).toEqual([{ title: "After [restricted page]" }]);
  });

  // A page of a team they've left, which their own PR moved and opened up: its head is for everyone.
  const opened = () => onDisk(ROTATE).replace(/^acl: security$/m, "acl: internal");
  it.each([
    ["a rename", () => [{ filename: NEW, previous_filename: ROTATE, status: "renamed", content: opened() }]],
    ["a deletion and an addition", () => [{ filename: ROTATE, status: "removed", content: onDisk(ROTATE) }, added(NEW, opened())]],
    ["a deletion and an addition, its id changed", () => [{ filename: ROTATE, status: "removed", content: onDisk(ROTATE) }, added(NEW, opened().replace(/^id: .*$/m, "id: another"))]],
    ["an addition alone, by its id", () => [added(NEW, opened())]],
    ["a copy with another id, and the original's attachment moved to it", () => [{ filename: NEW.replace(/\.md$/, ".assets/flow.png"), previous_filename: ROTATE.replace(/\.md$/, ".assets/flow.png"), status: "renamed", content: "png" }, added(NEW, opened().replace(/^id: .*$/m, "id: another"))]],
    ["the original left as a stub, and a copy with another id", () => [modified(ROTATE), added(NEW, opened().replace(/^id: .*$/m, "id: another"))]],
  ] as [string, () => RawPullFile[]][])("gives no title of a hidden page its PR moves and opens: %s", async (_what, files) => {
    expect(opened()).toMatch(/^acl: internal$/m);
    pull("alice", files());
    expect(await changes("alice", { all: true })).toEqual(NOTHING);
  });

  it("lists a new page beside one the PR moves, or whose attachment it changes, when that's a page they can see", async () => {
    pull("alice", [modified("CODEOWNERS"), { ...added(DEPLOY.replace(/\.md$/, ".assets/flow.png"), "png"), status: "modified" }, { filename: "knowledge/runbooks/deploys.md", previous_filename: DEPLOY, status: "renamed", content: onDisk(DEPLOY) }, added(NEW, page({ id: "brand-new", title: "Brand new" }))]);
    expect((await changes("alice")).changes.map((c) => [c.page, c.more])).toEqual([[{ title: "Brand new" }, 1]]);
  });

  it("nor once its original has left the default branch, when nothing there says what it was", async () => {
    const files = { renamed: [{ filename: NEW, previous_filename: ROTATE, status: "renamed", content: opened() }], split: [{ filename: ROTATE, status: "removed", content: onDisk(ROTATE) }, added(NEW, opened())] } as Record<string, RawPullFile[]>;
    pull("alice", files.renamed!);
    pull("alice", files.split!);
    rmSync(join(acme.root, ROTATE));
    expect(await changes("alice", { all: true })).toEqual(NOTHING);
  });

  it("nor of one whose file doesn't load, by its path or its id", async () => {
    write("knowledge/runbooks/broken.md", "---\ntitle: Broken\nid: broken-page\n---\nx\n");
    pull("alice", [{ filename: "knowledge/runbooks/broken.md", status: "removed", content: "x" }, added(NEW, page({ id: "mended", title: "Mended" }))]);
    pull("alice", [added("knowledge/runbooks/broken.md", page({ id: "mended", title: "Mended" }))]);
    pull("alice", [added(NEW, page({ id: "broken-page", title: "Mended" }))]);
    expect(await changes("alice", { all: true })).toEqual(NOTHING);
  });

  it("reads who may see what after GitHub's last answer", async () => {
    pull("alice", [modified(DEPLOY)]);
    const s = service("alice", async (url, init) => {
      const r = await gh.fetch(url, init);
      if (/\/files/.test(String(url))) {
        write(DEPLOY, onDisk(DEPLOY).replace(/^acl: .*\n/m, "").replace(/^type:/m, "acl: security\ntype:"));
        (s as unknown as { loader: { invalidate(): void } }).loader.invalidate();
      }
      return r;
    });
    expect(await changes(s, { all: true })).toEqual(NOTHING);
  });

  it("nor of a new page where a page they can't see has come to be since", async () => {
    pull("alice", [added(ROTATE, page({ id: "mine", title: "Mine" }))]);
    expect(await changes("alice", { all: true })).toEqual(NOTHING);
  });

  it("asks GitHub for no pull request where the policy refuses `read`", async () => {
    pull("alice", [modified(DEPLOY)]);
    write(".knowledge/config.yaml", `${onDisk(".knowledge/config.yaml")}\npolicy:\n  tools:\n    read:\n      teams: [security]\n`);
    const asked: string[] = [];
    const s = service("alice", (url, init) => (asked.push(String(url)), gh.fetch(url, init)));
    expect(await rejection(s.uiMyChanges())).toMatchObject({ code: "forbidden" });
    expect(asked.filter((u) => u.includes("/pulls"))).toEqual([]);
  });

  it("asks the policy again after GitHub's last answer", async () => {
    pull("alice", [modified(DEPLOY)]);
    const s = service("alice", async (url, init) => {
      const r = await gh.fetch(url, init);
      if (/\/files/.test(String(url))) {
        const config = ".knowledge/config.yaml";
        write(config, `${onDisk(config)}\npolicy:\n  tools:\n    read:\n      teams: [security]\n`);
        (s as unknown as { loader: { invalidate(): void } }).loader.invalidate();
      }
      return r;
    });
    expect(await rejection(s.uiMyChanges())).toMatchObject({ code: "forbidden" });
  });

  it("answers as it would with the hidden page never written", async () => {
    pull("sam", [modified(ROTATE)]);
    pull("alice", [modified(ROTATE)]);
    pull("alice", [modified(DEPLOY)]);
    const there = await changes("alice", { all: true });
    rmSync(join(acme.root, ROTATE));
    expect(await changes("alice", { all: true })).toEqual(there);
  });
});

describe("ui_my_changes on GitHub: what's shown unasked", () => {
  it("lists only PRs about everyone's pages, counting the rest, and taints with what `all` shows", async () => {
    write("knowledge/onboarding/titled.md", page({ id: "titled", title: "After [rotation](../security/rotate-db-credentials.md)" }));
    const plain = pull("sam", [modified(DEPLOY)]);
    const theirs = pull("sam", [modified(ROTATE)]);
    const both = pull("sam", [modified(DEPLOY), modified(ROTATE)]);
    const titled = pull("sam", [modified("knowledge/onboarding/titled.md")]);
    const fresh = pull("sam", [added(NEW, page({ id: "new", acl: "security", owner_team: "security" }))]);
    const s = service("sam");
    const own = await changes(s);
    expect(own.changes.map((c) => c.number)).toEqual([plain]);
    expect(own).toMatchObject({ total: 1, others: 4 });
    expect(taintOf(s)).toEqual([]);
    const all = await changes(s, { all: true });
    expect(all.changes.map((c) => c.number)).toEqual([fresh, titled, both, theirs, plain]);
    expect(all.others).toBe(0);
    expect(taintOf(s)).toEqual(["security"]);
  });

  it.each([
    ["a page's own audience", () => [modified(ROTATE)]],
    ["a page only counted beside the one named", () => [modified(DEPLOY), modified(ROTATE)]],
    ["a new page's audience", () => [added(NEW, page({ id: "new", acl: "security", owner_team: "security" }))]],
    ["a new page's title", () => [added(NEW, page({ id: "new", title: "After [rotation](../security/rotate-db-credentials.md)" }))]],
  ] as [string, () => RawPullFile[]][])("taints with %s", async (_what, files) => {
    pull("sam", files());
    const s = service("sam");
    expect(await changes(s)).toMatchObject({ total: 0, others: 1 });
    expect(taintOf(s)).toEqual([]);
    await changes(s, { all: true });
    expect(taintOf(s)).toEqual(["security"]);
  });
});

describe("ui_my_changes where GitHub can't say", () => {
  it("says why: a token that can't read pull requests, and no GitHub to ask", async () => {
    expect(await service("noprs").uiMyChanges()).toEqual({ checked: false, why: "your token can't read pull requests in acme/knowledge: grant it Pull requests: read" });
    const nobody = track(new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW));
    expect(await nobody.uiMyChanges()).toEqual({ checked: false, why: "open pull requests need github.repo in .knowledge/config.yaml and a GitHub token" });
  });

  it("names the permission that's missing: a new page's text is the repository's contents", async () => {
    pull("alice", [added(NEW, page({ id: "brand-new", title: "Brand new" }))]);
    const s = service("alice", async (url, init) => (/\/git\/blobs\//.test(String(url)) ? new Response("{}", { status: 403 }) : gh.fetch(url, init)));
    expect(await s.uiMyChanges()).toEqual({ checked: false, why: "your token can't read contents in acme/knowledge: grant it Contents: read" });
  });

  it("fails with a fixed message when GitHub doesn't answer, naming no path of its API", async () => {
    pull("alice", [modified(DEPLOY)]);
    const s = service("alice", async (url, init) => (/\/pulls\b/.test(String(url)) ? new Response("{}", { status: 502 }) : gh.fetch(url, init)));
    expect(await rejection(s.uiMyChanges())).toMatchObject({ code: "unavailable", message: "GitHub didn't answer while listing open pull requests; try again" });
  });
});

describe("ui_my_changes: what waits for the caller's review", () => {
  // Alice is on platform, which owns the runbooks. Ben, on no team, and Sam, on security, open what she reviews.
  type Row = { number: number; page: { id?: string; title: string }; more: number; by: string | null };
  type Reviews = { checked: true; changes: Row[]; total: number; others: number };
  async function reviews(s: KnowledgeService | string, args: { reviews_all?: boolean; reviews_limit?: number } = {}): Promise<Reviews> {
    const r = await (typeof s === "string" ? service(s) : s).uiMyChanges({ reviews: true, ...args });
    if (!r.checked || "folder" in r || !r.reviews?.checked) throw new Error(`not asked: ${JSON.stringify(r)}`);
    return r.reviews;
  }
  const NONE = { checked: true, changes: [], total: 0, others: 0 };
  const platform = (over: Record<string, unknown> = {}) => page({ id: "new", title: "Brand new", owner_team: "platform", ...over });

  it("is the open pull requests others made on pages the caller's teams own, each said by that much and who opened it", async () => {
    const edit = pull("ben", [modified(DEPLOY)]);
    pull("sam", [modified("knowledge/onboarding/on-call.md")]); // devex's
    const fresh = pull("sam", [added(NEW, platform())], { draft: true });
    const hers = pull("alice", [modified(DEPLOY)]);
    const r = await service("alice").uiMyChanges({ reviews: true });
    expect(r).toEqual({
      checked: true,
      changes: [{ number: hers, url: expect.stringMatching(/^https:/), kind: "propose", opened: expect.stringMatching(/^2026-/), draft: false, page: { id: "rb-deploy-prod", title: "Deploy to production" }, more: 0 }],
      total: 1,
      others: 0,
      truncated: false,
      reviews: {
        checked: true,
        changes: [
          { number: fresh, url: expect.stringMatching(/^https:/), kind: "propose", opened: expect.stringMatching(/^2026-/), draft: true, page: { title: "Brand new" }, more: 0, by: "sam" },
          { number: edit, url: expect.stringMatching(/^https:/), kind: "propose", opened: expect.stringMatching(/^2026-/), draft: false, page: { id: "rb-deploy-prod", title: "Deploy to production" }, more: 0, by: "ben" },
        ],
        total: 2,
        others: 0,
      },
    });
    expect(JSON.stringify(r)).not.toMatch(/docsworth\/|deploy-production\.md/);
  });

  it("isn't the caller's own, however GitHub writes their name, nor one a deleted account's name could make theirs", async () => {
    pull("ALICE", [modified(DEPLOY)]);
    const gone = gh.rawPull({ head: branch(), files: [modified(DEPLOY)], user: null });
    expect((await reviews("alice")).changes.map((c) => [c.number, c.by])).toEqual([[gone, null]]);
  });

  it("goes by a pull request's shape and its files, never its branch, and names the page the team owns first", async () => {
    gh.rawPull({ head: branch(), files: [modified(DEPLOY)], user: "ben", headRepoId: 999 });
    pull("ben", [modified(DEPLOY)], { head: "ben/fix-the-deploy-page" });
    pull("ben", [modified("knowledge/onboarding/on-call.md")], { head: branch("propose", "rb-deploy-prod") });
    const both = pull("ben", [modified("knowledge/onboarding/on-call.md"), modified(DEPLOY)]);
    expect((await reviews("alice")).changes.map((c) => [c.number, c.page.id, c.more])).toEqual([[both, "rb-deploy-prod", 1]]);
  });

  it("says nothing for someone on no team, and reads no one else's files for them, nor for anyone who didn't ask", async () => {
    pull("sam", [modified(DEPLOY)]);
    const files = () => gh.requests.filter((r) => /\/pulls\/\d+\/files$/.test(r.path)).length;
    expect(await service("ben").uiMyChanges({ reviews: true })).toEqual(NOTHING);
    expect(await service("alice").uiMyChanges()).toEqual(NOTHING);
    expect(files()).toBe(0);
    expect((await reviews("alice")).total).toBe(1);
    expect(files()).toBe(1);
  });

  it("neither lists nor counts one about pages the caller can't see, and says nothing of them beside one they can", async () => {
    pull("ben", [modified(ROTATE)]);
    pull("ben", [added(NEW, platform({ acl: "security" }))]);
    expect(await reviews("alice", { reviews_all: true })).toEqual(NONE);
    const mixed = pull("ben", [modified(ROTATE), modified(DEPLOY)]);
    expect(await reviews("alice", { reviews_all: true })).toMatchObject({ changes: [{ number: mixed, page: { id: "rb-deploy-prod" }, more: 0 }], total: 1, others: 0 });
  });

  // A page of security's which someone's pull request moves, opens to everyone and gives to platform.
  const opened = () => onDisk(ROTATE).replace(/^acl: security$/m, "acl: internal").replace(/^owner_team: .*$/m, "owner_team: platform");
  const another = () => opened().replace(/^id: .*$/m, "id: another");
  it.each([
    ["a rename", () => [{ filename: NEW, previous_filename: ROTATE, status: "renamed", content: opened() }]],
    ["a deletion and an addition", () => [{ filename: ROTATE, status: "removed", content: onDisk(ROTATE) }, added(NEW, opened())]],
    ["a deletion and an addition, its id changed", () => [{ filename: ROTATE, status: "removed", content: onDisk(ROTATE) }, added(NEW, another())]],
    ["an addition alone, by its id", () => [added(NEW, opened())]],
    ["the original left as a stub, and a copy with another id", () => [modified(ROTATE), added(NEW, another())]],
    ["an addition where it is", () => [added(ROTATE, platform())]],
  ] as [string, () => RawPullFile[]][])("gives no title of a hidden page someone's pull request opens up: %s", async (_what, files) => {
    expect(opened()).toMatch(/^acl: internal$[^]*^owner_team: platform$|^owner_team: platform$[^]*^acl: internal$/m);
    pull("sam", files());
    expect(await reviews("alice", { reviews_all: true })).toEqual(NONE);
    // Nor once the original has left the default branch.
    if (files().some((f) => f.filename === ROTATE || ("previous_filename" in f && f.previous_filename === ROTATE)) && !files().some((f) => f.status === "added" && f.filename === ROTATE)) {
      rmSync(join(acme.root, ROTATE));
      expect(await reviews("alice", { reviews_all: true })).toEqual(NONE);
    }
  });

  it("shows a new page's title as its reader may see it, each path's own where two add one text", async () => {
    const title = "After [rotation](../security/rotate-db-credentials.md)";
    const here = pull("ben", [added(NEW, platform({ id: "one", title }))]);
    // The same bytes a folder down, where the link leads to no page: nothing there says whose it is.
    const text = platform({ id: "two", title: "See [this](b.md)" });
    write("knowledge/runbooks/deep/b.md", page({ id: "deep-b", title: "B", acl: "security", owner_team: "security" }));
    write("knowledge/runbooks/b.md", page({ id: "top-b", title: "B" }));
    const deep = pull("ben", [added("knowledge/runbooks/deep/a.md", text)]);
    const top = pull("ben", [added("knowledge/runbooks/a.md", text)]);
    const titles = (r: Reviews) => Object.fromEntries(r.changes.map((c) => [c.number, c.page.title]));
    const want = { [here]: "After [restricted page]", [deep]: "See [restricted page]", [top]: "See [this](b.md)" };
    const s = service("alice");
    expect(titles(await reviews(s))).toEqual(want);
    // The same from what was kept of them the first time, which holds no page's text.
    const blobs = () => gh.requests.filter((r) => r.path.includes("/git/blobs/")).length;
    const read = blobs();
    expect(titles(await reviews(s))).toEqual(want);
    expect(blobs()).toBe(read);
  });

  it("reads no text of what another's folder move adds, and lists it by the pages the default branch has", async () => {
    const moved = pull("ben", [{ filename: "knowledge/ops/deploy.md", previous_filename: DEPLOY, status: "renamed", content: onDisk(DEPLOY) }, added(NEW, platform())], { head: branch("move") });
    expect((await reviews("alice")).changes.map((c) => [c.number, c.page.id, c.more])).toEqual([[moved, "rb-deploy-prod", 0]]);
    expect(gh.requests.filter((r) => r.path.includes("/git/blobs/"))).toEqual([]);
  });

  it("keeps no page with more frontmatter than one has, which outlives the pull request that wrote it", async () => {
    pull("ben", [added(NEW, platform({ description: "x".repeat(9000) }))]);
    const s = service("alice");
    for (const reads of [1, 2]) {
      expect((await reviews(s)).changes.map((c) => c.page.title)).toEqual(["Brand new"]);
      expect(gh.requests.filter((r) => r.path.includes("/git/blobs/"))).toHaveLength(reads);
    }
  });

  it("lists only those about everyone's pages, counting the rest, and taints with what `reviews_all` shows, apart from the caller's own", async () => {
    write("knowledge/security/open.md", page({ id: "sec-open", title: "Open", owner_team: "security" }));
    write("knowledge/security/titled.md", page({ id: "sec-titled", title: "After [rotation](rotate-db-credentials.md)", owner_team: "security" }));
    const plain = pull("ben", [modified("knowledge/security/open.md")]);
    const theirs = pull("ben", [modified(ROTATE)]);
    const beside = pull("ben", [modified("knowledge/security/open.md"), modified(ROTATE)]);
    const titled = pull("ben", [modified("knowledge/security/titled.md")]);
    pull("sam", [modified(ROTATE)]);
    const s = service("sam");
    const own = await reviews(s);
    expect([own.changes.map((c) => c.number), own.total, own.others]).toEqual([[plain], 1, 3]);
    expect(taintOf(s)).toEqual([]);
    const all = await s.uiMyChanges({ reviews: true, reviews_all: true });
    expect(all).toMatchObject({ changes: [], others: 1, reviews: { total: 4, others: 0 } });
    expect((all as unknown as { reviews: Reviews }).reviews.changes.map((c) => c.number)).toEqual([titled, beside, theirs, plain]);
    expect(taintOf(s)).toEqual(["security"]);
    // Each alone: one a title names, a team's page only counted beside the page named, and a team's own.
    for (const n of [titled, beside, theirs]) {
      for (const p of gh.pulls) p.state = p.number === n ? "open" : "closed";
      const one = service("sam");
      expect((await reviews(one, { reviews_all: true })).changes.map((c) => c.number)).toEqual([n]);
      expect(taintOf(one), `#${n}`).toEqual(["security"]);
    }
  });

  it("reads who may see what, and the policy, after GitHub's last answer", async () => {
    pull("ben", [modified(DEPLOY)]);
    const changing = (path: string, to: (text: string) => string) => {
      const s: KnowledgeService = service("alice", async (url, init) => {
        const r = await gh.fetch(url, init);
        if (/\/files/.test(String(url))) {
          write(path, to(onDisk(path)));
          (s as unknown as { loader: { invalidate(): void } }).loader.invalidate();
        }
        return r;
      });
      return s;
    };
    expect(await reviews(changing(DEPLOY, (t) => t.replace(/^acl: .*\n/m, "").replace(/^type:/m, "acl: security\ntype:")), { reviews_all: true })).toEqual(NONE);
    forgetPrFiles();
    expect(await rejection(changing(".knowledge/config.yaml", (t) => `${t}\npolicy:\n  tools:\n    read:\n      teams: [security]\n`).uiMyChanges({ reviews: true }))).toMatchObject({ code: "forbidden" });
  });

  it.each([
    ["a new page's text, which the token may not read", /\/git\/blobs\//, 403, "your token can't read contents in acme/knowledge: grant it Contents: read"],
    ["their files", /\/pulls\/2\/files/, 502, "GitHub didn't answer while listing open pull requests; try again"],
  ] as [string, RegExp, number, string][])("takes nothing from the caller's own where GitHub doesn't give %s", async (_what, path, status, why) => {
    const hers = pull("alice", [modified(DEPLOY)]);
    pull("ben", [added(NEW, platform())]);
    const s = service("alice", async (url, init) => (path.test(String(url)) ? new Response("{}", { status }) : gh.fetch(url, init)));
    expect(await s.uiMyChanges({ reviews: true })).toMatchObject({ checked: true, changes: [{ number: hers }], total: 1, truncated: false, reviews: { checked: false, why } });
  });

  it("answers as it would with the hidden page never written", async () => {
    pull("sam", [modified(ROTATE)]);
    pull("sam", [modified(ROTATE), added(NEW, platform())]);
    pull("sam", [modified(DEPLOY)]);
    const there = await reviews("alice", { reviews_all: true });
    expect(there.total).toBe(1);
    rmSync(join(acme.root, ROTATE));
    expect(await reviews("alice", { reviews_all: true })).toEqual(there);
  });
});

describe("ui_my_changes in a folder", () => {
  function folder(teams: string[], files: Record<string, string> = {}) {
    const copy = copyAcme();
    cleanups.push(copy.cleanup);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(copy.root, path)), { recursive: true });
      writeFileSync(join(copy.root, path), text);
    }
    const who: Identity = { ...LOCAL_IDENTITY, login: "luke", teams: new Set(teams), canWrite: true };
    return track(new KnowledgeService(copy.root, fixedIdentity(who), () => NOW));
  }
  const draft = (id: string, over: Record<string, unknown> = {}) => page({ id, title: id, status: "draft", ...over });

  it("lists the drafts other teams verify, which the overview's own list leaves out", async () => {
    const s = folder(["devex"], { "knowledge/onboarding/a.md": draft("a", { owner_team: "platform" }), "knowledge/onboarding/b.md": draft("b", { owner_team: "devex" }) });
    const edited = await s.proposeEdit({ id: "rb-deploy-prod", append: "More.", reason: "r" });
    expect(edited).toMatchObject({ applied: true });
    const r = await s.uiMyChanges();
    // acme's own draft too, the payments team's.
    expect(r.drafts!.map((d) => [d.id, d.waiting]).sort()).toEqual([["a", "new"], ["rb-deploy-prod", "change"], ["rb-payments-chargeback", "new"]]);
    expect(r).toMatchObject({ checked: true, folder: true, total: 3, others: 0 });
    // No draft is in both lists.
    expect((await s.uiOverview()).drafts.map((d) => d.id)).toEqual(["b"]);
  });

  it("counts a team's, unasked, and never one the person can't see", async () => {
    const files = { "knowledge/onboarding/a.md": draft("a"), "knowledge/onboarding/s.md": draft("s", { acl: "security" }), "knowledge/onboarding/l.md": draft("l", { acl: "legal" }) };
    const s = folder(["security", "payments"], files);
    expect(await s.uiMyChanges()).toMatchObject({ drafts: [{ id: "a" }], total: 1, others: 1 });
    expect(taintOf(s)).toEqual([]);
    expect(await s.uiMyChanges({ all: true })).toMatchObject({ drafts: [{ id: "a" }, { id: "s" }], total: 2, others: 0 });
    expect(taintOf(s)).toEqual(["security"]);
    // A folder has no pull request to review: the drafts waiting on their own teams are the overview's.
    expect(await s.uiMyChanges({ reviews: true, reviews_all: true })).toEqual(await s.uiMyChanges());
  });
});
