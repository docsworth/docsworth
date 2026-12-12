import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdoptError, adoptRepo, githubHost, githubName, sourcesLines } from "../src/core/adopt.js";
import { honoursNoLazyFetch, parseGitVersion } from "../src/core/freshness.js";
import { lintRepo } from "../src/core/lint.js";
import { loadRepo } from "../src/core/repo.js";
import { NOW } from "./helpers.js";
import { repoFixtures } from "./repo-fixture.js";

// `adopt --dates-from` names each copied page's file in `sources` (dogfood finding 19): the
// repository as GitHub names it, the file's path, and the newest commit on the repository's
// default branch that gave that path the page's content. What it can't name, it says why.

const { tempDir, writeAll, fixture, snapshot } = repoFixtures();
const adopt = (root: string, opts: Partial<Parameters<typeof adoptRepo>[1]> = {}) => adoptRepo(root, { now: NOW, ...opts });

/** git in `dir`, its commits dated `date`; stdout trimmed. */
const gitIn = (dir: string) => (date: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_DATE: `${date}T12:00:00Z`, GIT_COMMITTER_DATE: `${date}T12:00:00Z` },
  }).trim();

/** A source repo on `main`: each commit writes its files (null deletes one) on its date. */
function source(commits: { date: string; files: Record<string, string | null> }[]) {
  const dir = tempDir();
  const git = gitIn(dir);
  git("2025-01-01", "init", "-q", "-b", "main");
  const ids: string[] = [];
  for (const c of commits) {
    for (const [path, text] of Object.entries(c.files)) {
      if (text === null) rmSync(join(dir, path));
      else writeAll(dir, { [path]: text });
    }
    git(c.date, "add", "-A");
    git(c.date, "commit", "-q", "--allow-empty", "-m", `on ${c.date}`);
    ids.push(git(c.date, "rev-parse", "HEAD"));
  }
  return { dir, git, ids };
}

/** As a clone of `url` has it: the remote, its default branch's ref at `at`, and `refs/remotes/<remote>/HEAD` naming it. */
function published(dir: string, opts: { url?: string; remote?: string; at?: string; branch?: string } = {}) {
  const { url = "https://github.com/acme/payments.git", remote = "origin", at = "HEAD", branch = "main" } = opts;
  const git = gitIn(dir);
  git("2025-01-01", "remote", "add", remote, url);
  git("2025-01-01", "update-ref", `refs/remotes/${remote}/${branch}`, at);
  git("2025-01-01", "symbolic-ref", `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/${branch}`);
}

const A = "# Alpha\n\nThe steps.\n";
const B = "# Alpha\n\nOther steps.\n";
const FIELDS = (date: string, title = "Alpha", id = "alpha", type = "runbook") =>
  `title: ${title}\nid: ${id}\ntype: ${type}\nstatus: draft\nowner_team: platform\nlast_verified: ${date}\nreview_every: 90d\n`;
const block = (path: string, commit: string, repo = "acme/payments") => `sources:\n  - repo: ${repo}\n    path: ${path}\n    commit: ${commit}\n`;
const sourcesOf = (root: string) => Object.fromEntries(loadRepo(root).pages.map((p) => [p.path, p.sources ?? null]));

