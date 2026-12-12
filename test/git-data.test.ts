import { beforeEach, describe, expect, it } from "vitest";
import { GitHubClient, GitHubError } from "../src/core/github.js";
import { FakeGitHub } from "./fake-github.js";

// The Git Data API calls the write path makes for a change of several files (one commit) and for
// updating a PR (a fast-forward), through the real client against the fake GitHub. The fake is
// also where the write rule is enforced in tests (R15): these prove its new checks fire.

const REPO = "acme/knowledge";
let gh: FakeGitHub;
const client = (token = "alice") => new GitHubClient(token, { fetch: gh.fetch, sleep: async () => {} });

beforeEach(() => {
  gh = new FakeGitHub(REPO, "acme", {
    alice: { login: "alice", teams: ["platform"], push: true },
    bob: { login: "bob", teams: ["platform"], push: true },
  });
  gh.push("main", "knowledge/a.md", "# A\n");
  gh.push("main", "knowledge/b.md", "# B\n");
});

/** One commit on `main`'s head: `a.md` removed, a binary file added. */
async function aCommit(c = client()) {
  const head = await c.getBranchSha(REPO, "main");
  const { tree } = await c.getCommit(REPO, head);
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x0a]);
  const blob = await c.createBlob(REPO, bytes);
  const t = await c.createTree(REPO, tree.sha, [
    { path: "knowledge/x.assets/one.png", sha: blob },
    { path: "knowledge/a.md", sha: null },
  ]);
  return { head, bytes, commit: await c.createCommit(REPO, "a change", t, head) };
}

describe("the Git Data API through the client", () => {
  it("builds one commit no ref reaches, then a fresh branch at it", async () => {
    const c = client();
    const { commit, bytes } = await aCommit(c);
    expect(gh.violations).toEqual([]);
    expect([...gh.branches.keys()]).toEqual(["main"]); // objects only
    await c.createBranch(REPO, "docsworth/propose/x-20261102T000000-abcdef", commit);
    expect(gh.fileBytes("knowledge/x.assets/one.png", "docsworth/propose/x-20261102T000000-abcdef")).toEqual(bytes);
    expect(gh.file("knowledge/a.md", "docsworth/propose/x-20261102T000000-abcdef")).toBeUndefined();
    expect(gh.file("knowledge/a.md")).toBe("# A\n");
    expect(gh.violations).toEqual([]);
  });

  it("reads a tree recursively only when asked", async () => {
    const c = client();
    const { tree } = await c.getCommit(REPO, await c.getBranchSha(REPO, "main"));
    expect((await c.getTree(REPO, tree.sha)).tree.map((e) => [e.path, e.type])).toEqual([["knowledge", "tree"]]);
    expect((await c.getTree(REPO, tree.sha, { recursive: true })).tree.map((e) => e.path)).toEqual(["knowledge", "knowledge/a.md", "knowledge/b.md"]);
    expect(gh.requests.at(-1)?.path).toMatch(/\/git\/trees\/[0-9a-f]{40}$/);
  });

  it("fast-forwards the head of the caller's own PR, and GitHub refuses one that isn't a fast-forward", async () => {
    const c = client();
    const { head, commit } = await aCommit(c);
    const branch = "docsworth/propose/x-20261102T000000-abcdef";
    await c.createBranch(REPO, branch, head);
    await c.createPull(REPO, { title: "t", head: branch, base: "main", body: "b" });
    await c.updateRef(REPO, branch, commit);
    expect(await c.getBranchSha(REPO, branch)).toBe(commit);
    // A commit on main's head again: not a descendant of the branch's head now.
    const { tree } = await c.getCommit(REPO, head);
    const sideways = await c.createCommit(REPO, "stale", tree.sha, head);
    const err = await c.updateRef(REPO, branch, sideways).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubError);
    expect(err).toMatchObject({ status: 422, message: expect.stringContaining("Update is not a fast forward") });
    expect(await c.getBranchSha(REPO, branch)).toBe(commit);
    expect(gh.violations).toEqual([]);
  });

  it("moves the head of a PR its author opened", async () => {
    const c = client("alice");
    const { head, commit } = await aCommit(c);
    const branch = "docsworth/propose/x-20261102T000000-abcdef";
    await c.createBranch(REPO, branch, head);
    await c.createPull(REPO, { title: "t", head: branch, base: "main", body: "b" });
    gh.createdBranches.clear(); // a later session: the branch is only the PR's now
    await c.updateRef(REPO, branch, commit);
    expect(gh.violations).toEqual([]);
    expect((await c.getPull(REPO, 1)).user).toEqual({ login: "alice" });
    expect((await c.getPull(REPO, 1)).head.sha).toBe(commit);
  });
});

