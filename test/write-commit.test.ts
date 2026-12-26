import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FetchLike, GitHubClient, GitHubError } from "../src/core/github.js";
import { commitFiles, type FileChange, openChangePr, prMoved, prUncertain, PrUpdateError, updatePr, WriteError } from "../src/core/writes.js";
import { FakeGitHub } from "./fake-github.js";

// A change of several files as one commit (openChangePr), and one more commit on an open PR
// (updatePr): what each leaves behind when GitHub fails part-way (R16), and the write rule (R15),
// which every test here checks through the fake's violations.

const REPO = "acme/knowledge";
const PAGE = "knowledge/runbooks/a.md";
let gh: FakeGitHub;
const client = (fetch: FetchLike = gh.fetch) => new GitHubClient("alice", { fetch, sleep: async () => {} });
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

beforeEach(() => {
  gh = new FakeGitHub(REPO, "acme", { alice: { login: "alice", teams: ["platform"], push: true } });
  gh.push("main", PAGE, "# A\n");
  gh.push("main", "knowledge/runbooks/b.md", "# B, links to [A](a.md)\n");
});
afterEach(() => expect(gh.violations).toEqual([]));

const moveChanges = async (): Promise<FileChange[]> => [
  { path: PAGE, delete: true },
  { path: "knowledge/ops/a.md", bytes: Buffer.from("# A\n") },
  { path: "knowledge/ops/a.assets/x.png", bytes: PNG },
  { path: "knowledge/runbooks/b.md", bytes: Buffer.from("# B, links to [A](../ops/a.md)\n") },
];
const request = (changes: (base: string) => Promise<FileChange[]> = moveChanges) => ({ repo: REPO, baseBranch: "main", verb: "propose" as const, pageId: "rb-a", changes, commitMessage: "docs(rb-a): move", title: "Move: A", body: "b" });

describe("openChangePr: one commit, then the only ref it changes", () => {
  it("commits every file at once on the default branch's head, then creates a fresh branch at it", async () => {
    const before = gh.heads.get("main")!;
    const r = await openChangePr(client(), request());
    expect(r.branch).toMatch(/^docsworth\/propose\/rb-a-\d{8}T\d{6}-[0-9a-f]{6}$/);
    expect(gh.file(PAGE, r.branch)).toBeUndefined();
    expect(gh.file("knowledge/ops/a.md", r.branch)).toBe("# A\n");
    expect(gh.fileBytes("knowledge/ops/a.assets/x.png", r.branch)).toEqual(PNG);
    expect(gh.file("knowledge/runbooks/b.md", r.branch)).toContain("../ops/a.md");
    // One commit, on main's head, and main untouched.
    expect(gh.commits.get(gh.heads.get(r.branch)!)?.parent).toBe(before);
    expect(gh.heads.get("main")).toBe(before);
    expect(gh.file(PAGE)).toBe("# A\n");
    // The ref is created last, at the commit: no PUT, no ref before the objects.
    const kinds = gh.requests.map((q) => `${q.method} ${q.path.replace(/^\/repos\/acme\/knowledge/, "").replace(/[0-9a-f]{40}/, "<sha>")}`);
    expect(kinds).toEqual([
      "GET /git/ref/heads/main",
      "GET /git/commits/<sha>",
      "POST /git/blobs",
      "POST /git/blobs",
      "POST /git/blobs",
      "POST /git/trees",
      "POST /git/commits",
      "POST /git/refs",
      "POST /pulls",
    ]);
  });

  it("builds the change from the head it commits on", async () => {
    let seen = "";
    await openChangePr(client(), request(async (base) => ((seen = base), moveChanges())));
    expect(seen).toBe(gh.commits.get(gh.heads.get(gh.pulls[0]!.head)!)!.parent);
  });

  it.each([
    ["a blob", /\/git\/blobs$/],
    ["the tree", /\/git\/trees$/],
    ["the commit", /\/git\/commits$/],
  ])("a failure creating %s leaves no branch", async (_, path) => {
    gh.faults.push({ method: "POST", path, when: "before", status: 500 });
    await expect(openChangePr(client(), request())).rejects.toBeInstanceOf(GitHubError);
    expect(gh.createdBranches.size).toBe(0);
    expect([...gh.branches.keys()]).toEqual(["main"]);
  });

  it("a PR that fails to open: the branch goes once GitHub says there's no PR", async () => {
    gh.faults.push({ method: "POST", path: /\/pulls$/, when: "before", status: 500 });
    await expect(openChangePr(client(), request())).rejects.toMatchObject({ status: 500 });
    expect([...gh.branches.keys()]).toEqual(["main"]);
  });

  it("a PR opened whose answer was lost: the branch stays and the PR is returned", async () => {
    gh.faults.push({ method: "POST", path: /\/pulls$/, when: "after", status: 0 });
    const r = await openChangePr(client(), request());
    expect(r.number).toBe(1);
    expect(gh.branches.has(r.branch)).toBe(true);
  });

  it("an empty change, or one naming a path twice, is refused before anything is written", async () => {
    await expect(openChangePr(client(), request(async () => []))).rejects.toThrow(new WriteError("the change is empty"));
    await expect(openChangePr(client(), request(async () => [{ path: PAGE, delete: true }, { path: PAGE, bytes: Buffer.from("x") }]))).rejects.toThrow("a change names one path twice");
    expect(gh.createdBranches.size).toBe(0);
    expect(gh.requests.filter((q) => q.method !== "GET")).toEqual([]);
  });
});

