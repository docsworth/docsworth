import { afterEach, describe, expect, it } from "vitest";
import { type FetchLike, GitHubClient } from "../src/core/github.js";
import type { KnowledgeService } from "../src/core/service.js";
import { FAKE_REPO_ID, type FakeGitHub } from "./fake-github.js";
import { asPr, page } from "./helpers.js";
import { png } from "./image-fixtures.js";
import { DEPLOY, writePathFixture } from "./write-path-fixture.js";

// Adding a change to the caller's own open PR (`pr_number`, R12–R13, R16): one more commit on its
// head, fast-forward only, and every PR it may not touch refused with the same not-found, so one
// touching a page the caller can't see can't be told from no PR. The fake's write-rule check runs
// after every test (R15): a PATCH of another person's head would be a violation.

let gh: FakeGitHub;
let fixture: ReturnType<typeof writePathFixture>;
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  expect(gh.violations).toEqual([]);
});
function setup(extra: Record<string, string> = {}) {
  fixture = writePathFixture(extra);
  gh = fixture.gh;
  cleanups.push(fixture.cleanup);
  return fixture;
}
const refusal = (message: string, code = "invalid") => expect.objectContaining({ message, code });
const NOT_YOURS = (n: number, id = "rb-deploy-prod") => refusal(`no open Docsworth PR #${n} of yours changes only \`${id}\``, "not_found");
const tainted = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted];