describe("the fake records what the write rule forbids (R15)", () => {
  it("a PATCH of the default branch", async () => {
    const { commit } = await aCommit();
    await client().updateRef(REPO, "main", commit);
    expect(gh.violations).toContain("PATCH of the default branch");
  });

  it("a PATCH without force: false", async () => {
    const c = client();
    const { head, commit } = await aCommit(c);
    await c.createBranch(REPO, "docsworth/propose/x-20261102T000000-abcdef", head);
    await c.createPull(REPO, { title: "t", head: "docsworth/propose/x-20261102T000000-abcdef", base: "main", body: "b" });
    await c.request("PATCH", `/repos/${REPO}/git/refs/heads/docsworth/propose/x-20261102T000000-abcdef`, { sha: commit });
    expect(gh.violations).toEqual(["PATCH docsworth/propose/x-20261102T000000-abcdef without force: false"]);
  });

  it("a PATCH of another person's PR head", async () => {
    const { head, commit } = await aCommit(client("bob"));
    const branch = "docsworth/propose/x-20261102T000000-abcdef";
    await client("bob").createBranch(REPO, branch, head);
    await client("bob").createPull(REPO, { title: "t", head: branch, base: "main", body: "b" });
    gh.createdBranches.clear();
    await client("alice").updateRef(REPO, branch, commit);
    expect(gh.violations).toEqual([`PATCH ${branch}, the head of no open Docsworth PR of alice`]);
  });

  it("a PATCH of the caller's own open PR that isn't a Docsworth one", async () => {
    const c = client();
    const { head, commit } = await aCommit(c);
    await c.createBranch(REPO, "feature/x", head);
    await c.createPull(REPO, { title: "t", head: "feature/x", base: "main", body: "b" });
    await c.updateRef(REPO, "feature/x", commit);
    expect(gh.violations).toEqual(["PATCH feature/x, the head of no open Docsworth PR of alice"]);
  });

  it("a PATCH of a branch with no open PR, even one this user's flow created", async () => {
    const c = client();
    const { head, commit } = await aCommit(c);
    const branch = "docsworth/propose/x-20261102T000000-abcdef";
    await c.createBranch(REPO, branch, head);
    await c.updateRef(REPO, branch, commit);
    expect(gh.violations).toEqual([`PATCH ${branch}, the head of no open Docsworth PR of alice`]);
  });

  it("a PATCH of a branch another person's flow created", async () => {
    const { head, commit } = await aCommit(client("bob"));
    const branch = "docsworth/propose/x-20261102T000000-abcdef";
    await client("bob").createBranch(REPO, branch, head);
    await client("alice").updateRef(REPO, branch, commit);
    expect(gh.violations).toEqual([`PATCH ${branch}, the head of no open Docsworth PR of alice`]);
  });

  it("a forced rewrite is answered, and recorded", async () => {
    const c = client();
    const { head, commit } = await aCommit(c);
    const branch = "docsworth/propose/x-20261102T000000-abcdef";
    await c.createBranch(REPO, branch, commit);
    await c.createPull(REPO, { title: "t", head: branch, base: "main", body: "b" });
    const { tree } = await c.getCommit(REPO, head);
    const sideways = await c.createCommit(REPO, "stale", tree.sha, head);
    await c.request("PATCH", `/repos/${REPO}/git/refs/heads/${branch}`, { sha: sideways, force: true });
    expect(await c.getBranchSha(REPO, branch)).toBe(sideways);
    expect(gh.violations).toEqual([`PATCH ${branch} without force: false`]);
  });
});

describe("the fake's faults (R16)", () => {
  it("before: answers without applying", async () => {
    const c = client();
    const { head, commit } = await aCommit(c);
    const branch = "docsworth/propose/x-20261102T000000-abcdef";
    await c.createBranch(REPO, branch, head);
    gh.faults.push({ method: "PATCH", path: /git\/refs/, when: "before", status: 502 });
    await expect(c.updateRef(REPO, branch, commit)).rejects.toMatchObject({ status: 502 });
    expect(await c.getBranchSha(REPO, branch)).toBe(head);
  });

  it("after: applies, then loses the answer", async () => {
    const c = client();
    const { head, commit } = await aCommit(c);
    const branch = "docsworth/propose/x-20261102T000000-abcdef";
    await c.createBranch(REPO, branch, head);
    gh.faults.push({ method: "PATCH", path: /git\/refs/, when: "after", status: 0 });
    await expect(c.updateRef(REPO, branch, commit)).rejects.toMatchObject({ status: 0 });
    expect(await c.getBranchSha(REPO, branch)).toBe(commit);
  });

  it("late: the read after it sees the old head, and the write lands after that read", async () => {
    const c = client();
    const { head, commit } = await aCommit(c);
    const branch = "docsworth/propose/x-20261102T000000-abcdef";
    await c.createBranch(REPO, branch, head);
    gh.faults.push({ method: "PATCH", path: /git\/refs/, when: "late", status: 0 });
    await expect(c.updateRef(REPO, branch, commit)).rejects.toMatchObject({ status: 0 });
    expect(await c.getBranchSha(REPO, branch)).toBe(head);
    expect(await c.getBranchSha(REPO, branch)).toBe(commit);
  });
});

describe("the fake's PR diff", () => {
  it("shows a file moved with the same content as renamed, as GitHub does", async () => {
    const c = client();
    const head = await c.getBranchSha(REPO, "main");
    const branch = "docsworth/propose/x-20261102T000000-abcdef";
    await c.createBranch(REPO, branch, head);
    gh.push(branch, "knowledge/a.md", null);
    gh.push(branch, "knowledge/moved/a.md", "# A\n");
    gh.push(branch, "knowledge/b.md", null);
    gh.push(branch, "knowledge/c.md", "# C\n");
    await c.createPull(REPO, { title: "t", head: branch, base: "main", body: "b" });
    const { files } = await c.listPullFiles(REPO, 1, 21);
    expect(files.map((f) => [f.filename, f.status, f.previous_filename])).toEqual([
      ["knowledge/b.md", "removed", undefined],
      ["knowledge/c.md", "added", undefined],
      ["knowledge/moved/a.md", "renamed", "knowledge/a.md"],
    ]);
  });
});