describe("updatePr: one commit on an open PR, fast-forward only", () => {
  const BRANCH = "docsworth/propose/rb-a-20261102T000000-abcdef";
  async function openPr() {
    const c = client();
    await c.createBranch(REPO, BRANCH, gh.heads.get("main")!);
    gh.push(BRANCH, PAGE, "# A, proposed\n");
    await c.createPull(REPO, { title: "Proposed edit: A", head: BRANCH, base: "main", body: "b" });
    gh.createdBranches.clear(); // a later session: the branch is only the PR's
    return gh.heads.get(BRANCH)!;
  }
  const update = (head: string, fetch?: FetchLike) =>
    updatePr(client(fetch), { repo: REPO, baseBranch: "main", prNumber: 1, branch: BRANCH, head, pageId: "rb-a", changes: [{ path: PAGE, bytes: Buffer.from("# A, proposed again\n") }], commitMessage: "docs(rb-a): proposed edit" });

  it("adds one commit on the head it read", async () => {
    const head = await openPr();
    const { commit } = await update(head);
    expect(gh.heads.get(BRANCH)).toBe(commit);
    expect(gh.commits.get(commit)?.parent).toBe(head);
    expect(gh.file(PAGE, BRANCH)).toBe("# A, proposed again\n");
    expect(gh.pulls).toHaveLength(1);
  });

  it("refuses when the head moved since it was read, and leaves it", async () => {
    const head = await openPr();
    gh.push(BRANCH, "knowledge/runbooks/b.md", "# B, someone else's push\n");
    const moved = gh.heads.get(BRANCH);
    await expect(update(head)).rejects.toThrow(new PrUpdateError(prMoved(1)));
    expect(gh.heads.get(BRANCH)).toBe(moved);
  });

  it("GitHub's 422 (not a fast-forward) is the same refusal", async () => {
    const head = await openPr();
    gh.faults.push({ method: "PATCH", path: /git\/refs/, when: "before", status: 422 });
    await expect(update(head)).rejects.toThrow(new PrUpdateError(prMoved(1)));
    expect(gh.heads.get(BRANCH)).toBe(head);
  });

  it("another 4xx proves it refused, and is passed on as GitHub said it", async () => {
    const head = await openPr();
    gh.faults.push({ method: "PATCH", path: /git\/refs/, when: "before", status: 403 });
    await expect(update(head)).rejects.toMatchObject({ status: 403 });
    expect(gh.heads.get(BRANCH)).toBe(head);
  });

  it("applied with its answer lost: the ref read again shows the commit, so it succeeded", async () => {
    const head = await openPr();
    gh.faults.push({ method: "PATCH", path: /git\/refs/, when: "after", status: 0 });
    const { commit } = await update(head);
    expect(gh.heads.get(BRANCH)).toBe(commit);
  });

  it("a 5xx with the old head there is not proof it failed", async () => {
    const head = await openPr();
    gh.faults.push({ method: "PATCH", path: /git\/refs/, when: "before", status: 502 });
    await expect(update(head)).rejects.toThrow(new PrUpdateError(prUncertain(1)));
  });

  it("applied only after the read that showed the old head: still uncertain, and rightly", async () => {
    const head = await openPr();
    gh.faults.push({ method: "PATCH", path: /git\/refs/, when: "late", status: 0 });
    await expect(update(head)).rejects.toThrow(new PrUpdateError(prUncertain(1)));
    // It landed after all.
    expect(gh.commits.get(gh.heads.get(BRANCH)!)?.parent).toBe(head);
  });

  it.each([
    ["the default branch", "main"],
    ["a verify branch", "docsworth/verify/rb-a-20261102T000000-abcdef"],
    ["another page's branch", "docsworth/propose/rb-b-20261102T000000-abcdef"],
    ["a page whose id starts the same", "docsworth/propose/rb-a-b-20261102T000000-abcdef"],
    ["a branch of no Docsworth shape", "feature/rb-a"],
  ])("refuses %s before asking GitHub anything", async (_, branch) => {
    const head = await openPr();
    const n = gh.requests.length;
    await expect(updatePr(client(), { repo: REPO, baseBranch: "main", prNumber: 1, branch, head, pageId: "rb-a", changes: [{ path: PAGE, bytes: Buffer.from("x") }], commitMessage: "m" })).rejects.toThrow(
      new WriteError(`refusing to write to ${branch}`),
    );
    expect(gh.requests.length).toBe(n);
  });

  it("the documented limit: a head rewound to an ancestor between the last read and the move is fast-forwarded past", async () => {
    const head = await openPr();
    const ancestor = gh.commits.get(head)!.parent!;
    // Rewound by someone else at the last moment, after the re-read, as the PATCH goes out.
    const rewindingFetch: FetchLike = (url, init) => {
      if (init?.method === "PATCH") gh.rewind(BRANCH, ancestor);
      return gh.fetch(url, init);
    };
    const { commit } = await update(head, rewindingFetch);
    expect(gh.heads.get(BRANCH)).toBe(commit);
    expect(gh.commits.get(commit)?.parent).toBe(head); // the rewound commit is back under it
  });
});