describe("adopt --dates-from: each copied page names its file in `sources`", () => {
  it("pins the newest commit on the default branch that gave the file the page's content, and the page lints clean", () => {
    const src = source([
      { date: "2025-01-10", files: { "docs/alpha.md": A } },
      { date: "2025-02-01", files: { "src/app.ts": "x\n" } },
    ]);
    published(src.dir);
    const { root, read } = fixture({ "knowledge/runbooks/alpha.md": A });
    const r = adopt(root, { datesFrom: [src.dir] });
    expect(read("knowledge/runbooks/alpha.md")).toBe(`---\n${FIELDS("2025-01-10")}${block("docs/alpha.md", src.ids[0]!)}---\n${A}`);
    expect(sourcesOf(root)).toEqual({ "knowledge/runbooks/alpha.md": [{ repo: "acme/payments", path: "docs/alpha.md", commit: src.ids[0] }] });
    // The page lints clean (the fixture repo lacks an index and a glossary, which aren't the page's).
    expect(lintRepo(loadRepo(root), NOW).diagnostics.filter((d) => d.path === "knowledge/runbooks/alpha.md")).toEqual([]);
    expect(r.sourcesFrom).toEqual([{ repo: realpathSync(src.dir), github: "acme/payments", branch: "main", pinned: 1, matched: 1, why: null }]);
    expect(r.unpinned).toEqual([]);
  });

  it("pins content that came back at the commit that brought it back", () => {
    const src = source([
      { date: "2025-01-01", files: { "docs/alpha.md": A } },
      { date: "2025-02-01", files: { "docs/alpha.md": B } },
      { date: "2025-03-01", files: { "docs/alpha.md": A } },
    ]);
    published(src.dir);
    const { root } = fixture({ "knowledge/a.md": A, "knowledge/b.md": B });
    adopt(root, { datesFrom: [src.dir] });
    expect(sourcesOf(root)).toEqual({
      "knowledge/a.md": [{ repo: "acme/payments", path: "docs/alpha.md", commit: src.ids[2] }],
      "knowledge/b.md": [{ repo: "acme/payments", path: "docs/alpha.md", commit: src.ids[1] }],
    });
  });

  it("pins a file that changed since at its old version, so stale reports the change", () => {
    const src = source([
      { date: "2025-01-10", files: { "docs/alpha.md": A } },
      { date: "2025-06-01", files: { "docs/alpha.md": B } },
    ]);
    published(src.dir);
    const { root } = fixture({ "knowledge/a.md": A });
    adopt(root, { datesFrom: [src.dir] });
    expect(sourcesOf(root)).toEqual({ "knowledge/a.md": [{ repo: "acme/payments", path: "docs/alpha.md", commit: src.ids[0] }] });
  });

  it("takes the newest introduction by ancestry, not by date: a branch's backdated commits after an older, later-dated one", () => {
    // main: I1 gives docs/a.md A on 06-01. A branch from I1, backdated, changes it to B and back
    // to A (I2), then merges after main's own later commit. Walked by date, I1 comes before I2.
    const src = source([{ date: "2025-01-01", files: { "docs/a.md": "# Base\n" } }]);
    writeAll(src.dir, { "docs/a.md": A });
    src.git("2025-06-01", "commit", "-qam", "I1");
    src.git("2025-06-01", "checkout", "-qb", "side");
    writeAll(src.dir, { "docs/a.md": B });
    src.git("2025-01-02", "commit", "-qam", "back to B, backdated");
    writeAll(src.dir, { "docs/a.md": A });
    src.git("2025-01-03", "commit", "-qam", "I2, backdated");
    const i2 = src.git("2025-01-03", "rev-parse", "HEAD");
    src.git("2025-06-02", "checkout", "-q", "main");
    writeAll(src.dir, { "other.txt": "o\n" });
    src.git("2025-06-02", "add", "-A");
    src.git("2025-06-02", "commit", "-qm", "main moves on");
    src.git("2025-06-03", "merge", "-q", "--no-ff", "-m", "merge side", "side");
    published(src.dir);
    const { root } = fixture({ "knowledge/a.md": A });
    adopt(root, { datesFrom: [src.dir] });
    expect(sourcesOf(root)).toEqual({ "knowledge/a.md": [{ repo: "acme/payments", path: "docs/a.md", commit: i2 }] });
  });

  it("names no file `sources` would refuse: a path with a control character", () => {
    const src = source([{ date: "2025-01-01", files: { "README": "r\n" } }]);
    const blob = execFileSync("git", ["-C", src.dir, "hash-object", "-w", "--stdin"], { input: A, encoding: "utf8" }).trim();
    const tree = execFileSync("git", ["-C", src.dir, "mktree", "-z"], { input: Buffer.concat([Buffer.from(`100644 blob ${blob}\ta\x01.md`), Buffer.from([0])]), encoding: "utf8" }).trim();
    src.git("2025-01-10", "update-ref", "refs/heads/main", src.git("2025-01-10", "commit-tree", tree, "-p", "HEAD", "-m", "odd name"));
    published(src.dir);
    const { root } = fixture({ "knowledge/a.md": A });
    const r = adopt(root, { datesFrom: [src.dir] });
    expect(sourcesOf(root)).toEqual({ "knowledge/a.md": null });
    expect(r.unpinned).toEqual([
      {
        path: "knowledge/a.md",
        reason:
          "`sources` can't name it: `sources[0].path` must be a file's path from the repository's top: `/`-separated, with no empty, `.` or `..` segment, no backslash or control character, and at most 1024 characters",
      },
    ]);
  });

  it("pins the path's own commit, not a newer one that gave the content to a path since removed", () => {
    const src = source([
      { date: "2025-01-10", files: { "docs/x.md": A } },
      { date: "2025-02-10", files: { "docs/y.md": A } },
      { date: "2025-03-10", files: { "docs/y.md": null } },
    ]);
    published(src.dir);
    const { root } = fixture({ "knowledge/a.md": A });
    adopt(root, { datesFrom: [src.dir] });
    expect(sourcesOf(root)).toEqual({ "knowledge/a.md": [{ repo: "acme/payments", path: "docs/x.md", commit: src.ids[0] }] });
  });

  it("names a moved file by the path that holds the content now", () => {
    const src = source([{ date: "2025-01-10", files: { "docs/old.md": A } }]);
    src.git("2025-03-01", "mv", "docs/old.md", "docs/new.md");
    src.git("2025-03-01", "commit", "-qm", "move");
    const moved = src.git("2025-03-01", "rev-parse", "HEAD");
    published(src.dir);
    const { root } = fixture({ "knowledge/a.md": A });
    adopt(root, { datesFrom: [src.dir] });
    expect(sourcesOf(root)).toEqual({ "knowledge/a.md": [{ repo: "acme/payments", path: "docs/new.md", commit: moved }] });
  });

  it("pins the tip where only a merge put the content at its path, since no commit's own change did", () => {
    const src = source([{ date: "2025-01-10", files: { "docs/old.md": A } }]);
    src.git("2025-02-01", "checkout", "-qb", "side");
    writeAll(src.dir, { "side.txt": "s\n" });
    src.git("2025-02-01", "add", "-A");
    src.git("2025-02-01", "commit", "-qm", "side");
    src.git("2025-02-02", "checkout", "-q", "main");
    writeAll(src.dir, { "main.txt": "m\n" });
    src.git("2025-02-02", "add", "-A");
    src.git("2025-02-02", "commit", "-qm", "main");
    src.git("2025-02-03", "merge", "-q", "--no-ff", "--no-commit", "side");
    src.git("2025-02-03", "mv", "docs/old.md", "docs/new.md");
    src.git("2025-02-03", "commit", "-qm", "merge, and move");
    const tip = src.git("2025-02-03", "rev-parse", "HEAD");
    published(src.dir);
    const { root } = fixture({ "knowledge/a.md": A });
    adopt(root, { datesFrom: [src.dir] });
    expect(sourcesOf(root)).toEqual({ "knowledge/a.md": [{ repo: "acme/payments", path: "docs/new.md", commit: tip }] });
  });

  it("names no file when the content is at several paths, now or, gone from all, before", () => {
    const now = source([{ date: "2025-01-10", files: { "docs/a.md": A, "docs/b.md": A } }]);
    published(now.dir);
    const before = source([
      { date: "2025-01-10", files: { "x.md": A, "y.md": A } },
      { date: "2025-02-10", files: { "x.md": B, "y.md": "# Y\n" } },
    ]);
    published(before.dir);
    for (const dir of [now.dir, before.dir]) {
      const { root, read } = fixture({ "knowledge/a.md": A });
      const r = adopt(root, { datesFrom: [dir] });
      expect(read("knowledge/a.md")).not.toContain("sources:");
      const files = dir === now.dir ? "docs/a.md, docs/b.md" : "x.md, y.md";
      expect(r.unpinned).toEqual([{ path: "knowledge/a.md", reason: `its content is in 2 files on origin/main (${files}): add \`sources\` by hand` }]);
      expect(r.sourcesFrom).toEqual([{ repo: realpathSync(dir), github: "acme/payments", branch: "main", pinned: 0, matched: 1, why: null }]);
    }
  });

  it("names no file for content the default branch doesn't have: a local commit not pushed", () => {
    const src = source([{ date: "2025-01-10", files: { "docs/alpha.md": B } }]);
    published(src.dir);
    writeAll(src.dir, { "docs/alpha.md": A });
    src.git("2025-02-01", "commit", "-qam", "local only");
    const { root } = fixture({ "knowledge/a.md": A });
    const r = adopt(root, { datesFrom: [src.dir] });
    // Dated from the source's HEAD, as before; pinned only to what its default branch has.
    expect(loadRepo(root).pages[0]!.last_verified).toBe("2025-02-01");
    expect(sourcesOf(root)).toEqual({ "knowledge/a.md": null });
    expect(r.unpinned).toEqual([{ path: "knowledge/a.md", reason: "no commit on origin/main gave a file this content" }]);
  });

  it("names no symbolic link, though its blob is the page's content", () => {
    const src = source([{ date: "2025-01-10", files: { "README": "r\n" } }]);
    symlinkSync("elsewhere.md", join(src.dir, "link.md"));
    src.git("2025-01-20", "add", "-A");
    src.git("2025-01-20", "commit", "-qm", "link");
    published(src.dir);
    const { root } = fixture({ "knowledge/a.md": "elsewhere.md" });
    const r = adopt(root, { datesFrom: [src.dir] });
    expect(sourcesOf(root)).toEqual({ "knowledge/a.md": null });
    expect(r.unpinned).toEqual([{ path: "knowledge/a.md", reason: "no commit on origin/main gave a file this content" }]);
  });

  it("names no file whose path isn't UTF-8, which `sources` can't hold", () => {
    const src = source([{ date: "2025-01-01", files: { "README": "r\n" } }]);
    const blob = execFileSync("git", ["-C", src.dir, "hash-object", "-w", "--stdin"], { input: A, encoding: "utf8" }).trim();
    const mktree = (entries: Buffer[]) => execFileSync("git", ["-C", src.dir, "mktree", "-z"], { input: Buffer.concat(entries), encoding: "utf8" }).trim();
    const entry = (head: string, name: string) => Buffer.concat([Buffer.from(`${head}\t`), Buffer.from(name, "latin1"), Buffer.from([0])]);
    const docs = mktree([entry(`100644 blob ${blob}`, "caf\xe9.md")]);
    const top = mktree([entry(`040000 tree ${docs}`, "docs")]);
    const commit = src.git("2025-01-10", "commit-tree", top, "-p", "HEAD", "-m", "latin1 name");
    src.git("2025-01-10", "update-ref", "refs/heads/main", commit);
    published(src.dir);
    const { root } = fixture({ "knowledge/a.md": A });
    const r = adopt(root, { datesFrom: [src.dir] });
    expect(sourcesOf(root)).toEqual({ "knowledge/a.md": null });
    expect(r.unpinned).toEqual([{ path: "knowledge/a.md", reason: "its file's path on origin/main isn't UTF-8, which `sources` can't name" }]);
  });

  it("names the file of a CRLF copy that git stores with LF, writing the block with the page's line endings", () => {
    const crlf = A.replace(/\n/g, "\r\n");
    const src = source([{ date: "2025-01-20", files: { ".gitattributes": "*.md text eol=crlf\n", "docs/alpha.md": crlf } }]);
    published(src.dir);
    const { root, read } = fixture({ "knowledge/runbooks/alpha.md": crlf });
    adopt(root, { datesFrom: [src.dir] });
    expect(read("knowledge/runbooks/alpha.md")).toBe(`---\n${FIELDS("2025-01-20")}${block("docs/alpha.md", src.ids[0]!)}---\n${A}`.replace(/\n/g, "\r\n"));
  });

  it("adds the block to a copy that has every other field, and leaves a page's own `sources` as it is", () => {
    const complete = `---\n${FIELDS("2025-01-05")}---\n${A}`;
    const own = `---\nsources: []\n---\n${B}`;
    const src = source([{ date: "2025-01-10", files: { "docs/complete.md": complete, "docs/own.md": own } }]);
    published(src.dir);
    const { root, read } = fixture({ "knowledge/runbooks/complete.md": complete, "knowledge/runbooks/own.md": own });
    const r = adopt(root, { datesFrom: [src.dir] });
    expect(read("knowledge/runbooks/complete.md")).toBe(`---\n${block("docs/complete.md", src.ids[0]!)}${FIELDS("2025-01-05")}---\n${A}`);
    expect(read("knowledge/runbooks/own.md")).toBe(`---\n${FIELDS("2025-01-10", "Alpha", "own")}sources: []\n---\n${B}`);
    expect(r.adopted).toEqual(["knowledge/runbooks/complete.md", "knowledge/runbooks/own.md"]);
    expect(r.unpinned).toEqual([]);
  });

  it("says why a copy with every field gets no file, though it's left unchanged", () => {
    const complete = `---\n${FIELDS("2025-01-05")}---\n${A}`;
    const src = source([{ date: "2025-01-10", files: { "docs/a.md": complete, "docs/b.md": complete } }]);
    published(src.dir);
    const { root, read } = fixture({ "knowledge/runbooks/alpha.md": complete });
    const r = adopt(root, { datesFrom: [src.dir] });
    expect(read("knowledge/runbooks/alpha.md")).toBe(complete);
    expect(r.unchanged).toEqual(["knowledge/runbooks/alpha.md"]);
    expect(r.unpinned).toEqual([{ path: "knowledge/runbooks/alpha.md", reason: "its content is in 2 files on origin/main (docs/a.md, docs/b.md): add `sources` by hand" }]);
    expect(r.sourcesFrom).toMatchObject([{ pinned: 0, matched: 1 }]);
  });

  it("counts a copy that keeps its own `sources` as copied from its repo, though adopt rewrites it", () => {
    const own = "---\nlast_verified: 2025-01-05\nsources: []\n---\n# Alpha\n";
    const src = source([{ date: "2025-01-10", files: { "docs/own.md": own } }]);
    published(src.dir);
    const { root } = fixture({ "knowledge/runbooks/own.md": own });
    const r = adopt(root, { datesFrom: [src.dir] });
    expect(r.adopted).toEqual(["knowledge/runbooks/own.md"]);
    expect(r.sourcesFrom).toMatchObject([{ pinned: 0, matched: 1 }]);
  });

  it("writes nothing of sources with --no-sources, and reports none", () => {
    const src = source([{ date: "2025-01-10", files: { "docs/alpha.md": A } }]);
    published(src.dir);
    const { root, read } = fixture({ "knowledge/runbooks/alpha.md": A });
    const r = adopt(root, { datesFrom: [src.dir], sources: false });
    expect(read("knowledge/runbooks/alpha.md")).toBe(`---\n${FIELDS("2025-01-10")}---\n${A}`);
    expect(Object.keys(r)).not.toContain("sourcesFrom");
    expect(Object.keys(r)).not.toContain("unpinned");
  });

  it("names no file for a page dated from the knowledge repo's own history or today, and doesn't list them", () => {
    const src = source([{ date: "2025-01-10", files: { "docs/alpha.md": A } }]);
    published(src.dir);
    const { root } = fixture({ "knowledge/own.md": B });
    const git = gitIn(root);
    git("2026-10-01", "init", "-q");
    git("2026-10-01", "add", "-A");
    git("2026-10-01", "commit", "-qm", "own");
    writeFileSync(join(root, "knowledge/new.md"), "# New\n");
    const r = adopt(root, { datesFrom: [src.dir] });
    expect(sourcesOf(root)).toEqual({ "knowledge/new.md": null, "knowledge/own.md": null });
    expect(r.unpinned).toEqual([]);
    expect(r.sourcesFrom).toEqual([{ repo: realpathSync(src.dir), github: "acme/payments", branch: "main", pinned: 0, matched: 0, why: null }]);
  });

  it("dates, and names no file for, content only a merge's conflict resolution made (the stated gap)", () => {
    const src = source([{ date: "2025-01-10", files: { "docs/a.md": "base\n" } }]);
    src.git("2025-02-01", "checkout", "-qb", "side");
    writeAll(src.dir, { "docs/a.md": "side\n" });
    src.git("2025-02-01", "commit", "-qam", "side");
    src.git("2025-02-02", "checkout", "-q", "main");
    writeAll(src.dir, { "docs/a.md": "main\n" });
    src.git("2025-02-02", "commit", "-qam", "main");
    expect(() => src.git("2025-02-03", "merge", "-q", "side")).toThrow();
    writeAll(src.dir, { "docs/a.md": A });
    src.git("2025-02-03", "commit", "-qam", "resolved");
    published(src.dir);
    const { root, read } = fixture({ "knowledge/a.md": A });
    const r = adopt(root, { datesFrom: [src.dir] });
    expect(read("knowledge/a.md")).not.toContain("sources:");
    expect(r.datedToday).toEqual(["knowledge/a.md"]);
    expect(r.unpinned).toEqual([]);
  });
});

