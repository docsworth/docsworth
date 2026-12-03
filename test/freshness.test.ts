import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { adoptionLines, formatFreshness, freshness, FreshnessError, type FreshnessReport, honoursNoLazyFetch, isPartialClone, parseGitVersion } from "../src/core/freshness.js";
import { NOW } from "./helpers.js";

// Every test builds a real repository whose commits carry the dates it names, and NOW is
// 2026-11-02: with the default 365d, a page last changed before 2025-11-02 is unchanged.

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-freshness-")));
  made.push(dir);
  return dir;
}

/** Git without the developer's own config, so a hook or a signing key can't change a fixture. */
const FIXTURE_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
/** A merge that's meant to stop on a conflict, run as the fixture's git runs. */
const conflictingMerge = (root: string, branch: string) =>
  spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "merge", "-q", branch], { env: { ...process.env, ...FIXTURE_ENV } }).status;

type Dates = { author?: string; committer: string };

function gitRepo(root = tempDir()) {
  const git = (args: string[], dates?: Dates, input?: string | Buffer) =>
    execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf8",
      input,
      env: {
        ...process.env,
        ...FIXTURE_ENV,
        ...(dates ? { GIT_AUTHOR_DATE: `${dates.author ?? dates.committer}T12:00:00Z`, GIT_COMMITTER_DATE: `${dates.committer}T12:00:00Z` } : {}),
      },
    });
  git(["init", "-q", "-b", "main"]);
  return {
    root,
    git,
    write(files: Record<string, string>) {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
    },
    /** Stage everything and commit it on `date` (the committer's date; the author's too unless given). */
    commit(date: string, message = `change on ${date}`, author?: string) {
      git(["add", "-A"]);
      git(["commit", "-q", "--allow-empty", "-m", message], { author, committer: date });
    },
  };
}

const run = (dir: string, olderThan?: string) => freshness(dir, { now: NOW, olderThan });
const report = (dir: string, olderThan?: string) => run(dir, olderThan).report;
const datesOf = (r: FreshnessReport) => Object.fromEntries(r.files.map((f) => [f.path, f.changed]));

/** Runs `fn` with a git first on PATH that runs `sh`, then the real git with the same arguments. */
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
/** Shell that answers `git --version` with `text`. */
const versionSays = (text: string) => `for a in "$@"; do [ "$a" = "--version" ] && { echo "${text}"; exit 0; }; done`;

