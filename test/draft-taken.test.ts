import { describe, expect, it } from "vitest";
import { addTakenOnGitHub, takenInRepo } from "../src/core/draft-taken.js";
import type { GitHubClient } from "../src/core/github.js";
import type { Repo } from "../src/core/repo.js";

// addTakenOnGitHub's reading of open draft PRs, against a GitHub that answers only what it's asked.

/** An empty main and one open draft PR, from a branch named for `rb-first`, that adds `files`. */
function github(files: string[]): GitHubClient {
  return {
    getBranchSha: async () => "c".repeat(40),
    getCommit: async () => ({ sha: "c".repeat(40), tree: { sha: "t".repeat(40) }, message: "" }),
    getTree: async () => ({ sha: "t".repeat(40), tree: [], truncated: false }),
    getBlob: async () => "",
    listAllOpenPulls: async () => [{ number: 7, head: { ref: "docsworth/draft/rb-first-20261101T000000-abcdef", sha: "h".repeat(40) } }],
    listPullFiles: async () => ({ files: files.map((filename) => ({ filename, status: "added", sha: "b".repeat(40) })), more: false }),
  } as unknown as GitHubClient;
}
const repo = (root: string) => ({ config: { knowledge_root: root }, pages: [], invalid: [] }) as unknown as Repo;

describe("addTakenOnGitHub: an open draft PR's pages", () => {
  it("claims each page the PR adds, by its path and its name", async () => {
    const taken = takenInRepo(repo("knowledge"));
    expect(await addTakenOnGitHub(taken, github(["knowledge/runbooks/first.md", "knowledge/runbooks/second.md", "README.md"]), "acme/kb", "main", repo("knowledge"))).toBe(true);
    expect([...taken.paths].sort()).toEqual(["knowledge/runbooks/first.md", "knowledge/runbooks/second.md"]);
    expect([...taken.stems].sort()).toEqual(["first", "second"]);
  });

  it("reads a PR's pages for each checkout's own knowledge root, though one process keeps the listing", async () => {
    // Two checkouts of one repository in one server, rooted differently: the listing kept for the
    // first, which takes no page from it, mustn't hide the PR's pages from the second.
    const gh = github(["knowledge/runbooks/second.md"]);
    const docs = takenInRepo(repo("docs"));
    await addTakenOnGitHub(docs, gh, "acme/kb", "main", repo("docs"));
    expect(docs.paths.size).toBe(0);
    const knowledge = takenInRepo(repo("knowledge"));
    await addTakenOnGitHub(knowledge, gh, "acme/kb", "main", repo("knowledge"));
    expect([...knowledge.paths]).toEqual(["knowledge/runbooks/second.md"]);
  });
});