describe("commitFiles", () => {
  it("sends a text with the tree where asked to, and anything that isn't text as a blob, byte for byte", async () => {
    const latin = Buffer.concat([Buffer.from("Caf"), Buffer.from([0xe9])]);
    gh.requests.length = 0;
    const commit = await commitFiles(client(), REPO, gh.heads.get("main")!, [{ path: "knowledge/a.md", bytes: Buffer.from("Café\n") }, { path: "knowledge/b.md", bytes: latin }], "m", { inline: true });
    expect(gh.requests.filter((r) => r.path.endsWith("/git/blobs")).length).toBe(1);
    expect(gh.commits.get(commit)?.files.get("knowledge/a.md")?.content).toBe("Café\n");
    expect(gh.commits.get(commit)?.files.get("knowledge/b.md")?.bytes).toEqual(latin);
  });

  it("removes a file with a tree entry of no blob, and keeps bytes as given", async () => {
    const c = client();
    const head = gh.heads.get("main")!;
    const commit = await commitFiles(c, REPO, head, [{ path: PAGE, delete: true }, { path: "knowledge/x.bin", bytes: PNG }], "m");
    expect(gh.commits.get(commit)?.files.has(PAGE)).toBe(false);
    expect(gh.commits.get(commit)?.files.get("knowledge/x.bin")?.bytes).toEqual(PNG);
    expect([...gh.branches.keys()]).toEqual(["main"]);
  });
});