describe("adopt --dates-from: which repository, as GitHub names it", () => {
  it("reads a GitHub name from each form of remote URL, and refuses what isn't one", () => {
    const cases: [string, string][] = [
      ["https://github.com/acme/payments.git", "acme/payments"],
      ["https://github.com/acme/payments", "acme/payments"],
      ["https://github.com/acme/payments/", "acme/payments"],
      ["https://x-access-token:s3cret@github.com/acme/payments.git", "acme/payments"],
      ["git@github.com:acme/payments.git", "acme/payments"],
      ["github.com:acme/payments", "acme/payments"],
      ["ssh://git@github.com/acme/payments.git", "acme/payments"],
      ["ssh://git@github.com:22/acme/payments", "acme/payments"],
      ["git://github.com/acme/payments.git", "acme/payments"],
      // An SSH alias (`~/.ssh/config`'s Host): a name without a dot.
      ["git@github-work:acme/payments.git", "acme/payments"],
      ["ssh://git@github-work/acme/payments.git", "acme/payments"],
    ];
    for (const [url, slug] of cases) expect(githubName(url, "github.com"), url).toEqual({ slug });
    const refused: [string, string][] = [
      ["https://gitlab.example.com/acme/payments.git", "is on gitlab.example.com, not on github.com"],
      ["git@gitlab.example.com:acme/payments.git", "is on gitlab.example.com, not on github.com"],
      ["https://github-work/acme/payments.git", "is on github-work, not on github.com"],
      ["localhost:acme/payments", "is on localhost, not on github.com"],
      ["ssh://git@[::1]/acme/payments.git", "is on [::1], not on github.com"],
      ["/srv/git/payments.git", "is a path on this machine, not a repository on GitHub"],
      ["../payments", "is a path on this machine, not a repository on GitHub"],
      ["file:///srv/git/payments.git", "is a path on this machine, not a repository on GitHub"],
      ["file://localhost/srv/git/payments.git", "is a path on this machine, not a repository on GitHub"],
      ["https://github.com/acme/payments/extra", "doesn't name a repository as owner/name"],
      ["https://github.com/acme", "doesn't name a repository as owner/name"],
      ["git@github.com:/acme/payments.git", "doesn't name a repository as owner/name"],
      ["https://github.com/ac%20me/payments", "doesn't name a repository as owner/name"],
    ];
    for (const [url, why] of refused) expect(githubName(url, "github.com"), url).toEqual({ why });
    // Never the URL itself in a reason: it can hold a token.
    expect(JSON.stringify(githubName("https://x:s3cret@gitlab.example.com/a/b", "github.com"))).not.toContain("s3cret");
    // GitHub Enterprise Server: the config's api_url names the host.
    expect(githubName("https://ghe.example.com/acme/payments", "ghe.example.com")).toEqual({ slug: "acme/payments" });
    expect(githubName("https://github.com/acme/payments", "ghe.example.com")).toEqual({ why: "is on github.com, not on ghe.example.com" });
    // The host from the config's api_url: GHES serves its API under the same host, GHE.com from `api.`.
    const host = (api_url?: string) => githubHost({ github: { org: "acme", api_url } } as Parameters<typeof githubHost>[0]);
    expect(host()).toBe("github.com");
    expect(host("https://api.github.com")).toBe("github.com");
    expect(host("https://ghe.example.com/api/v3")).toBe("ghe.example.com");
    expect(host("https://api.acme.ghe.com")).toBe("acme.ghe.com");
    expect(host("https://api.acme.ghe.com/")).toBe("acme.ghe.com");
  });

  /** One page copied from a source whose remotes `setUp` arranges; the repo's line in the report. */
  const reported = (setUp: (dir: string) => void, config?: string) => {
    const src = source([{ date: "2025-01-10", files: { "docs/alpha.md": A } }]);
    setUp(src.dir);
    const { root, read } = fixture({ "knowledge/a.md": A }, { config });
    const r = adopt(root, { datesFrom: [src.dir] });
    return { line: r.sourcesFrom![0]!, text: read("knowledge/a.md") };
  };
  const whyOf = (setUp: (dir: string) => void, config?: string) => {
    const { line, text } = reported(setUp, config);
    expect(text).not.toContain("sources:");
    expect(line).toMatchObject({ github: null, branch: null, pinned: 0, matched: 1 });
    return line.why;
  };

  it("takes origin, else the only remote, and says why it takes none", () => {
    expect(whyOf(() => {})).toBe("has no remote to name it on GitHub");
    expect(
      whyOf((dir) => {
        published(dir, { remote: "upstream" });
        published(dir, { remote: "fork", url: "https://github.com/me/payments.git" });
      }),
    ).toBe("has several remotes and none named origin");
    expect(reported((dir) => published(dir, { remote: "upstream" })).line).toMatchObject({ github: "acme/payments", branch: "main", pinned: 1, why: null });
    // A remote that pushes to two: named by its first URL, which fetch uses.
    const twoUrls = (dir: string) => {
      published(dir);
      gitIn(dir)("2025-01-01", "config", "--add", "remote.origin.url", "https://gitlab.example.com/mirror/payments.git");
    };
    expect(reported(twoUrls).line).toMatchObject({ github: "acme/payments", pinned: 1, why: null });
    expect(whyOf((dir) => published(dir, { url: "https://gitlab.example.com/acme/payments.git" }))).toBe("its remote `origin` is on gitlab.example.com, not on github.com");
    // The URL as configured, not as insteadOf rewrites it for fetching (here, to a mirror).
    const mirrored = (dir: string) => {
      published(dir);
      // The longest match wins, so this one beats any the machine's own config has for github.com.
      gitIn(dir)("2025-01-01", "config", "url.https://mirror.example.com/acme/.insteadOf", "https://github.com/acme/");
    };
    expect(reported(mirrored).line).toMatchObject({ github: "acme/payments", pinned: 1, why: null });
  });

  it("needs origin's default branch from refs/remotes/origin/HEAD, under refs/remotes/origin/, naming a commit", () => {
    const fix = "run `git remote set-head origin --auto` in it";
    expect(whyOf((dir) => gitIn(dir)("2025-01-01", "remote", "add", "origin", "https://github.com/acme/payments.git"))).toBe(
      `doesn't know origin's default branch (refs/remotes/origin/HEAD): ${fix}`,
    );
    const pointed = (target: string) => (dir: string) => {
      const git = gitIn(dir);
      git("2025-01-01", "remote", "add", "origin", "https://github.com/acme/payments.git");
      git("2025-01-01", "symbolic-ref", "refs/remotes/origin/HEAD", target);
    };
    expect(whyOf(pointed("refs/heads/main"))).toBe(`its refs/remotes/origin/HEAD points outside refs/remotes/origin/: ${fix}`);
    expect(whyOf(pointed("refs/remotes/origin/gone"))).toBe(`its refs/remotes/origin/HEAD names no commit: ${fix}`);
  });

  it("names its branch, whatever it's called", () => {
    expect(reported((dir) => published(dir, { branch: "legion-main" })).line).toMatchObject({ github: "acme/payments", branch: "legion-main", pinned: 1 });
  });

  it("never names the knowledge repository itself", () => {
    const config = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: Acme/Payments\n";
    expect(whyOf((dir) => published(dir), config)).toBe("its remote `origin` is the knowledge repository itself (github.repo)");
    // Given as --dates-from: its own history dates the page; nothing names it.
    const { root, read } = fixture({ "knowledge/a.md": A });
    const git = gitIn(root);
    git("2025-03-03", "init", "-q", "-b", "main");
    git("2025-03-03", "add", "-A");
    git("2025-03-03", "commit", "-qm", "seed");
    published(root);
    const r = adopt(root, { datesFrom: [root] });
    expect(read("knowledge/a.md")).not.toContain("sources:");
    expect(r.sourcesFrom).toEqual([{ repo: realpathSync(root), github: null, branch: null, pinned: 0, matched: 1, why: "is the knowledge repository itself" }]);
  });
});

