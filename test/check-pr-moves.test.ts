import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KnowledgeService } from "../src/core/service.js";
import type { FakeGitHub } from "./fake-github.js";
import { asPr, page } from "./helpers.js";
import { png } from "./image-fixtures.js";
import { DEPLOY, writePathFixture } from "./write-path-fixture.js";

// check_pr reads the PRs moves and attachments open (R23): a moved page in either shape GitHub
// lists it (renamed, or removed plus added), its attachments with it, before the merge, after it
// with a stale checkout and after it with a refreshed one. Anything else stays the not-found an
// unknown number gets, with nothing tainted.

const ROTATE = "knowledge/security/rotate-db-credentials.md";
let gh: FakeGitHub;
let f: ReturnType<typeof writePathFixture>;
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  expect(gh.violations).toEqual([]);
});
function setup(extra: Record<string, string> = {}) {
  f = writePathFixture(extra);
  gh = f.gh;
  cleanups.push(f.cleanup);
}
const tainted = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted];

/** The checkout made what main is now, as `git pull` would. */
function refresh(): void {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [relative(f.root, join(dir, e.name)).split(sep).join("/")]));
  const main = gh.branches.get("main")!;
  for (const path of walk(join(f.root, "knowledge"))) if (!main.has(path)) rmSync(join(f.root, path));
  for (const [path] of main) {
    mkdirSync(dirname(join(f.root, path)), { recursive: true });
    writeFileSync(join(f.root, path), gh.fileBytes(path)!);
  }
}

/** check_pr on PR `n` before its merge, after it (stale checkout), and after a refresh. */
async function throughItsLife(n: number) {
  const before = await f.service("alice").checkPr({ pr_number: n });
  gh.merge(n);
  const stale = await f.service("alice").checkPr({ pr_number: n });
  refresh();
  const refreshed = await f.service("alice").checkPr({ pr_number: n });
  return { before, stale, refreshed };
}

describe("check_pr reads a move (R23)", () => {
  it("renamed in place, as GitHub lists an unchanged file moved", async () => {
    setup();
    const r = asPr(await f.service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/ship-to-production.md", reason: "r" }));
    const listed = await f.gh.fetch(`https://api.github.com/repos/acme/knowledge/pulls/${r.pr_number}/files`, { headers: { authorization: "Bearer alice" } }).then((x) => x.json());
    expect(listed).toContainEqual(expect.objectContaining({ status: "renamed", filename: "knowledge/runbooks/ship-to-production.md", previous_filename: DEPLOY }));
    const life = await throughItsLife(r.pr_number);
    for (const [when, c] of Object.entries(life)) {
      expect(c.pages, when).toContainEqual(expect.objectContaining({ id: "rb-deploy-prod", change: "moved", from: DEPLOY, path: "knowledge/runbooks/ship-to-production.md", on_default: true }));
      expect(c.pages.filter((p) => p.change === "modified").map((p) => p.id).sort(), when).toEqual(["adr-0002", "index", "onb-backend", "rb-deploy-legacy", "rb-rollback-deploy"]);
    }
    expect(life.refreshed.state).toBe("merged");
  });

  it("moved elsewhere, as GitHub lists a file changed while moved: removed plus added", async () => {
    setup();
    const r = asPr(await f.service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" }));
    const listed = (await f.gh.fetch(`https://api.github.com/repos/acme/knowledge/pulls/${r.pr_number}/files`, { headers: { authorization: "Bearer alice" } }).then((x) => x.json())) as { status: string }[];
    expect(listed.map((x) => x.status)).toEqual(expect.arrayContaining(["removed", "added"]));
    for (const [when, c] of Object.entries(await throughItsLife(r.pr_number)))
      expect(c.pages, when).toContainEqual(expect.objectContaining({ id: "rb-deploy-prod", change: "moved", from: DEPLOY, path: "knowledge/runbooks/deploy/production.md" }));
  });

  it("a move that renames an existing attachment with it, in both shapes", async () => {
    for (const moveTo of ["runbooks/ship-to-production.md", "runbooks/deploy/production.md"]) {
      setup();
      gh.push("main", "knowledge/runbooks/deploy-production.assets/flow.png", png());
      const r = asPr(await f.service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: moveTo, reason: "r" }));
      for (const [when, c] of Object.entries(await throughItsLife(r.pr_number)))
        expect(c.pages.find((p) => p.id === "rb-deploy-prod"), `${moveTo} ${when}`).toMatchObject({ change: "moved" });
      cleanups.splice(0).forEach((c) => c());
      expect(gh.violations).toEqual([]);
    }
  });

  it("an attachment added to a page, which changes nothing else of it", async () => {
    setup();
    f.both(DEPLOY, `${gh.file(DEPLOY)!}\n![x](deploy-production.assets/x.png)\n`);
    const r = asPr(await f.service("alice").proposeEdit({ id: "rb-deploy-prod", attachments: [{ name: "x.png", data: png().toString("base64") }], reason: "r" }));
    for (const [when, c] of Object.entries(await throughItsLife(r.pr_number))) expect(c.pages, when).toEqual([expect.objectContaining({ id: "rb-deploy-prod", change: "attached" })]);
  });
});

