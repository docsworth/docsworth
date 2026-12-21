import { afterEach, describe, expect, it } from "vitest";
import { attachmentOwner, ownsAttachment } from "../src/core/attachments.js";
import { png } from "./image-fixtures.js";
import { DEPLOY, writePathFixture } from "./write-path-fixture.js";
import { asPr } from "./helpers.js";

// Which page an attachment belongs to is decided in one place (attachmentOwner), and every part
// of the write path and the reads that judge it goes by that: a move, check_pr, adding to your own
// PR, ui_page_prs, an upload. The merge gate found them disagreeing three times (a move carried
// what check_pr then gave to no page); this runs the same paths through each, and holds each to
// the rule, so a new disagreement fails here.

const ROLLBACK = "knowledge/runbooks/rollback-deploy.md"; // a visible page beside it
const BRANCH = "docsworth/propose/rb-deploy-prod-20261102T090000-abc123";
const MOVED_ASSETS = (path: string) => path.replace("runbooks/deploy-production.assets/", "runbooks/deploy/production.assets/");
const CANT = "`rb-deploy-prod`'s attachments directory (`deploy-production.assets/`) holds a Markdown file, another `.assets` directory, a link or a submodule, which a move doesn't carry: move it by hand";

/** Paths around the page `deploy-production.md`, and whether the rule gives each to it. */
const CASES: [string, string, boolean][] = [
  ["a file in its .assets", "knowledge/runbooks/deploy-production.assets/a.png", true],
  ["a file deeper in its .assets", "knowledge/runbooks/deploy-production.assets/sub/a.png", true],
  ["a file in a .assets nested in its .assets", "knowledge/runbooks/deploy-production.assets/n.assets/a.png", false],
  ["a Markdown file in its .assets", "knowledge/runbooks/deploy-production.assets/n.md", false],
  ["a file in another page's .assets", "knowledge/runbooks/rollback-deploy.assets/a.png", false],
  ["a file in a look-alike directory", "knowledge/runbooks/deploy-production.assetsx/a.png", false],
];
const underItsAssets = (path: string) => path.startsWith("knowledge/runbooks/deploy-production.assets/");

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));
function fixture(extra: Record<string, string> = {}) {
  const f = writePathFixture(extra);
  cleanups.push(f.cleanup);
  return f;
}
const outcome = (p: Promise<unknown>) => p.then(
  () => "taken",
  (e: { code?: string; message?: string }) => `refused: ${e.code} ${e.message}`,
);

describe("one rule for which page an attachment belongs to", () => {
  it.each(CASES)("the rule: %s", (_l, path, owned) => {
    expect(ownsAttachment(DEPLOY, path)).toBe(owned);
    expect(attachmentOwner(path) === DEPLOY).toBe(owned);
  });

  it.each(CASES)("a move carries what the rule gives the page, refuses the rest under its .assets, and check_pr reads every PR it opens: %s", async (_l, path, owned) => {
    const f = fixture({ [path]: path.endsWith(".md") ? "# Not a page\n" : "bytes" });
    const r = f.service("alice").proposeEdit({ id: "rb-deploy-prod", move_to: "runbooks/deploy/production.md", reason: "r" });
    if (underItsAssets(path) && !owned) {
      expect(await outcome(r)).toBe(`refused: invalid ${CANT}`);
      return;
    }
    const opened = asPr(await r);
    if (owned) {
      expect(f.gh.file(MOVED_ASSETS(path), opened.branch)).toBe("bytes");
      expect(f.gh.file(path, opened.branch)).toBeUndefined();
    } else expect(f.gh.file(path, opened.branch)).toBe("bytes"); // not the page's: left where it is
    expect(await outcome(f.service("alice").checkPr({ pr_number: opened.pr_number }))).toBe("taken");
  });

  it.each(CASES)("check_pr reads a PR adding it with the page's change only when the rule gives it to a page there: %s", async (_l, path) => {
    const f = fixture();
    const n = f.gh.rawPull({ head: BRANCH, files: [{ filename: DEPLOY, status: "modified", content: `${f.gh.file(DEPLOY)!}\nMore.\n` }, { filename: path, status: "added", content: "bytes" }] });
    const expected = ownsAttachment(DEPLOY, path) || ownsAttachment(ROLLBACK, path) ? "taken" : expect.stringMatching(/^refused: not_found /);
    expect(await outcome(f.service("alice").checkPr({ pr_number: n }))).toEqual(expected);
  });

  it.each(CASES)("adding to your own PR takes a PR changing it only when the rule gives it to the page: %s", async (_l, path, owned) => {
    const f = fixture();
    const mine = asPr(await f.service("alice").proposeEdit({ id: "rb-deploy-prod", append: "More.", reason: "r" }));
    const n = f.gh.rawPull({ head: mine.branch, user: "alice", files: [{ filename: DEPLOY, status: "modified", content: "x" }, { filename: path, status: "added", content: "bytes" }] });
    const r = await outcome(f.service("alice").uiPrPage({ id: "rb-deploy-prod", pr_number: n }));
    expect(r).toBe(owned ? "taken" : `refused: not_found no open Docsworth PR #${n} of yours changes only \`rb-deploy-prod\``);
  });

  it.each(CASES)("ui_page_prs lists a PR changing only it for the page only when the rule gives it to the page: %s", async (_l, path, owned) => {
    const f = fixture();
    const n = f.gh.rawPull({ head: BRANCH, files: [{ filename: path, status: "added", content: "bytes" }] });
    const r = await f.service("alice").uiPagePrs({ id: "rb-deploy-prod" });
    if (!r.checked) throw new Error(r.why);
    expect(r.prs.map((p) => p.number).includes(n)).toBe(owned);
  });

  it("an upload writes a file the rule gives the page, in a PR check_pr reads", async () => {
    const f = fixture();
    const r = asPr(await f.service("alice").proposeEdit({ id: "rb-deploy-prod", append: "![a](deploy-production.assets/a.png)", attachments: [{ name: "a.png", data: png().toString("base64") }], reason: "r" }));
    const added = [...f.gh.branches.get(r.branch)!.keys()].filter((p) => !f.gh.branches.get("main")!.has(p));
    expect(added).toEqual(["knowledge/runbooks/deploy-production.assets/a.png"]);
    expect(added.every((p) => ownsAttachment(DEPLOY, p))).toBe(true);
    expect(await outcome(f.service("alice").checkPr({ pr_number: r.pr_number }))).toBe("taken");
  });
});