describe("adopt --dates-from: read-only, as freshness is", () => {
  /** Runs `fn` with a git first on PATH that runs `sh`, then the real git. */
  function withFakeGit(sh: string, fn: () => void) {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const shim = tempDir();
    writeFileSync(join(shim, "git"), `#!/bin/sh\n${sh}\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const saved = process.env.PATH;
    process.env.PATH = `${shim}:${saved}`;
    try {
      fn();
    } finally {
      process.env.PATH = saved;
    }
  }

  it("refuses a partial clone whose git would fetch what it lacks, before reading any object, changing nothing", () => {
    const src = source([{ date: "2025-01-10", files: { "docs/alpha.md": A } }]);
    published(src.dir);
    gitIn(src.dir)("2025-01-01", "config", "remote.origin.promisor", "true");
    const { root } = fixture({ "knowledge/a.md": A });
    const before = snapshot(root);
    const calls = join(tempDir(), "calls");
    let err: unknown;
    withFakeGit(`echo "$*" >> '${calls}'\nfor a in "$@"; do [ "$a" = "--version" ] && { echo "git version 2.44.0"; exit 0; }; done`, () => {
      try {
        adopt(root, { datesFrom: [src.dir] });
      } catch (e) {
        err = e;
      }
    });
    expect(err).toBeInstanceOf(AdoptError);
    expect((err as Error).message).toBe(
      `--dates-from \`${src.dir}\` is in a partial clone, and git 2.44.0 can't be kept from fetching what it lacks (2.44.1, 2.45.1, and 2.46 or later can): upgrade git, or use a full clone`,
    );
    const ran = readFileSync(calls, "utf8").trim().split("\n");
    // Only where the repo is, git's version and its config: no history, tree, ref or object read.
    expect(ran.filter((c) => !/ (rev-parse --show-toplevel|--version|config --get-regexp .*)$/.test(c))).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  });

  /** A knowledge repo with history: `own.md` committed on its date, `a.md` (a copy of A) not. */
  const knowledgeWithHistory = () => {
    const { root } = fixture({ "knowledge/own.md": B });
    const git = gitIn(root);
    git("2026-10-01", "init", "-q");
    git("2026-10-01", "add", "-A");
    git("2026-10-01", "commit", "-qm", "own");
    writeFileSync(join(root, "knowledge/a.md"), A);
    return root;
  };

  it("runs every git call with lazy fetching off: the sources' history, and the knowledge repo's own, with or without --dates-from", () => {
    const src = source([{ date: "2025-01-10", files: { "docs/alpha.md": A } }]);
    published(src.dir);
    const root = knowledgeWithHistory();
    const plain = knowledgeWithHistory();
    const log = join(tempDir(), "fetching");
    const calls = join(tempDir(), "calls");
    withFakeGit(`echo "$*" >> '${calls}'\n[ "$GIT_NO_LAZY_FETCH" = 1 ] || echo "$*" >> '${log}'`, () => {
      adopt(root, { datesFrom: [src.dir] });
      adopt(plain);
    });
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe("");
    // The knowledge repos' own history was read, both ways.
    const ran = readFileSync(calls, "utf8");
    expect(ran).toContain(`-C ${realpathSync(root)} -c log.showSignature=false log -z`);
    expect(ran).toContain(`-C ${realpathSync(plain)} -c log.showSignature=false -c log.follow=false --literal-pathspecs log`);
    expect(sourcesOf(root)["knowledge/a.md"]).toHaveLength(1);
    expect(loadRepo(plain).byPath.get("knowledge/own.md")?.last_verified).toBe("2026-10-01");
  });

  it("dates nothing from a knowledge repo in a partial clone whose git would fetch: its pages are dated today", () => {
    const root = knowledgeWithHistory();
    gitIn(root)("2025-01-01", "config", "remote.origin.promisor", "true");
    const calls = join(tempDir(), "calls");
    withFakeGit(`echo "$*" >> '${calls}'\nfor a in "$@"; do [ "$a" = "--version" ] && { echo "git version 2.45.0"; exit 0; }; done`, () => {
      adopt(root);
    });
    expect(loadRepo(root).byPath.get("knowledge/own.md")?.last_verified).toBe("2026-11-02");
    expect(readFileSync(calls, "utf8").split("\n").filter((c) => / log /.test(c))).toEqual([]);
    // Said, not silent.
    const r = (() => {
      let out: ReturnType<typeof adopt> | undefined;
      withFakeGit(`for a in "$@"; do [ "$a" = "--version" ] && { echo "git version 2.45.0"; exit 0; }; done`, () => {
        out = adopt(root, { dryRun: true });
      });
      return out!;
    })();
    expect(r.hints).toContain(
      "this repository's history wasn't read, so pages it would date are dated today: it is in a partial clone, and git 2.45.0 can't be kept from fetching what it lacks (2.44.1, 2.45.1, and 2.46 or later can): upgrade git, or use a full clone",
    );
  });

  it("dates a blob-filtered clone's pages by its history without fetching, a moved and edited page included", () => {
    const { root: origin } = fixture({ "knowledge/old.md": `# Old\n\n${"A line that stays the same.\n".repeat(20)}`, "knowledge/other.md": "# Other\n" });
    const git = gitIn(origin);
    git("2025-01-01", "init", "-q");
    git("2025-01-01", "add", "-A");
    git("2025-01-01", "commit", "-qm", "seed");
    git("2025-02-01", "mv", "knowledge/old.md", "knowledge/new.md");
    writeFileSync(join(origin, "knowledge/new.md"), `# New\n\n${"A line that stays the same.\n".repeat(20)}`);
    git("2025-02-01", "commit", "-qam", "move and edit");
    git("2025-02-01", "config", "uploadpack.allowFilter", "true");
    const clone = join(tempDir(), "clone");
    execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${origin}`, clone], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    const packs = () => readdirSync(join(clone, ".git/objects/pack")).sort();
    const before = packs();
    const r = adopt(clone);
    const dates = Object.fromEntries(loadRepo(clone).pages.map((p) => [p.path, p.last_verified]));
    if (honoursNoLazyFetch(parseGitVersion(execFileSync("git", ["--version"], { encoding: "utf8" }))!)) {
      // Renames aren't looked for: the old blob a rename's similarity needs was never fetched.
      expect(dates).toEqual({ "knowledge/new.md": "2025-02-01", "knowledge/other.md": "2025-01-01" });
      expect(r.hints).toEqual([]);
    } else expect(dates).toEqual({ "knowledge/new.md": "2026-11-02", "knowledge/other.md": "2026-11-02" });
    expect(packs()).toEqual(before);
  });

  it("says why, when the knowledge repo's own history can't be read, rather than dating its pages today in silence", () => {
    const root = knowledgeWithHistory();
    let r: ReturnType<typeof adopt> | undefined;
    withFakeGit(`case "$*" in *"--name-only"*) echo "fatal: broken" >&2; exit 128;; esac`, () => {
      r = adopt(root, { dryRun: true });
    });
    expect(r!.hints).toContain("this repository's history couldn't be read, so its pages are dated today: git says `fatal: broken`");
  });

  it("says nothing of a knowledge repo that has no commits yet: there's no history to read", () => {
    const { root } = fixture({ "knowledge/a.md": A });
    gitIn(root)("2025-01-01", "init", "-q");
    expect(adopt(root, { dryRun: true }).hints).toEqual([]);
  });

  it("reads the knowledge repo's own history without running its gpg.program", () => {
    const root = knowledgeWithHistory();
    const git = gitIn(root);
    git("2026-10-02", "add", "-A");
    const when = Date.UTC(2026, 9, 2, 12) / 1000;
    const signed = [
      `tree ${git("2026-10-02", "write-tree")}`,
      `parent ${git("2026-10-02", "rev-parse", "HEAD")}`,
      `author t <t@example.com> ${when} +0000`,
      `committer t <t@example.com> ${when} +0000`,
      "gpgsig -----BEGIN PGP SIGNATURE-----",
      " ",
      " abc",
      " -----END PGP SIGNATURE-----",
      "",
      "Signed",
      "",
    ].join("\n");
    const commit = execFileSync("git", ["-C", root, "hash-object", "-t", "commit", "-w", "--stdin"], { input: signed, encoding: "utf8" }).trim();
    git("2026-10-02", "update-ref", "HEAD", commit);
    const marker = join(tempDir(), "ran");
    const verifier = join(tempDir(), "verify.sh");
    writeFileSync(verifier, `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
    git("2026-10-02", "config", "gpg.program", verifier);
    git("2026-10-02", "config", "log.showSignature", "true");
    // The control: git's own log, reading the config, runs it.
    git("2026-10-02", "log", "-1");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    adopt(root);
    expect(existsSync(marker)).toBe(false);
    expect(loadRepo(root).byPath.get("knowledge/a.md")?.last_verified).toBe("2026-10-02");
  });
});