describe("check_pr still refuses what Docsworth doesn't open (R23)", () => {
  const BRANCH = "docsworth/propose/rb-deploy-prod-20261102T000000-abcdef";
  const hiddenNested = page({ id: "hidden-nested", owner_team: "security", acl: "security" });
  it.each([
    ["a page removed with no page of its id added", () => [{ filename: DEPLOY, status: "removed", content: "x" }]],
    ["a visible page renamed to a hidden page's path", () => [{ filename: ROTATE, status: "renamed", previous_filename: DEPLOY, content: gh.file(DEPLOY)! }]],
    ["a hidden page renamed into a visible page's .assets", () => [{ filename: "knowledge/runbooks/deploy-production.assets/x.png", status: "renamed", previous_filename: ROTATE, content: "x" }]],
    [
      "a hidden page's attachment renamed into a visible page's .assets",
      () => [{ filename: "knowledge/runbooks/deploy-production.assets/x.png", status: "renamed", previous_filename: "knowledge/security/rotate-db-credentials.assets/y.png", content: "x" }],
    ],
    ["a hidden page added under a visible page's .assets", () => [{ filename: "knowledge/runbooks/deploy-production.assets/private.md", status: "added", content: hiddenNested }]],
    ["an attachment under no page's .assets", () => [{ filename: "knowledge/runbooks/img/x.png", status: "added", content: "x" }]],
    ["a file outside the knowledge root", () => [{ filename: "img/x.png", status: "added", content: "x" }]],
    ["a copied page", () => [{ filename: "knowledge/runbooks/copy.md", status: "copied", previous_filename: DEPLOY, content: gh.file(DEPLOY)! }]],
    ["a page moved whose head is another page's id", () => [{ filename: "knowledge/runbooks/moved.md", status: "renamed", previous_filename: DEPLOY, content: gh.file(DEPLOY)!.replace("id: rb-deploy-prod", "id: rb-other") }]],
    ["a file that isn't a page renamed into one", () => [{ filename: DEPLOY, status: "renamed", previous_filename: "knowledge/runbooks/notes.txt", content: gh.file(DEPLOY)! }]],
    ["a page from outside the knowledge root renamed into it", () => [{ filename: DEPLOY, status: "renamed", previous_filename: "README.md", content: gh.file(DEPLOY)! }]],
  ])("refuses %s, and taints nothing", async (_, files) => {
    setup();
    const n = gh.rawPull({ head: BRANCH, files: files() });
    const s = f.service("alice");
    await expect(s.checkPr({ pr_number: n })).rejects.toThrow(expect.objectContaining({ code: "not_found", message: `no Docsworth pull request #${n}` }));
    expect(tainted(s)).toEqual([]);
  });
});