/** alice's own PR on the page, opened by propose_edit. */
async function alicesPr(service = fixture.service("alice")) {
  const r = asPr(await service.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes" }], reason: "Soak longer." }));
  gh.createdBranches.clear(); // a later session: the branch is only the PR's now
  return asPr(r);
}

describe("pr_number adds one commit to the caller's own PR (R12)", () => {
  it("applies the change to the PR's version, as one more commit, and opens nothing", async () => {
    setup();
    const opened = asPr(await alicesPr());
    const head = gh.heads.get(opened.branch)!;
    // `old` is text only the PR's version has: the change is applied there, not to main's.
    const r = asPr(await fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, edits: [{ old: "for at least 45 minutes", new: "for at least 60 minutes" }], reason: "Even longer." }));
    expect(r).toEqual({ pr_url: opened.pr_url, pr_number: opened.pr_number, branch: opened.branch, updated: true });
    expect(gh.pulls).toHaveLength(1);
    expect(gh.file(DEPLOY, opened.branch)).toContain("for at least 60 minutes");
    expect(gh.commits.get(gh.heads.get(opened.branch)!)!.parent).toBe(head);
    expect(gh.file(DEPLOY)).toContain("for at least 30 minutes");
  });

  it("adds an attachment to it, linked from the PR's version", async () => {
    setup();
    const opened = asPr(await alicesPr());
    await fixture.service("alice").proposeEdit({
      id: "rb-deploy-prod",
      pr_number: opened.pr_number,
      edits: [{ old: "for at least 45 minutes", new: "for at least 45 minutes ![soak](deploy-production.assets/soak.png)" }],
      attachments: [{ name: "soak.png", data: png().toString("base64") }],
      reason: "r",
    });
    expect(gh.fileBytes("knowledge/runbooks/deploy-production.assets/soak.png", opened.branch)).toEqual(png());
    // Updatable again: an attachment is part of the page's own change.
    await fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "One more line.", reason: "r" });
    expect(gh.file(DEPLOY, opened.branch)).toContain("One more line.");
  });

  it.each([
    ["no such PR", async () => 99],
    ["a closed PR", async () => {
      const r = asPr(await alicesPr());
      gh.closePull(r.pr_number);
      return r.pr_number;
    }],
    ["another person's PR on the page", async () => (await alicesPr(fixture.service("bob"))).pr_number],
    ["alice's PR on another page", async () => {
      const r = asPr(await fixture.service("alice").proposeEdit({ id: "rb-rollback-deploy", append: "x", reason: "r" }));
      gh.createdBranches.clear();
      return r.pr_number;
    }],
    ["a PR that also changes another page", async () => {
      const r = asPr(await alicesPr());
      gh.push(r.branch, "knowledge/runbooks/hotfix-branch.md", "changed\n");
      return r.pr_number;
    }],
    ["a PR that adds a page under the .assets directory", async () => {
      const r = asPr(await alicesPr());
      gh.push(r.branch, "knowledge/runbooks/deploy-production.assets/private.md", page({ id: "hidden-nested", owner_team: "security", acl: "security" }));
      return r.pr_number;
    }],
    ["a PR whose head restricted the page", async () => {
      const r = asPr(await alicesPr());
      gh.push(r.branch, DEPLOY, gh.file(DEPLOY, r.branch)!.replace("owner_team: platform", "owner_team: platform\nacl: security"));
      return r.pr_number;
    }],
    // Hand-made PRs on alice's real branch, so its head is readable: only the check named can refuse each.
    ["a PR from a fork", async () => gh.rawPull({ head: (await alicesPr()).branch, headRepoId: FAKE_REPO_ID + 1, user: "alice", files: [{ filename: DEPLOY, status: "modified", content: "x" }] })],
    ["a PR into another branch", async () => gh.rawPull({ head: (await alicesPr()).branch, base: "release", user: "alice", files: [{ filename: DEPLOY, status: "modified", content: "x" }] })],
    ["a PR of no Docsworth shape", async () => {
      const branch = "feature/deploy";
      await new GitHubClient("alice", { fetch: gh.fetch }).createBranch("acme/knowledge", branch, gh.heads.get("main")!);
      gh.push(branch, DEPLOY, `${gh.file(DEPLOY)!}\nchanged\n`);
      gh.createdBranches.clear();
      return gh.rawPull({ head: branch, user: "alice", files: [{ filename: DEPLOY, status: "modified", content: "x" }] });
    }],
    ["a PR renaming a hidden page into the .assets directory", async () =>
      gh.rawPull({
        head: (await alicesPr()).branch,
        user: "alice",
        files: [
          { filename: DEPLOY, status: "modified", content: "x" },
          { filename: "knowledge/runbooks/deploy-production.assets/x.png", status: "renamed", previous_filename: "knowledge/security/rotate-db-credentials.md", content: "x" },
        ],
      })],
    // Codex's review of the final fixes: a file in a nested `.assets` is that nested page's, not this one's.
    ["a PR changing the attachments of a page under the .assets directory", async () =>
      gh.rawPull({
        head: (await alicesPr()).branch,
        user: "alice",
        files: [
          { filename: DEPLOY, status: "modified", content: "x" },
          { filename: "knowledge/runbooks/deploy-production.assets/private.assets/chart.png", status: "added", content: "x" },
        ],
      })],
    ["a PR with more files than GitHub listed", async () => gh.rawPull({ head: (await alicesPr()).branch, user: "alice", moreFiles: true, files: [{ filename: DEPLOY, status: "modified", content: "x" }] })],
  ])("refuses %s with the one not-found, writing and tainting nothing", async (_, make) => {
    setup();
    const n = await make();
    const s = fixture.service("alice");
    const before = new Map(gh.heads);
    await expect(s.proposeEdit({ id: "rb-deploy-prod", pr_number: n, append: "Never written.", reason: "r" })).rejects.toThrow(NOT_YOURS(n));
    expect(gh.heads).toEqual(before);
    expect(tainted(s)).toEqual([]);
  });

  // The self-review's finding: an update could carry a PR past check_pr's bound, after which
  // neither check_pr nor another update could read it.
  it("refuses an update that would carry the PR past 20 files, writing nothing", async () => {
    setup();
    const shots = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ name: `s${from + i}.png`, data: png().toString("base64") }));
    const links = (from: number, n: number) => Array.from({ length: n }, (_, i) => `![s](deploy-production.assets/s${from + i}.png)`).join(" ");
    const opened = asPr(await fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", append: links(0, 10), attachments: shots(0, 10), reason: "r" }));
    gh.createdBranches.clear();
    const before = gh.heads.get(opened.branch);
    await expect(
      fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: links(10, 10), attachments: shots(10, 10), reason: "r" }),
    ).rejects.toThrow(refusal(`this would make PR #${opened.pr_number} change 21 files, and a Docsworth PR changes at most 20: open a new one`));
    expect(gh.heads.get(opened.branch)).toBe(before);
    // Up to the bound is fine.
    await fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: links(10, 9), attachments: shots(10, 9), reason: "r" });
  });

  it("refuses draft with pr_number before GitHub is asked anything", async () => {
    setup();
    const n = gh.requests.length;
    await expect(fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: 1, draft: true, append: "x", reason: "r" })).rejects.toThrow(
      refusal("`draft` can't change an open PR; leave it out with `pr_number`"),
    );
    expect(gh.requests.length).toBe(n);
  });
});