describe("adopt: the sources block", () => {
  it("quotes a commit YAML 1.1 would read as a number, and writes each entry's fields in order", () => {
    const digits = "1".repeat(40);
    expect(sourcesLines([{ repo: "acme/p", path: "docs/a.md", commit: digits }], "\n")).toBe(`sources:\n  - repo: acme/p\n    path: docs/a.md\n    commit: "${digits}"\n`);
    expect(sourcesLines([{ repo: "acme/p", path: "docs/a b.md", commit: "a".repeat(40) }], "\r\n")).toBe(`sources:\r\n  - repo: acme/p\r\n    path: docs/a b.md\r\n    commit: ${"a".repeat(40)}\r\n`);
  });
});

describe("adopt --dates-from: what it pinned, through the real CLI", () => {
  it("prints each repo's pins and why a page or repo has none, and the same as JSON", () => {
    const src = source([{ date: "2025-01-10", files: { "docs/alpha.md": A, "docs/twin.md": B, "docs/twin2.md": B } }]);
    published(src.dir);
    const bare = source([{ date: "2025-01-11", files: { "x.md": "# X\n" } }]);
    const { root } = fixture({ "knowledge/a.md": A, "knowledge/b.md": B, "knowledge/x.md": "# X\n" });
    const cli = (...args: string[]) =>
      execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "adopt", root, "--dates-from", src.dir, "--dates-from", bare.dir, "--dry-run", ...args], {
        encoding: "utf8",
      });
    const lines = cli().split("\n");
    expect(lines).toContain(`pinned     1 page to acme/payments at main (from ${realpathSync(src.dir)})`);
    expect(lines).toContain("unpinned   knowledge/b.md: its content is in 2 files on origin/main (docs/twin.md, docs/twin2.md): add `sources` by hand");
    expect(lines).toContain(`not pinned ${realpathSync(bare.dir)}: has no remote to name it on GitHub (1 page copied from it)`);
    expect(JSON.parse(cli("--json"))).toMatchObject({
      sourcesFrom: [
        { repo: realpathSync(src.dir), github: "acme/payments", branch: "main", pinned: 1, matched: 2, why: null },
        { repo: realpathSync(bare.dir), github: null, branch: null, pinned: 0, matched: 1, why: "has no remote to name it on GitHub" },
      ],
      unpinned: [{ path: "knowledge/b.md", reason: "its content is in 2 files on origin/main (docs/twin.md, docs/twin2.md): add `sources` by hand" }],
    });
    const off = cli("--no-sources").split("\n");
    expect(off.filter((l) => /^(pinned|unpinned|not pinned) /.test(l))).toEqual([]);
  });
});