/** Asserts `run` refuses with exactly this message, as a FreshnessError (the CLI's exit 2). */
function refused(dir: string, message: string, olderThan?: string) {
  let err: unknown;
  try {
    run(dir, olderThan);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(FreshnessError);
  expect((err as Error).message).toBe(message);
}

describe("freshness: a page's date", () => {
  it("counts a page unchanged only past the cutoff: 366 days is, 365 isn't", () => {
    const r = gitRepo();
    r.write({ "a.md": "a" });
    r.commit("2025-11-01"); // 366 days before NOW
    r.write({ "b.md": "b" });
    r.commit("2025-11-02"); // 365 days
    r.write({ "c.md": "c" });
    r.commit("2026-07-25"); // 100 days
    const got = report(r.root);
    expect(got).toMatchObject({ pages: 3, unchanged: 1, cutoff: "2025-11-02", older_than: "365d", as_of: "2026-11-02" });
    expect(datesOf(got)).toEqual({ "a.md": "2025-11-01", "b.md": "2025-11-02", "c.md": "2026-07-25" });
    // --older-than moves the cutoff, in Docsworth's period grammar.
    expect(report(r.root, "6m")).toMatchObject({ cutoff: "2026-05-02", unchanged: 2 });
  });

  it("takes the committer's date, not the author's", () => {
    const r = gitRepo();
    r.write({ "rebased.md": "x" });
    r.commit("2026-06-01", "rebased in June", "2020-01-01");
    expect(report(r.root)).toMatchObject({ unchanged: 0, files: [{ path: "rebased.md", changed: "2026-06-01" }] });
  });

  it("takes the newest date on the line, though the dates run backwards", () => {
    const r = gitRepo();
    r.write({ "skewed.md": "1" });
    r.commit("2024-01-01");
    r.write({ "skewed.md": "2" });
    r.commit("2026-06-01");
    r.write({ "skewed.md": "3" });
    r.commit("2024-02-01"); // HEAD, with an older date than its parent
    expect(report(r.root)).toMatchObject({ unchanged: 0, files: [{ path: "skewed.md", changed: "2026-06-01" }] });
  });

  it("dates a change a merge commit lands by the merge", () => {
    const r = gitRepo();
    r.write({ "page.md": "v1" });
    r.commit("2024-01-01");
    r.git(["checkout", "-q", "-b", "topic"]);
    r.write({ "page.md": "v2" });
    r.commit("2025-01-10");
    r.git(["checkout", "-q", "main"]);
    r.write({ "other.md": "o" });
    r.commit("2025-02-01");
    r.git(["merge", "-q", "--no-ff", "-m", "merge topic", "topic"], { committer: "2026-06-01" });
    expect(datesOf(report(r.root))).toEqual({ "page.md": "2026-06-01", "other.md": "2025-02-01" });
  });

  it("dates a conflict resolution's new content by the merge", () => {
    const r = gitRepo();
    r.write({ "page.md": "base\n" });
    r.commit("2024-01-01");
    r.git(["checkout", "-q", "-b", "topic"]);
    r.write({ "page.md": "topic's\n" });
    r.commit("2024-03-01");
    r.git(["checkout", "-q", "main"]);
    r.write({ "page.md": "main's\n" });
    r.commit("2024-02-01");
    expect(conflictingMerge(r.root, "topic")).toBe(1);
    r.write({ "page.md": "resolved, in new words\n" });
    r.commit("2026-10-01", "merge topic, resolved");
    expect(report(r.root)).toMatchObject({ unchanged: 0, files: [{ path: "page.md", changed: "2026-10-01" }] });
  });

  it("doesn't date a page by a branch's edit the merge discarded", () => {
    const r = gitRepo();
    r.write({ "page.md": "kept" });
    r.commit("2024-01-01");
    r.git(["checkout", "-q", "-b", "topic"]);
    r.write({ "page.md": "discarded" });
    r.commit("2026-05-01");
    r.git(["checkout", "-q", "main"]);
    r.write({ "other.md": "o" });
    r.commit("2026-05-15");
    r.git(["merge", "-q", "-s", "ours", "--no-ff", "-m", "merge topic, keeping main's", "topic"], { committer: "2026-06-01" });
    expect(datesOf(report(r.root))["page.md"]).toBe("2024-01-01");
  });

  it("dates a page a merge brings in under a new name, while main edited its old name, by the merge", () => {
    const r = gitRepo();
    r.write({ "old.md": "2024 content\n" });
    r.commit("2024-01-01");
    r.git(["checkout", "-q", "-b", "topic"]);
    r.git(["mv", "old.md", "new.md"]);
    r.commit("2024-06-01");
    r.git(["checkout", "-q", "main"]);
    r.write({ "old.md": "main's 2025 edit\n" });
    r.commit("2025-03-01");
    // Git's merge would carry main's edit into new.md; this one keeps the topic's content, and drops old.md.
    r.git(["merge", "-q", "--no-commit", "--no-ff", "topic"]);
    r.git(["rm", "-q", "--ignore-unmatch", "old.md"]);
    r.write({ "new.md": "2024 content\n" });
    r.commit("2026-06-01", "merge topic: the topic's new.md");
    expect(r.git(["rev-list", "--count", "--merges", "HEAD"]).trim()).toBe("1");
    // The merge's first-parent diff deletes main's old.md and adds new.md with other content: no move.
    expect(datesOf(report(r.root))).toEqual({ "new.md": "2026-06-01" });
  });
});

describe("freshness: moves", () => {
  it("keeps a page's date through a pure move: within the folder, into it from elsewhere, and from .md to .mdx", () => {
    const r = gitRepo();
    r.write({ "docs/a.md": "a", "other/x.md": "x", "docs/c.md": "c" });
    r.commit("2024-03-01");
    r.git(["mv", "docs/a.md", "docs/b.md"]);
    r.git(["mv", "other/x.md", "docs/x.md"]);
    r.git(["mv", "docs/c.md", "docs/c.mdx"]);
    r.commit("2026-05-01", "move pages");
    const got = report(join(r.root, "docs"));
    expect(datesOf(got)).toEqual({ "b.md": "2024-03-01", "x.md": "2024-03-01", "c.mdx": "2024-03-01" });
    expect(got.unchanged).toBe(3);
  });

  it("dates a move with an edit, an ambiguous move, and a rename from another extension at that commit", () => {
    const r = gitRepo();
    r.write({ "edited.md": "before", "twin1.md": "same", "twin2.md": "same", "single.md": "copied", "old.txt": "text" });
    r.commit("2024-03-01");
    // Alone in its commit: the one deletion and the one addition differ in content.
    r.git(["mv", "edited.md", "moved-edited.md"]);
    r.write({ "moved-edited.md": "after" });
    r.commit("2026-04-01");
    // Two deletions with one blob, and one addition of it: which one moved can't be told.
    r.git(["rm", "-q", "twin1.md", "twin2.md"]);
    r.write({ "twin.md": "same" });
    // One deletion, two additions of its blob: a move and a copy, but which is which can't be told.
    r.git(["mv", "single.md", "single-a.md"]);
    r.write({ "single-b.md": "copied" });
    r.git(["mv", "old.txt", "page.md"]);
    r.commit("2026-05-01");
    expect(datesOf(report(r.root))).toEqual({
      "moved-edited.md": "2026-04-01",
      "twin.md": "2026-05-01",
      "single-a.md": "2026-05-01",
      "single-b.md": "2026-05-01",
      "page.md": "2026-05-01",
    });
  });

  it("doesn't count a mode change as a change", () => {
    const r = gitRepo();
    r.write({ "script.md": "run me" });
    r.commit("2024-03-01");
    chmodSync(join(r.root, "script.md"), 0o755);
    r.commit("2026-05-01", "chmod");
    expect(datesOf(report(r.root))["script.md"]).toBe("2024-03-01");
  });
});

describe("freshness: what a page is", () => {
  it("counts markdown files in HEAD, but not repository files, dot folders, links, other files or uncommitted ones", () => {
    const r = gitRepo();
    r.write({
      "docs/a.md": "a",
      "docs/b.mdx": "b",
      "docs/c.markdown": "c",
      "docs/d.html.md.erb": "d",
      "docs/E.MD": "e",
      "docs/README.md": "r",
      "docs/sub/readme.mdx": "r",
      "docs/CHANGELOG.md": "c",
      "docs/.github/x.md": "x",
      "docs/notes.txt": "t",
    });
    symlinkSync("a.md", join(r.root, "docs/link.md"));
    r.commit("2024-03-01");
    r.write({ "docs/untracked.md": "u" });
    expect(Object.keys(datesOf(report(join(r.root, "docs")))).sort()).toEqual(["E.MD", "a.md", "b.mdx", "c.markdown", "d.html.md.erb"]);
  });

  it("reports no pages as a count, not an error", () => {
    const r = gitRepo();
    r.write({ "docs/README.md": "r" });
    r.commit("2024-03-01");
    const got = run(join(r.root, "docs"));
    expect(got.report).toMatchObject({ pages: 0, unchanged: 0, folders: [], files: [], bulk: [] });
    expect(formatFreshness(got, adoptionLines(got, got.repo))).toBe("0 pages under docs.");
  });
});

describe("freshness: folders", () => {
  it("shows a folder holding more than half the pages by its subfolders, and one holding exactly half as itself", () => {
    const r = gitRepo();
    const pages = (names: string[]) => Object.fromEntries(names.map((n) => [n, n]));
    // 12 pages: big/ holds 9 and splits; big/x/ holds 6, exactly half, and stays whole.
    r.write(pages(["big/x/1.md", "big/x/2.md", "big/x/3.md", "big/x/4.md", "big/x/deep/5.md", "big/x/deep/6.md", "big/y/1.md", "big/y/2.md", "big/top.md"]));
    r.commit("2024-01-01");
    r.write(pages(["small/1.md", "small/2.md", "root.md"]));
    r.commit("2026-01-01");
    expect(report(r.root).folders).toEqual([
      { folder: "big/x/", pages: 6, unchanged: 6, oldest: "2024-01-01", newest: "2024-01-01" },
      { folder: "big/y/", pages: 2, unchanged: 2, oldest: "2024-01-01", newest: "2024-01-01" },
      { folder: "big/ (top level)", pages: 1, unchanged: 1, oldest: "2024-01-01", newest: "2024-01-01" },
      { folder: "small/", pages: 2, unchanged: 0, oldest: "2026-01-01", newest: "2026-01-01" },
      { folder: "(top level)", pages: 1, unchanged: 0, oldest: "2026-01-01", newest: "2026-01-01" },
    ]);
  });

  it("prints the first 15 folders, worst first, and says how many more", () => {
    const r = gitRepo();
    r.write(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${String(i).padStart(2, "0")}/page.md`, `${i}`])));
    r.commit("2024-01-01");
    r.write({ "f16/new.md": "n" });
    r.commit("2026-01-01");
    const got = run(r.root);
    expect(got.report.folders[0]).toMatchObject({ folder: "f16/", pages: 2, unchanged: 1 });
    const lines = formatFreshness(got, []).split("\n");
    expect(lines.filter((l) => /^f\d\d\//.test(l))).toHaveLength(15);
    expect(lines).toContain("… and 2 more folders (--json lists them all)");
  });
});

describe("freshness: review dates", () => {
  const fm = (fields: Record<string, string>) => `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n# Page\n`;

  it("counts Docsworth's and the tech-docs gem's review dates past due", () => {
    const r = gitRepo();
    r.write({
      "dw-overdue.md": fm({ status: "canonical", last_verified: "2026-01-01", review_every: "90d" }),
      "dw-fresh.md": fm({ status: "canonical", last_verified: "2026-10-15", review_every: "90d" }),
      "dw-deprecated.md": fm({ status: "deprecated", last_verified: "2020-01-01", review_every: "90d" }),
      "td-past.md": fm({ last_reviewed_on: "2026-01-01", review_in: "6 months" }),
      "td-past-weeks.md": fm({ last_reviewed_on: "2026-01-01", review_in: "3 Weeks" }),
      "td-not-yet.md": fm({ last_reviewed_on: "2026-01-01", review_in: "12 months" }),
      "td-due-today.html.md.erb": fm({ last_reviewed_on: "2026-05-02", review_in: "6 months" }),
      "td-unread.md": fm({ last_reviewed_on: "2026-01-01", review_in: "soon" }),
      "plain.md": "# No frontmatter\n",
    });
    r.commit("2026-10-01");
    // Two past due and one not yet: a comparison turned around gives 1, not 2.
    expect(report(r.root).review_dates).toEqual({ docsworth: { pages: 2, past_due: 1 }, tech_docs: { pages: 5, past_due: 2, unread: 1 } });
  });

  it("doesn't read a page through a folder the working tree has linked out of the repository", () => {
    const r = gitRepo();
    r.write({ "docs/page.md": "# Page\n" });
    r.commit("2026-10-01");
    const outside = tempDir();
    mkdirSync(join(outside, "docs"));
    writeFileSync(join(outside, "docs/page.md"), fm({ last_reviewed_on: "2020-01-01", review_in: "6 months" }));
    rmSync(join(r.root, "docs"), { recursive: true });
    symlinkSync(join(outside, "docs"), join(r.root, "docs"));
    const got = report(r.root);
    expect(got.pages).toBe(1);
    expect(got.review_dates).toEqual({});
  });
});

describe("freshness: bulk commits", () => {
  /** `total` pages from 2024, then one commit on `date` that edits `edited` of them. */
  function bulk(total: number, edited: number, date: string) {
    const r = gitRepo();
    r.write(Object.fromEntries(Array.from({ length: total }, (_, i) => [`p${i}.md`, "v1"])));
    r.commit("2024-01-01");
    r.write(Object.fromEntries(Array.from({ length: edited }, (_, i) => [`p${i}.md`, "v2"])));
    r.commit(date, "Reformat every page");
    return report(r.root).bulk;
  }

  it("notes a commit that's the last change to at least 10 pages and a fifth of them, inside the window", () => {
    expect(bulk(12, 10, "2026-03-01")).toEqual([{ commit: expect.stringMatching(/^[0-9a-f]{7}$/), date: "2026-03-01", pages: 10, subject: "Reformat every page" }]);
  });

  it("reads a signed bulk commit's subject without running the repository's gpg.program", () => {
    const r = gitRepo();
    r.write(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}.md`, "v1"])));
    r.commit("2024-01-01");
    r.write(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i}.md`, "v2"])));
    r.git(["add", "-A"]);
    const when = Date.UTC(2026, 2, 1, 12) / 1000;
    const signed = [
      `tree ${r.git(["write-tree"]).trim()}`,
      `parent ${r.git(["rev-parse", "HEAD"]).trim()}`,
      `author t <t@example.com> ${when} +0000`,
      `committer t <t@example.com> ${when} +0000`,
      "gpgsig -----BEGIN PGP SIGNATURE-----",
      " ",
      " abc",
      " -----END PGP SIGNATURE-----",
      "",
      "Signed reformat",
      "",
    ].join("\n");
    r.git(["update-ref", "refs/heads/main", r.git(["hash-object", "-t", "commit", "-w", "--stdin"], undefined, signed).trim()]);
    const marker = join(tempDir(), "ran");
    const verifier = join(tempDir(), "verify.sh");
    writeFileSync(verifier, `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
    r.git(["config", "gpg.program", verifier]);
    r.git(["config", "log.showSignature", "true"]);
    expect(report(r.root).bulk).toEqual([{ commit: expect.stringMatching(/^[0-9a-f]{7}$/), date: "2026-03-01", pages: 10, subject: "Signed reformat" }]);
    expect(existsSync(marker)).toBe(false);
  });

  it("doesn't note one under 10 pages, under a fifth, or outside the window", () => {
    expect(bulk(12, 9, "2026-03-01")).toEqual([]);
    expect(bulk(60, 11, "2026-03-01")).toEqual([]);
    expect(bulk(12, 10, "2025-06-01")).toEqual([]);
  });
});

describe("freshness: refusals", () => {
  it("refuses a shallow clone, whose oldest commit would date every page", () => {
    const r = gitRepo();
    r.write({ "a.md": "a" });
    r.commit("2024-01-01");
    r.write({ "b.md": "b" });
    r.commit("2026-01-01");
    const clone = join(tempDir(), "shallow");
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${r.root}`, clone], { env: { ...process.env, ...FIXTURE_ENV } });
    refused(clone, `${clone} is in a shallow clone, whose oldest commit would date every page it holds: run \`git fetch --unshallow\` first`);
  });

  it("refuses a folder outside git, a repository with no commits, a file, and a period that doesn't parse", () => {
    const plain = tempDir();
    refused(plain, `${plain} isn't in a git repository: freshness dates pages by their commits`);
    const empty = gitRepo();
    refused(empty.root, `${empty.root} is in a repository with no commits yet`);
    const r = gitRepo();
    r.write({ "a.md": "a" });
    r.commit("2024-01-01");
    refused(join(r.root, "a.md"), `${join(r.root, "a.md")} is a file: freshness reads a folder of pages`);
    refused(r.root, "--older-than `3x` isn't a period: a number and d, w, m or y, such as 365d or 6m", "3x");
  });

  it("gives git's own reason when it can't open a repository for another reason than there being none", () => {
    const broken = tempDir();
    writeFileSync(join(broken, ".git"), "garbage\n");
    refused(broken, `couldn't open the repository ${broken} is in: git says \`fatal: invalid gitfile format: ${join(broken, ".git")}\``);
  });

  it("reads the repository it's given, whatever GIT_DIR says", () => {
    const r = gitRepo();
    r.write({ "mine.md": "m" });
    r.commit("2024-01-01");
    const other = gitRepo();
    other.write({ "theirs.md": "t" });
    other.commit("2026-01-01");
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other.root, ".git");
    try {
      expect(datesOf(report(r.root))).toEqual({ "mine.md": "2024-01-01" });
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});

describe("freshness: partial clones and the git version", () => {
  const v = (text: string) => parseGitVersion(text)!;

  it("reads git's version, the Apple build's too", () => {
    expect(parseGitVersion("git version 2.39.5 (Apple Git-154)\n")).toEqual({ major: 2, minor: 39, patch: 5 });
    expect(parseGitVersion("git version 2.46.0.windows.1")).toEqual({ major: 2, minor: 46, patch: 0 });
    expect(parseGitVersion("not git")).toBeNull();
  });

  it("trusts only a git that checks GIT_NO_LAZY_FETCH where it fetches: 2.44.1, 2.45.1, and 2.46 or later", () => {
    for (const ok of ["2.44.1", "2.44.3", "2.45.1", "2.46.0", "2.54.0", "3.0.0"]) expect(honoursNoLazyFetch(v(`git version ${ok}`)), ok).toBe(true);
    for (const no of ["2.43.7", "2.44.0", "2.45.0", "2.39.5", "1.9.9"]) expect(honoursNoLazyFetch(v(`git version ${no}`)), no).toBe(false);
  });

  it("knows a partial clone by any of the three keys git reads", () => {
    expect(isPartialClone("extensions.partialclone origin\n")).toBe(true);
    expect(isPartialClone("remote.origin.promisor true\n")).toBe(true);
    expect(isPartialClone("remote.my.remote.promisor\n")).toBe(true); // no value: true, as git reads it
    expect(isPartialClone("remote.origin.partialclonefilter tree:0\n")).toBe(true);
    expect(isPartialClone("remote.origin.promisor 2\n")).toBe(true); // any number but 0, as git reads a boolean
    for (const no of ["false", "No", "off", "0"]) expect(isPartialClone(`remote.origin.promisor ${no}\n`), no).toBe(false);
    expect(isPartialClone("")).toBe(false);
  });

  it("refuses a tree:0 clone rather than fetch what it lacks, on any git", () => {
    const r = gitRepo();
    r.write({ "a.md": "a" });
    r.commit("2024-01-01");
    r.git(["config", "uploadpack.allowFilter", "true"]);
    const clone = join(tempDir(), "treeless");
    execFileSync("git", ["clone", "-q", "--filter=tree:0", "--no-checkout", `file://${r.root}`, clone], { env: { ...process.env, ...FIXTURE_ENV } });
    // Such a clone sets only the remote's keys, no extensions.partialClone: the gate reads all three.
    expect(spawnSync("git", ["-C", clone, "config", "--get", "extensions.partialClone"], { env: { ...process.env, ...FIXTURE_ENV } }).status).toBe(1);
    const packs = () => readdirSync(join(clone, ".git/objects/pack")).sort();
    const before = packs();
    const version = v(execFileSync("git", ["--version"], { encoding: "utf8" }));
    let err: unknown;
    try {
      run(clone);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(FreshnessError);
    expect((err as Error).message).toMatch(
      honoursNoLazyFetch(version)
        ? /^couldn't read HEAD's files: git says `[^`]+`; in a partial clone, that's an object freshness won't fetch: run it on a full clone$/
        : /^.* is in a partial clone, and git [\d.]+ can't be kept from fetching what it lacks/,
    );
    expect(packs()).toEqual(before);
  });

  it("refuses a partial clone on a git that would fetch anyway, before it reads an object", () => {
    const r = gitRepo();
    r.write({ "a.md": "a" });
    r.commit("2024-01-01");
    r.git(["config", "uploadpack.allowFilter", "true"]);
    const clone = join(tempDir(), "treeless");
    execFileSync("git", ["clone", "-q", "--filter=tree:0", "--no-checkout", `file://${r.root}`, clone], { env: { ...process.env, ...FIXTURE_ENV } });
    const packs = () => readdirSync(join(clone, ".git/objects/pack")).sort();
    const before = packs();
    // 2.44.0 ignores GIT_NO_LAZY_FETCH.
    withFakeGit(versionSays("git version 2.44.0"), () =>
      refused(clone, `${clone} is in a partial clone, and git 2.44.0 can't be kept from fetching what it lacks (2.44.1, 2.45.1, and 2.46 or later can): upgrade git, or run freshness on a full clone`),
    );
    expect(packs()).toEqual(before);
  });

  it("refuses a git older than 2.31, and one whose version it can't read", () => {
    const r = gitRepo();
    r.write({ "a.md": "a" });
    r.commit("2024-01-01");
    withFakeGit(versionSays("git version 2.30.9"), () => refused(r.root, "freshness needs git 2.31 or later, and this is 2.30.9"));
    withFakeGit(versionSays("nonsense"), () => refused(r.root, "freshness couldn't read git's version from `nonsense`"));
  });

  it("gives all of git's reason on one line, when it's more than one", () => {
    const r = gitRepo();
    // As git words a safe.directory refusal, which a test can't cause without another user.
    const refusal = `fatal: detected dubious ownership in repository at '${r.root}'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory ${r.root}`;
    withFakeGit(`case "$*" in *--show-toplevel*) printf '%s\\n' "${refusal.replaceAll("\n", '" "')}" >&2; exit 128;; esac`, () =>
      refused(
        r.root,
        `couldn't open the repository ${r.root} is in: git says \`fatal: detected dubious ownership in repository at '${r.root}' To add an exception for this directory, call: git config --global --add safe.directory ${r.root}\``,
      ),
    );
  });

  it("keeps file names as their bytes: two names that differ only in invalid UTF-8 are two pages", () => {
    const r = gitRepo();
    const blob = (text: string) => r.git(["hash-object", "-w", "--stdin"], undefined, text).trim();
    const tree = (entries: [string, string][]) =>
      r.git(["mktree", "-z"], undefined, Buffer.concat(entries.map(([name, oid]) => Buffer.concat([Buffer.from(`100644 blob ${oid}\t`), Buffer.from(name, "latin1"), Buffer.from([0])])))).trim();
    const one = blob("one");
    const first = r.git(["commit-tree", tree([["x\xfe.md", one]]), "-m", "first"], { committer: "2024-01-01" }).trim();
    const second = r.git(["commit-tree", tree([["x\xfe.md", one], ["x\xff.md", blob("two")]]), "-p", first, "-m", "second"], { committer: "2026-06-01" }).trim();
    r.git(["update-ref", "refs/heads/main", second]);
    const got = report(r.root);
    expect(got).toMatchObject({ pages: 2, unchanged: 1 });
    expect(got.files.map((f) => f.changed)).toEqual(["2024-01-01", "2026-06-01"]);
  });
});

describe("freshness: the adoption hint", () => {
  function docsRepo(folder = "docs") {
    const r = gitRepo();
    r.write({ [`${folder}/a.md`]: "a", [`${folder}/b.mdx`]: "b" });
    r.commit("2024-01-01");
    return r;
  }

  it("names the repository unless it's the current directory, and counts the pages adopt won't read", () => {
    const r = docsRepo();
    const got = run(join(r.root, "docs"));
    expect(adoptionLines(got, r.root)).toEqual([
      "Docsworth gives each page an owning team and a review date, and agents cite only pages verified within it.",
      "To try it on this folder:",
      "  docsworth init --knowledge-root docs --team <your-team>",
      "  docsworth adopt",
      "1 of these pages isn't a `.md` file, which adopt doesn't read.",
    ]);
    expect(adoptionLines(got, dirname(r.root))[2]).toBe(`  docsworth init ${r.root.split("/").at(-1)} --knowledge-root docs --team <your-team>`);
  });

  it("at the repository's top, offers init the folder holding most of the pages, or asks for one", () => {
    const r = gitRepo();
    r.write({ "docs/a.md": "a", "docs/b.md": "b", "docs/sub/c.md": "c", "notes.md": "n" });
    r.commit("2024-01-01");
    expect(adoptionLines(run(r.root), r.root).slice(1, 4)).toEqual(["To try it on docs/, which holds 3 of these pages:", "  docsworth init --knowledge-root docs --team <your-team>", "  docsworth adopt"]);
    const spread = gitRepo();
    spread.write({ "a/1.md": "1", "b/2.md": "2", "top.md": "t" });
    spread.commit("2024-01-01");
    expect(adoptionLines(run(spread.root), spread.root).slice(1, 4)).toEqual([
      "To try it, name the folder that holds your pages:",
      "  docsworth init --knowledge-root <folder> --team <your-team>",
      "  docsworth adopt",
    ]);
  });

  it("gives the reason, not a command init would refuse, for a folder with a space", () => {
    const r = docsRepo("my docs");
    expect(adoptionLines(run(join(r.root, "my docs")), r.root)[1]).toBe(
      "To try it on this folder, `docsworth init` can't take it as it's named: CODEOWNERS can't name a folder with a space or a # as init writes it; rename the folder.",
    );
  });

  it("points a repository Docsworth already reads at stale and coverage", () => {
    const r = docsRepo();
    r.write({ ".knowledge/config.yaml": "format: 1\nknowledge_root: docs\n" });
    expect(adoptionLines(run(join(r.root, "docs")), r.root)).toEqual([
      "This repository is set up for Docsworth: `docsworth stale` lists the pages past their review dates, and `docsworth coverage` shows them by team.",
    ]);
  });
});

describe("freshness: the CLI", () => {
  // The CLI by absolute paths, so it can run from any folder: the hint names the repository by
  // the shorter of its relative and absolute paths, which depends on where the run starts. From
  // the checkout, that's wherever the checkout lives (the export's --verify copies it under TMPDIR).
  const CLI = join(import.meta.dirname, "../src/cli.ts");
  const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const cli = (args: string[], cwd = dirname(CLI)) =>
    execFileSync(process.execPath, ["--import", TSX, CLI, "--as-of", "2026-11-02", "freshness", ...args], { encoding: "utf8", cwd });

  it("prints the report, names the repository, and escapes names and subjects from it", () => {
    const r = gitRepo();
    const esc = "\u001b";
    r.write(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`docs/p${i}.md`, "v1"])));
    r.write({ [`docs/a${esc}[31m.md`]: "r" }); // the oldest page by name, so the report prints it
    r.commit("2024-01-01");
    r.write(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`docs/p${i}.md`, "v2"])));
    r.commit("2026-03-01", `Reformat ${esc}]0;pwned\u0007 \u202eesrever`);
    // Run from the folder beside the repository, which names it by its own name wherever the checkout is.
    const out = cli(["docs"], r.root);
    const beside = cli([join(r.root, "docs")], dirname(r.root));
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f\u202e]/);
    const lines = out.split("\n");
    expect(lines[0]).toBe("13 pages under docs: 3 (23%) unchanged by any commit in over 365 days (last changed before 2025-11-02).");
    expect(lines).toContain("Oldest: a\\x1b[31m.md, unchanged since 2024-01-01.");
    expect(lines.find((l) => l.startsWith("Bulk change: "))).toMatch(/^Bulk change: [0-9a-f]{7} \(2026-03-01, "Reformat \\x1b\]0;pwned\\x07 \\u202eesrever"\) is the last change to 10 of these pages\.$/);
    // In the repository itself, init needs no path; beside it, the repository's name.
    expect(lines).toContain("  docsworth init --knowledge-root docs --team <your-team>");
    expect(beside.split("\n")).toContain(`  docsworth init ${basename(r.root)} --knowledge-root docs --team <your-team>`);
  });

  it("prints JSON with the report's fields and no hint", () => {
    const r = gitRepo();
    r.write({ "docs/a.md": "a" });
    r.commit("2024-01-01");
    const json = JSON.parse(cli([join(r.root, "docs"), "--json", "--older-than", "1y"])) as FreshnessReport;
    expect(json).toEqual({
      as_of: "2026-11-02",
      dir: "docs",
      older_than: "1y",
      cutoff: "2025-11-02",
      pages: 1,
      unchanged: 1,
      folders: [{ folder: "(top level)", pages: 1, unchanged: 1, oldest: "2024-01-01", newest: "2024-01-01" }],
      files: [{ path: "a.md", changed: "2024-01-01" }],
      review_dates: {},
      bulk: [],
    });
  });

  it("exits 2 on a refusal, with the reason on stderr", () => {
    const plain = tempDir();
    const res = spawnSync(process.execPath, ["--import", TSX, CLI, "freshness", plain], { encoding: "utf8" });
    expect(res.status).toBe(2);
    expect(res.stderr.trim()).toBe(`docsworth: ${plain} isn't in a git repository: freshness dates pages by their commits`);
  });
});