// Seen live (2026-12-10): right after a PR's branch moves, GitHub's PR still names the commit
// before it for a moment, and lists its files as of then.
describe("a PR GitHub hasn't caught up with its branch yet", () => {
  /** The service, its waits for GitHub replaced by `during` (instant by default). */
  const instant = (s: KnowledgeService, during: () => void = () => {}) => {
    (s as unknown as { sleep: () => Promise<void> }).sleep = async () => during();
    return s;
  };
  it("is waited for, then updated on its branch's head", async () => {
    setup();
    const opened = asPr(await alicesPr());
    await fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "First.", reason: "r" });
    gh.pullLag.set(opened.pr_number, 2);
    const s = instant(fixture.service("alice"));
    await s.proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "Second.", reason: "r" });
    expect(gh.file(DEPLOY, opened.branch)).toMatch(/First\.[\s\S]*Second\./);
    expect((await instant(fixture.service("alice")).uiPrPage({ id: "rb-deploy-prod", pr_number: opened.pr_number })).content).toContain("Second.");
  });

  it("says so when it stays behind, writing nothing", async () => {
    setup();
    const opened = asPr(await alicesPr());
    await fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "First.", reason: "r" });
    gh.pullLag.set(opened.pr_number, 100);
    const before = gh.heads.get(opened.branch);
    await expect(instant(fixture.service("alice")).proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "x", reason: "r" })).rejects.toThrow(
      refusal(`PR #${opened.pr_number} is still updating on GitHub; try again in a moment`, "unavailable"),
    );
    expect(gh.heads.get(opened.branch)).toBe(before);
  });

  it("refuses a PR closed while it waited, with the one not-found, writing nothing", async () => {
    setup();
    const opened = asPr(await alicesPr());
    await fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "First.", reason: "r" });
    gh.pullLag.set(opened.pr_number, 1);
    const before = gh.heads.get(opened.branch);
    const s = instant(fixture.service("alice"), () => gh.closePull(opened.pr_number));
    await expect(s.proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "x", reason: "r" })).rejects.toThrow(NOT_YOURS(opened.pr_number));
    expect(gh.heads.get(opened.branch)).toBe(before);
  });

  it("answers another person's lagging PR with the one not-found, not that it's updating", async () => {
    setup();
    const opened = asPr(await alicesPr(fixture.service("bob")));
    gh.pullLag.set(opened.pr_number, 100);
    await expect(instant(fixture.service("alice")).proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "x", reason: "r" })).rejects.toThrow(NOT_YOURS(opened.pr_number));
  });
});

describe("one head, read and written (R13, R16)", () => {
  it("refuses when the head moves while the commit is built, and leaves it", async () => {
    setup();
    const opened = asPr(await alicesPr());
    let pushed = false;
    const pushing: FetchLike = (url, init) => {
      if (!pushed && init?.method === "POST" && url.endsWith("/git/blobs")) {
        pushed = true;
        gh.push(opened.branch, "knowledge/runbooks/deploy-production.assets/someone.png", png());
      }
      return gh.fetch(url, init);
    };
    const moved = () => gh.heads.get(opened.branch);
    await expect(fixture.service("alice", pushing).proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "x", reason: "r" })).rejects.toThrow(
      refusal(`PR #${opened.pr_number} changed while this was written; try again`, "unavailable"),
    );
    expect(gh.commits.get(moved()!)!.parent).not.toBeUndefined();
    expect(gh.file(DEPLOY, opened.branch)).not.toContain("\nx\n");
  });

  it("refuses an append on a head whose last_verified another push changed: the PR may not change it", async () => {
    setup();
    const opened = asPr(await alicesPr());
    gh.push(opened.branch, DEPLOY, gh.file(DEPLOY, opened.branch)!.replace(/last_verified: \S+/, "last_verified: 2026-11-01"));
    await expect(fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "x", reason: "r" })).rejects.toThrow(
      refusal("propose_edit may not change `last_verified`; owners bump it with the verify tool"),
    );
  });

  it("refuses when main's page isn't the checkout's", async () => {
    setup();
    const opened = asPr(await alicesPr());
    gh.push("main", DEPLOY, gh.file(DEPLOY)!.replace("owner_team: platform", "owner_team: sre"));
    await expect(fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "x", reason: "r" })).rejects.toThrow(
      refusal("`rb-deploy-prod` on main no longer matches the server's checkout; update the checkout, then try again", "unavailable"),
    );
  });

  it("a move applied whose answer was lost is confirmed by reading the ref again", async () => {
    setup();
    const opened = asPr(await alicesPr());
    gh.faults.push({ method: "PATCH", path: /git\/refs/, when: "after", status: 0 });
    const r = asPr(await fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "Kept.", reason: "r" }));
    expect(r).toMatchObject({ updated: true });
    expect(gh.file(DEPLOY, opened.branch)).toContain("Kept.");
  });

  it("one that can't be confirmed says so", async () => {
    setup();
    const opened = asPr(await alicesPr());
    gh.faults.push({ method: "PATCH", path: /git\/refs/, when: "late", status: 0 });
    await expect(fixture.service("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "Maybe.", reason: "r" })).rejects.toThrow(
      refusal(`PR #${opened.pr_number} may or may not have the change; check it before trying again`, "unavailable"),
    );
  });
});
