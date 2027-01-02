import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { adoptionLines, candidatesIn, formatFreshness, freshness, FreshnessError, type FreshnessOptions, type FreshnessReport, honoursNoLazyFetch, isPartialClone, PAGE_READ_MAX, parseGitVersion } from "../src/core/freshness.js";
import { gitBytesAt } from "../src/core/git.js";
import { bestInTurns, NOW } from "./helpers.js";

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

describe("freshness: a change to frontmatter alone (an on-call team's first run, 2026-12-30)", () => {
  const FM = "---\ntitle: Größe\nstatus: draft\n---\n";

  it("dates no page: adopting a folder, then verifying it, leaves it as old as its text", () => {
    const r = gitRepo();
    const pages = (fm: string, text = "# Page\n") => Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`docs/p${i}.md`, fm + text]));
    r.write(pages(""));
    r.commit("2024-01-01");
    r.write(pages(FM));
    r.commit("2026-10-01", "Adopt Docsworth");
    r.write(pages(FM.replace("draft", "canonical")));
    r.commit("2026-10-02", "Verify");
    const got = report(r.root);
    expect(got).toMatchObject({ pages: 12, unchanged: 12, bulk: [] });
    expect(new Set(Object.values(datesOf(got)))).toEqual(new Set(["2024-01-01"]));
    expect(formatFreshness(run(r.root), [])).toContain("A page moved without edits, or whose frontmatter alone changed, keeps its date.");
    // One whose text changed with its frontmatter is as new as that.
    r.write({ "docs/p0.md": `${FM}# Page, again\n` });
    r.commit("2026-10-03");
    expect(datesOf(report(r.root))).toMatchObject({ "docs/p0.md": "2026-10-03", "docs/p1.md": "2024-01-01" });
  });

  it("looks past as many as there are, to the newest change of its text by date", () => {
    const r = gitRepo();
    r.write({ "page.md": "# One\n" });
    r.commit("2024-01-01");
    r.write({ "page.md": "# Two\n" });
    r.commit("2024-06-01");
    for (let i = 1; i <= 9; i++) {
      r.write({ "page.md": `---\nlast_verified: 2025-0${i}-01\n---\n\n# Two\n` });
      r.commit(`2025-0${i}-01`);
    }
    expect(datesOf(report(r.root))).toEqual({ "page.md": "2024-06-01" });
    // Frontmatter taken off again is the same text, and a page that only ever had one is as old as it is.
    r.write({ "page.md": "# Two\n", "new.md": FM });
    r.commit("2026-01-01");
    r.write({ "new.md": FM.replace("draft", "canonical") });
    r.commit("2026-02-01");
    expect(datesOf(report(r.root))).toEqual({ "page.md": "2024-06-01", "new.md": "2026-01-01" });
  });

  it.each<[string, string, string]>([
    ["text between two rules", "---\nBe careful here.\n---\n# Page\n", "---\nBe careful there.\n---\n# Page\n"],
    ["a line's end", "---\na: 1\n---\n# Page\n", "---\na: 2\n---\n# Page \n"],
    ["a byte that isn't UTF-8", "---\na: 1\n---\n\xe9\n", "---\na: 2\n---\n\xe8\n"],
  ])("still counts one that's more than frontmatter: %s", (_, before, after) => {
    const r = gitRepo();
    writeFileSync(join(r.root, "page.md"), before, "latin1");
    r.commit("2024-01-01");
    writeFileSync(join(r.root, "page.md"), after, "latin1");
    r.commit("2026-01-01");
    expect(datesOf(report(r.root))).toEqual({ "page.md": "2026-01-01" });
  });

  it("counts one it can't compare: a page over the size it reads, and a version a partial clone lacks", () => {
    const r = gitRepo();
    r.write({ "big.md": "x".repeat(PAGE_READ_MAX), "page.md": "# Page\n" });
    r.commit("2024-01-01");
    r.write({ "big.md": FM + "x".repeat(PAGE_READ_MAX), "page.md": `${FM}# Page\n` });
    r.commit("2026-01-01");
    expect(datesOf(report(r.root))).toEqual({ "big.md": "2026-01-01", "page.md": "2024-01-01" });
    if (!honoursNoLazyFetch(parseGitVersion(execFileSync("git", ["--version"], { encoding: "utf8" }))!)) return;
    r.git(["config", "uploadpack.allowFilter", "true"]);
    const clone = join(tempDir(), "partial");
    execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${r.root}`, clone], { env: { ...process.env, ...FIXTURE_ENV } });
    expect(datesOf(report(clone))["page.md"]).toBe("2026-01-01");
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

  it("dates a rename from an extension that only starts like a page's at that commit: it wasn't a page before", () => {
    const r = gitRepo();
    r.write({ "a.mdown": "a", "b.md.tmpl": "b", "c.map": "c" });
    r.commit("2024-03-01");
    for (const f of ["a.mdown", "b.md.tmpl", "c.map"]) r.git(["mv", f, `${f[0]}.md`]);
    r.commit("2026-05-01");
    expect(datesOf(report(r.root))).toEqual({ "a.md": "2026-05-01", "b.md": "2026-05-01", "c.md": "2026-05-01" });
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
    expect(formatFreshness(got, adoptionLines(got, got.repo))).toBe("0 pages under docs, README.md aside.");
  });

  it("says beside the count which files it leaves out: by name if one, else how many", () => {
    const r = gitRepo();
    const first = (dir: string) => formatFreshness(run(join(r.root, dir)), []).split("\n")[0]!.split(":")[0];
    r.write({ "docs/a.md": "a", "docs/.github/README.md": "r", "docs/img/readme.txt": "t", "LICENSE.md": "l" });
    r.commit("2024-03-01");
    // None: one under a dot folder isn't a page whatever it's called, nor is one above the folder asked for.
    expect(first("docs")).toBe("1 page under docs");
    r.write({ "docs/ops/README.md": "r" });
    r.commit("2024-03-02");
    expect(first("docs")).toBe("1 page under docs, ops/README.md aside");
    r.write({ "docs/CHANGELOG.md": "c" });
    r.commit("2024-03-03");
    expect(first("docs")).toBe("1 page under docs, 2 files like CHANGELOG.md aside");
    expect(first("")).toBe(`1 page in ${basename(r.root)}, 3 files like LICENSE.md aside`);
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
    expect(lines[0]).toBe("13 pages under docs: 3 (23%) whose text no commit has changed in over 365 days (last changed before 2025-11-02).");
    expect(lines).toContain("Oldest: a\\x1b[31m.md, unchanged since 2024-01-01.");
    expect(lines.find((l) => l.startsWith("Bulk change: "))).toMatch(/^Bulk change: [0-9a-f]{7} \(2026-03-01, "Reformat \\x1b\]0;pwned\\x07 \\u202eesrever"\) is the last change to the text of 10 of these pages\.$/);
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
      gone: { naming: 0, unchecked: 0, undated: 0, pages: [] },
    });
  });

  it("exits 2 on a refusal, with the reason on stderr", () => {
    const plain = tempDir();
    const res = spawnSync(process.execPath, ["--import", TSX, CLI, "freshness", plain], { encoding: "utf8" });
    expect(res.status).toBe(2);
    expect(res.stderr.trim()).toBe(`docsworth: ${plain} isn't in a git repository: freshness dates pages by their commits`);
  });
});

describe("freshness: files a page names that are gone", () => {
  const gone = (dir: string, opts: Partial<FreshnessOptions> = {}) => freshness(dir, { now: NOW, ...opts }).report.gone;
  const short = (r: ReturnType<typeof gitRepo>, rev = "HEAD") => r.git(["rev-parse", "--short=7", rev]).trim();
  const remove = (r: ReturnType<typeof gitRepo>, ...paths: string[]) => {
    for (const p of paths) rmSync(join(r.root, p));
  };
  const realGit = () => execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

  it("reports a file a code span or a link names that's gone, with when and where it went, and not one that's still there", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "src/b.ts": "b", "docs/page.md": "Uses `src/a.py` and [b](../src/b.ts).\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2025-03-01", "Drop a");
    const sha = short(r);
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "docs/page.md", plan: false, files: [{ path: "src/a.py", removed: "2025-03-01", commit: sha }] }] });
    const text = formatFreshness(run(r.root), []).split("\n");
    expect(text).toContain("1 page names a file that's gone:");
    expect(text).toContain(`  docs/page.md: src/a.py, removed 2025-03-01 (${sha})`);
    // Run on the docs folder, the page's path is under it; the file's is from the repository's top.
    expect(gone(join(r.root, "docs")).pages).toEqual([{ path: "page.md", plan: false, files: [{ path: "src/a.py", removed: "2025-03-01", commit: sha }] }]);
  });

  it("doesn't report a file that was already gone when the page last changed", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "x" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    r.write({ "page.md": "Uses `src/a.py`.\n" });
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("follows a moved file a code span still finds by its unique ending, and reports one it no longer finds", () => {
    const r = gitRepo();
    r.write({ "svc/app/x.py": "x", "svc/app/y.py": "y", "page.md": "See `app/x.py` and `app/y.py`.\n" });
    r.commit("2024-01-01");
    mkdirSync(join(r.root, "svc2/app"), { recursive: true });
    mkdirSync(join(r.root, "svc2/lib"), { recursive: true });
    r.git(["mv", "svc/app/x.py", "svc2/app/x.py"]);
    r.git(["mv", "svc/app/y.py", "svc2/lib/y.py"]);
    r.commit("2025-02-01");
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "page.md", plan: false, files: [{ path: "svc/app/y.py", removed: "2025-02-01", commit: short(r) }] }] });
  });

  it("reads only links and code: not URLs, anchors, pages, placeholders, home paths or links above the top", () => {
    const r = gitRepo();
    r.write({
      "src/gone.py": "g",
      "src/other.md": "o",
      "src/Dockerfile": "d",
      "docs/beside.py": "b",
      "other.md": "o",
      "docs/page.md": [
        "```",
        "curl 'https://example.org/run?file=src/gone.py&then=src/gone.py' https://example.org/src/gone.py /src/gone.py ~/src/gone.py $HOME/src/gone.py ${ROOT}/src/gone.py git@example.org:src/gone.py",
        // A page, a name alone, and one with no extension.
        "cat src/other.md beside.py src/Dockerfile",
        "```",
        "",
        "[u](https://example.org/src/gone.py) [h](#src/gone.py) [m](../other.md) [up](../../src/gone.py)",
        "`path/to/file.py` `~/src/gone.py` `$HOME/src/gone.py` `/src/gone.py` and src/gone.py in plain text.",
        "",
      ].join("\n"),
    });
    r.commit("2024-01-01");
    remove(r, "src/gone.py", "src/other.md", "src/Dockerfile", "docs/beside.py", "other.md");
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("drops a line number, and keeps a link to a folder alive while the folder is there", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "src/b.py": "b", "docs/page.md": "At `src/a.py:12-30`; the [sources](../src/).\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "docs/page.md", plan: false, files: [{ path: "src/a.py", removed: "2025-01-01", commit: short(r) }] }]);
  });

  it("resolves a page's relative link from the name it had when it last changed", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "docs/old/page.md": "[a](../../src/a.py)\n" });
    r.commit("2024-01-01");
    r.git(["mv", "docs/old/page.md", "docs/page.md"]); // a pure move: the page keeps its date and its old name's meaning
    r.commit("2024-06-01");
    remove(r, "src/a.py");
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "docs/page.md", plan: false, files: [{ path: "src/a.py", removed: "2025-01-01", commit: short(r) }] }]);
  });

  it("reads file names that aren't ASCII, in a link and in a code span", () => {
    const r = gitRepo();
    r.write({ "src/café.py": "c", "src/naïve.py": "n", "docs/page.md": "[c](../src/caf%C3%A9.py) and `src/naïve.py`\n" });
    r.commit("2024-01-01");
    remove(r, "src/café.py", "src/naïve.py");
    r.commit("2025-01-01");
    const sha = short(r);
    expect(gone(r.root).pages).toEqual([
      { path: "docs/page.md", plan: false, files: [{ path: "src/café.py", removed: "2025-01-01", commit: sha }, { path: "src/naïve.py", removed: "2025-01-01", commit: sha }] },
    ]);
  });

  it("doesn't take an ending more than one file now has for a file that's gone", () => {
    const r = gitRepo();
    r.write({ "pkg-a/src/task.py": "a", "one.md": "`src/task.py`\n" });
    r.commit("2024-01-01");
    r.write({ "pkg-b/src/task.py": "b" });
    r.commit("2024-06-01");
    // Its file is still there, though the ending is now ambiguous.
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [] });
    // Gone, but two files end that way now: not "nothing", so not reported.
    remove(r, "pkg-a/src/task.py");
    r.write({ "pkg-c/src/task.py": "c" });
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([]);
  });

  it("gives a link no ending fallback: its file is gone though another ends the same way", () => {
    const r = gitRepo();
    r.write({ "src/task.py": "t", "archive/src/task.py": "old", "docs/link.md": "[t](../src/task.py)\n", "docs/span.md": "`src/task.py`\n" });
    r.commit("2024-01-01");
    remove(r, "src/task.py");
    r.commit("2025-01-01");
    // The span now finds archive/src/task.py by its unique ending; the link names src/task.py only.
    expect(gone(r.root)).toEqual({ naming: 2, unchecked: 0, undated: 0, pages: [{ path: "docs/link.md", plan: false, files: [{ path: "src/task.py", removed: "2025-01-01", commit: short(r) }] }] });
  });

  it("judges the newest change to a page, not its newest date: a backdated edit naming a file already gone isn't reported", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "x" });
    r.commit("2026-06-01");
    remove(r, "src/a.py");
    r.commit("2026-07-01");
    r.write({ "page.md": "Uses `src/a.py`.\n" });
    r.commit("2026-03-01"); // committed after, dated before: the page's date stays 2026-06-01
    expect(datesOf(report(r.root))).toEqual({ "page.md": "2026-06-01" });
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("reads pages and trees by object id: names with invalid UTF-8 and a line break, and a file it can't date", () => {
    const r = gitRepo();
    const blob = (text: string) => r.git(["hash-object", "-w", "--stdin"], undefined, text).trim();
    /** A tree from a flat map of latin1 names to blob ids, nested as git nests it. */
    const tree = (files: Record<string, string>): string => {
      const here = new Map<string, string>();
      const below = new Map<string, Record<string, string>>();
      for (const [name, oid] of Object.entries(files)) {
        const slash = name.indexOf("/");
        if (slash < 0) here.set(name, `100644 blob ${oid}`);
        else below.set(name.slice(0, slash), { ...(below.get(name.slice(0, slash)) ?? {}), [name.slice(slash + 1)]: oid });
      }
      for (const [dir, sub] of below) here.set(dir, `040000 tree ${tree(sub)}`);
      const entries = [...here].map(([name, head]) => Buffer.concat([Buffer.from(`${head}\t`), Buffer.from(name, "latin1"), Buffer.from([0])]));
      return r.git(["mktree", "-z"], undefined, Buffer.concat(entries)).trim();
    };
    const page = blob("Uses `src/x.py`.\n");
    const first = r.git(["commit-tree", tree({ "docs/p\xff\n.md": page, "d\xfe/src/x.py": blob("x") }), "-m", "first"], { committer: "2024-01-01" }).trim();
    const second = r.git(["commit-tree", tree({ "docs/p\xff\n.md": page }), "-p", first, "-m", "second"], { committer: "2025-01-01" }).trim();
    r.git(["update-ref", "refs/heads/main", second]);
    expect(gone(r.root)).toEqual({
      naming: 1,
      unchecked: 0,
      undated: 0,
      pages: [{ path: "docs/p�\n.md", plan: false, files: [{ path: "d�/src/x.py", removed: null, commit: null }] }],
    });
  });

  it("dates a file whose name is pathspec magic by that file, not one the pattern also matches", () => {
    const r = gitRepo();
    r.write({ "src/a[1].ts": "x", "src/a1.ts": "y", "docs/page.md": "[a](../src/a%5B1%5D.ts)\n" });
    r.commit("2024-01-01");
    remove(r, "src/a[1].ts");
    r.commit("2025-02-01");
    const sha = short(r);
    remove(r, "src/a1.ts");
    r.commit("2025-05-01");
    expect(gone(r.root).pages).toEqual([{ path: "docs/page.md", plan: false, files: [{ path: "src/a[1].ts", removed: "2025-02-01", commit: sha }] }]);
  });

  it("dates a signed removal without running the repository's gpg.program", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "`src/a.py`\n", "page2.md": "```\npython src/a.py\n```\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.git(["add", "-A"]);
    const when = Date.UTC(2025, 0, 1, 12) / 1000;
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
      "Signed removal",
      "",
    ].join("\n");
    r.git(["update-ref", "refs/heads/main", r.git(["hash-object", "-t", "commit", "-w", "--stdin"], undefined, signed).trim()]);
    const marker = join(tempDir(), "ran");
    const verifier = join(tempDir(), "verify.sh");
    writeFileSync(verifier, `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
    r.git(["config", "gpg.program", verifier]);
    r.git(["config", "log.showSignature", "true"]);
    expect(gone(r.root).pages).toEqual(["page.md", "page2.md"].map((path) => ({ path, plan: false, files: [{ path: "src/a.py", removed: "2025-01-01", commit: short(r) }] })));
    expect(existsSync(marker)).toBe(false);
  });

  it("counts a page over 1 MB as not checked, and never reads it", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "big.md": `\`src/a.py\`\n${"x".repeat(1 << 20)}`, "small.md": "`src/a.py`\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2025-01-01");
    const bigBlob = r.git(["rev-parse", "HEAD:big.md"]).trim();
    const log = join(tempDir(), "requests");
    withFakeGit(`case "$*" in *"cat-file --batch") tee -a '${log}' | '${realGit()}' "$@"; exit $?;; esac`, () => {
      expect(gone(r.root)).toEqual({ naming: 1, unchecked: 1, undated: 0, pages: [{ path: "small.md", plan: false, files: [{ path: "src/a.py", removed: "2025-01-01", commit: short(r) }] }] });
    });
    const asked = execFileSync("cat", [log], { encoding: "utf8" });
    expect(asked).toContain(r.git(["rev-parse", "HEAD:small.md"]).trim());
    expect(asked).not.toContain(bigBlob);
  });

  it("reads pages in more than one request when together they're over a chunk, and checks them all", () => {
    const r = gitRepo();
    const pad = "y".repeat(700);
    r.write({ "src/a.py": "a", "p1.md": pad, "p2.md": pad, "p3.md": pad, "p4.md": `\`src/a.py\`\n${pad}` });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2025-01-01");
    const calls = join(tempDir(), "calls");
    withFakeGit(`case "$*" in *"cat-file --batch") echo call >> '${calls}';; esac`, () => {
      expect(gone(r.root, { chunkBytes: 1600 })).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "p4.md", plan: false, files: [{ path: "src/a.py", removed: "2025-01-01", commit: short(r) }] }] });
    });
    expect(execFileSync("cat", [calls], { encoding: "utf8" }).trim().split("\n").length).toBeGreaterThan(1);
  });

  it("counts a page past the cap on old trees as not checked, never leaving it out silently", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "src/b.py": "b", "a.md": "`src/a.py`\n" });
    r.commit("2024-01-01");
    r.write({ "b.md": "`src/b.py`\n" });
    r.commit("2024-02-01");
    remove(r, "src/a.py", "src/b.py");
    r.commit("2025-01-01");
    const sha = short(r);
    expect(gone(r.root)).toMatchObject({ unchecked: 0, undated: 0, pages: [{ path: "a.md" }, { path: "b.md" }] });
    expect(gone(r.root, { maxTrees: 1 })).toEqual({ naming: 1, unchecked: 1, undated: 0, pages: [{ path: "a.md", plan: false, files: [{ path: "src/a.py", removed: "2025-01-01", commit: sha }] }] });
  });

  it("prints at most 10 pages, a line when none is gone, and how many weren't checked", () => {
    const r = gitRepo();
    const files: Record<string, string> = {};
    for (let i = 0; i < 11; i++) Object.assign(files, { [`src/f${i}.py`]: "f", [`p${String(i).padStart(2, "0")}.md`]: `\`src/f${i}.py\`\n` });
    r.write(files);
    r.commit("2024-01-01");
    remove(r, ...Array.from({ length: 11 }, (_, i) => `src/f${i}.py`));
    r.commit("2025-01-01");
    const text = formatFreshness(run(r.root), []).split("\n");
    expect(text).toContain("11 pages name a file that's gone:");
    expect(text.filter((l) => /^ {2}p\d\d\.md: /.test(l))).toHaveLength(10);
    expect(text).toContain("… and 1 more page (--json lists them all)");

    const none = gitRepo();
    none.write({ "src/a.py": "a", "a.md": "`src/a.py`\n", "b.md": "[a](src/a.py)\n", "c.md": "nothing" });
    none.commit("2024-01-01");
    expect(formatFreshness(run(none.root), []).split("\n")).toContain("2 pages name a file in the repository; none of those files is gone.");

    const capped = formatFreshness(freshness(r.root, { now: NOW, maxTrees: 0 }), []).split("\n");
    expect(capped).toContain("(11 pages not checked: over 1 MB, or past 0 old trees)");
  });

  it("runs every git call it adds with lazy fetching off", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "src/b.py": "b", "page.md": "`src/a.py` `src/b.py`\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2025-01-01");
    const log = join(tempDir(), "fetching");
    withFakeGit(`[ "$GIT_NO_LAZY_FETCH" = 1 ] || case "$*" in *--version*|*" config "*) ;; *) echo "$*" >> '${log}';; esac`, () => {
      expect(gone(r.root).pages).toHaveLength(1);
    });
    expect(existsSync(log) ? execFileSync("cat", [log], { encoding: "utf8" }) : "").toBe("");
  });

  it("takes no file for an ending two files had when the page last changed", () => {
    const r = gitRepo();
    r.write({ "pkg-a/src/task.py": "a", "pkg-b/src/task.py": "b", "page.md": "`src/task.py`\n" });
    r.commit("2024-01-01");
    remove(r, "pkg-a/src/task.py", "pkg-b/src/task.py");
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [] });
  });

  it("gives a link at the top no ending fallback either", () => {
    const r = gitRepo();
    r.write({ "src/task.py": "t", "archive/src/task.py": "old", "link.md": "[t](src/task.py)\n" });
    r.commit("2024-01-01");
    remove(r, "src/task.py");
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "link.md", plan: false, files: [{ path: "src/task.py", removed: "2025-01-01", commit: short(r) }] }]);
  });

  it("doesn't report a file that's still there, though the page moved and its link now points elsewhere", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "docs/old/page.md": "[a](../../src/a.py)\n" });
    r.commit("2024-01-01");
    r.git(["mv", "docs/old/page.md", "docs/page.md"]);
    r.commit("2024-06-01");
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [] });
  });

  it("doesn't date a name that isn't UTF-8 by the file its replacement characters would name", () => {
    const r = gitRepo();
    const blob = (text: string) => r.git(["hash-object", "-w", "--stdin"], undefined, text).trim();
    const tree = (files: Record<string, string>): string => {
      const here = new Map<string, string>();
      const below = new Map<string, Record<string, string>>();
      for (const [name, oid] of Object.entries(files)) {
        const slash = name.indexOf("/");
        if (slash < 0) here.set(name, `100644 blob ${oid}`);
        else below.set(name.slice(0, slash), { ...(below.get(name.slice(0, slash)) ?? {}), [name.slice(slash + 1)]: oid });
      }
      for (const [dir, sub] of below) here.set(dir, `040000 tree ${tree(sub)}`);
      const entries = [...here].map(([name, head]) => Buffer.concat([Buffer.from(`${head}\t`), Buffer.from(name, "latin1"), Buffer.from([0])]));
      return r.git(["mktree", "-z"], undefined, Buffer.concat(entries)).trim();
    };
    const commit = (t: string, date: string, parent?: string) => r.git(["commit-tree", t, ...(parent ? ["-p", parent] : []), "-m", date], { committer: date }).trim();
    // A file named with U+FFFD itself (its UTF-8 bytes), removed in 2023; then one whose name holds an invalid byte.
    const fffd = "d\xef\xbf\xbd/src/x.py";
    const page = blob("Uses `src/x.py`.\n");
    const c1 = commit(tree({ [fffd]: blob("old") }), "2023-01-01");
    const c2 = commit(tree({}), "2023-06-01", c1);
    const c3 = commit(tree({ "page.md": page, "d\xfe/src/x.py": blob("x") }), "2024-01-01", c2);
    const c4 = commit(tree({ "page.md": page }), "2025-01-01", c3);
    r.git(["update-ref", "refs/heads/main", c4]);
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [{ path: "d�/src/x.py", removed: null, commit: null }] }]);
  });

  it("reads what a page's body names, not its frontmatter", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "---\ndescription: See `src/a.py`\n---\n# Page\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("doesn't take a URL with a scheme for a file, though the repository has a file of that name", () => {
    const r = gitRepo();
    r.write({ "x-doc:gone.py": "g", "page.md": "[a](x-doc:gone.py)\n" });
    r.commit("2024-01-01");
    remove(r, "x-doc:gone.py");
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("needs no old tree for a link to a folder that's still there", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "[s](src/)\n" });
    r.commit("2024-01-01");
    expect(gone(r.root, { maxTrees: 0 })).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [] });
  });

  it("reads a link's path as a browser resolves it and a server decodes it", () => {
    const r = gitRepo();
    r.write({ "src/a#b.py": "x", "src/a%23b.py": "literal", "src/c.py": "c", "src/d.py": "d", "docs/page.md": "[x](../src/a%23b.py) [y](../src%2Fc.py) [z](%2e%2e/src/d.py)\n" });
    r.commit("2024-01-01");
    remove(r, "src/a#b.py", "src/c.py", "src/d.py");
    r.commit("2025-01-01");
    const sha = short(r);
    expect(gone(r.root).pages).toEqual([
      { path: "docs/page.md", plan: false, files: ["src/a#b.py", "src/c.py", "src/d.py"].map((path) => ({ path, removed: "2025-01-01", commit: sha })) },
    ]);
  });

  it("keeps a link's empty segment for its dot segments, as a browser does", () => {
    const r = gitRepo();
    r.write({ "src/old.py": "kept", "old.py": "top", "docs/page.md": "[o](../src//../old.py)\n" });
    r.commit("2024-01-01");
    remove(r, "old.py"); // `..` takes the empty segment: the link is src/old.py, still there
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [] });
    remove(r, "src/old.py");
    r.commit("2025-06-01");
    expect(gone(r.root).pages).toEqual([{ path: "docs/page.md", plan: false, files: [{ path: "src/old.py", removed: "2025-06-01", commit: short(r) }] }]);
  });

  it("works in a blob-filtered sparse clone without fetching, asking sizes of its pages only", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "src/b.py": "b", "docs/page.md": "`src/a.py`\n", "notes/x.md": "`src/a.py`, outside the sparse checkout\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2025-01-01");
    const sha = short(r);
    r.git(["config", "uploadpack.allowFilter", "true"]);
    const clone = join(tempDir(), "sparse");
    const env = { ...process.env, ...FIXTURE_ENV };
    execFileSync("git", ["clone", "-q", "--filter=blob:none", "--sparse", `file://${r.root}`, clone], { env });
    execFileSync("git", ["-C", clone, "sparse-checkout", "set", "docs"], { env });
    // src/b.py's blob was never fetched.
    expect(spawnSync("git", ["-C", clone, "cat-file", "-e", "HEAD:src/b.py"], { env: { ...env, GIT_NO_LAZY_FETCH: "1" } }).status).not.toBe(0);
    const packs = () => readdirSync(join(clone, ".git/objects/pack")).sort();
    const before = packs();
    if (honoursNoLazyFetch(parseGitVersion(execFileSync("git", ["--version"], { encoding: "utf8" }))!)) {
      // notes/x.md's blob was never fetched either: not checked, rather than fetched or fatal.
      expect(gone(clone)).toEqual({ naming: 1, unchecked: 1, undated: 0, pages: [{ path: "docs/page.md", plan: false, files: [{ path: "src/a.py", removed: "2025-01-01", commit: sha }] }] });
    } else {
      expect(() => run(clone)).toThrow(/is in a partial clone, and git [\d.]+ can't be kept from fetching what it lacks/);
    }
    expect(packs()).toEqual(before);
  });

  it("dates a removal a two-parent commit lands by that commit", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "`src/a.py`\n" });
    r.commit("2024-01-01");
    const base = r.git(["rev-parse", "HEAD"]).trim();
    remove(r, "src/a.py");
    r.git(["add", "-A"]);
    const side = r.git(["commit-tree", r.git(["write-tree"]).trim(), "-p", base, "-m", "side drops a"], { committer: "2024-06-01" }).trim();
    r.git(["read-tree", base]);
    r.write({ "q.md": "q" });
    r.git(["add", "q.md"]);
    const main = r.git(["commit-tree", r.git(["write-tree"]).trim(), "-p", base, "-m", "main moves on"], { committer: "2024-07-01" }).trim();
    r.git(["rm", "-q", "--cached", "src/a.py"]);
    const joined = r.git(["commit-tree", r.git(["write-tree"]).trim(), "-p", main, "-p", side, "-m", "join side"], { committer: "2025-01-01" }).trim();
    r.git(["update-ref", "refs/heads/main", joined]);
    r.git(["reset", "-q", "--hard"]);
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [{ path: "src/a.py", removed: "2025-01-01", commit: joined.slice(0, 7) }] }]);
  });

  it("feeds git's stdin as bytes through the real helper", () => {
    const r = gitRepo();
    const oid = r.git(["hash-object", "-w", "--stdin"], undefined, "hello").trim();
    const out = gitBytesAt(r.root, ["cat-file", "--batch"], { GIT_NO_LAZY_FETCH: "1" }, Buffer.from(`${oid}\n`));
    expect(out.status).toBe(0);
    expect(out.stdout.toString("utf8")).toBe(`${oid} blob 5\nhello\n`);
  });
});

describe("freshness: a runbook's command that runs a script that's gone", () => {
  const gone = (dir: string, opts: Partial<FreshnessOptions> = {}) => freshness(dir, { now: NOW, ...opts }).report.gone;
  const short = (r: ReturnType<typeof gitRepo>, rev = "HEAD") => r.git(["rev-parse", "--short=7", rev]).trim();
  /** A repository whose pages were written on 2024-01-01, and one that lost `paths` on 2025-01-01, with that commit. */
  function without(pages: Record<string, string>, ...paths: string[]) {
    const r = gitRepo();
    r.write({ ...Object.fromEntries(paths.map((p) => [p, "x"])), "ops/still.sh": "s", ...pages });
    r.commit("2024-01-01");
    r.git(["rm", "-q", ...paths]);
    r.commit("2025-01-01", "Drop them");
    return { r, sha: short(r) };
  }
  const found = (paths: string[], sha: string | null, removed: string | null = "2025-01-01") => paths.map((path) => ({ path, removed, commit: sha }));

  it.each<[string, string]>([
    ["a fence", "```sh\nsh ops/rollback.sh --to $SHA\n```\n"],
    ["an indented block", "Then:\n\n    sh ops/rollback.sh --to $SHA\n"],
    ["a prompt's line", "```console\n$ ops/rollback.sh\n```\n"],
    ["a comment that ends as a sentence", "```sh\n# As in ops/rollback.sh.\n```\n"],
    ["a step's block, in a quote", "> 1. Back out:\n>\n>    ~~~\n>    $ ./ops/rollback.sh\n>    ~~~\n"],
    ["a flag's value, quoted, with a line", "```\nrun --script=\"ops/rollback.sh:12\"; true\n```\n"],
    ["a path that turns back on itself", "```\nsh ops/../ops/rollback.sh\n```\n"],
    ["its unique ending, after a cd", "```\ncd services/pay && ops/rollback.sh\n```\n"],
    ["a command in a sentence", "Then run `ops/rollback.sh payments-api`, and wait.\n"],
    ["a command in a sentence, over two lines", "Then run `sh\nops/rollback.sh --to $SHA`, and wait.\n"],
    ["a flag's value in a sentence", "- Then `run --script=./ops/rollback.sh:12; true`.\n"],
  ])("reports it from %s", (what, text) => {
    const path = what.startsWith("its unique") ? "services/pay/ops/rollback.sh" : "ops/rollback.sh";
    const { r, sha } = without({ "docs/page.md": `# Back out\n\n${text}` }, path);
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "docs/page.md", plan: false, files: found([path], sha) }] });
  });

  it("reports a script that was renamed, whatever the user's config says of renames", () => {
    const r = gitRepo();
    r.git(["config", "diff.renames", "copies"]);
    r.write({ "ops/rollback.sh": "one\ntwo\nthree\n", "docs/page.md": "```\nsh ops/rollback.sh\n```\n" });
    r.commit("2024-01-01");
    r.git(["mv", "ops/rollback.sh", "ops/back-out.sh"]);
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "docs/page.md", plan: false, files: found(["ops/rollback.sh"], short(r)) }]);
  });

  it("says nothing of a script that's there, one that moved where its ending finds it, or a path that never was", () => {
    const { r } = without({ "docs/page.md": "```\nsh ops/still.sh\nsh pay/run.sh\ncp config/app.example.yaml config/my-app.yaml\n```\n" }, "services/pay/run.sh");
    r.write({ "jobs/pay/run.sh": "x" });
    r.commit("2025-02-01");
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [] });
  });

  it("dates a command by its own line: one written after the script went isn't reported, one written before is, whatever changed around it", () => {
    const r = gitRepo();
    r.write({ "ops/a.sh": "a", "ops/b.sh": "b", "page.md": "1. Back out:\n\n   ```sh\n   one\n   sh ops/a.sh\n   three\n   ```\n" });
    r.commit("2024-01-01");
    r.git(["rm", "-q", "ops/a.sh", "ops/b.sh"]);
    r.commit("2024-06-01");
    const sha = short(r);
    // The lines on both sides are new, and one of them names the other file.
    r.write({ "page.md": "New.\n\n1. Back out:\n\n   ```sh\n   ONE sh ops/b.sh\n   sh ops/a.sh\n   THREE\n   ```\n" });
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "page.md", plan: false, files: found(["ops/a.sh"], sha, "2024-06-01") }] });
    // Indented code has no fence of its own to count.
    r.write({ "page.md": "New.\n\n    ONE sh ops/b.sh\n    sh ops/a.sh\n    THREE\n" });
    r.commit("2025-02-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("dates a command in a sentence by the line its path is on, and by none where another line of the paragraph has that path too", () => {
    const r = gitRepo();
    const page = (last: string) => `Back out with \`ops/a.sh pay\`,\nthen check\nwith \`ops/b.sh pay\`.${last}\n`;
    r.write({ "ops/a.sh": "a", "ops/b.sh": "b", "page.md": page("") });
    r.commit("2024-01-01");
    r.git(["rm", "-q", "ops/a.sh", "ops/b.sh"]);
    r.commit("2024-06-01");
    const sha = short(r);
    // The second command's line is written again after its script went; the first's isn't.
    r.write({ "page.md": page(" New.") });
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "page.md", plan: false, files: found(["ops/a.sh"], sha, "2024-06-01") }] });
    r.write({ "page.md": page(" Not\nops/a.sh.") });
    r.commit("2025-02-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 1, pages: [] });
  });

  it("reads no path in a command in a sentence that it doesn't read in a block: a URL's, a page's, a name alone, one from the home folder or the root", () => {
    const { r } = without(
      { "docs/page.md": "Run `curl https://example.org/run?file=ops/gone.sh`, `cat ops/gone.md gone.sh ops/Gonefile`, `sh ~/ops/gone.sh`, `sh $HOME/ops/gone.sh` or `sh /ops/gone.sh`.\n" },
      "ops/gone.sh", "ops/gone.md", "docs/gone.sh", "ops/Gonefile",
    );
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("dates each line that names a script by itself: the older one still tells", () => {
    const r = gitRepo();
    r.write({ "ops/a.sh": "a", "page.md": "```\nsh ops/a.sh\n```\n" });
    r.commit("2024-01-01");
    r.git(["rm", "-q", "ops/a.sh"]);
    r.commit("2024-06-01");
    const sha = short(r);
    r.write({ "page.md": "```\nsh ops/a.sh\nsh ops/a.sh --again\n```\n" });
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "page.md", plan: false, files: found(["ops/a.sh"], sha, "2024-06-01") }] });
  });

  it("spends no old tree and no blame on a path no commit removed, so the rest have them", () => {
    const { r } = without({ "docs/page.md": "```\nvim config/my-app.yaml other/rollback.sh\n```\n" }, "ops/rollback.sh");
    const log = join(tempDir(), "calls");
    withFakeGit(`echo "$@" >> '${log}'`, () => expect(gone(r.root, { maxTrees: 0, maxBlames: 0 })).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] }));
    expect(readFileSync(log, "utf8").split("\n").filter((l) => l.includes("--name-only"))).toHaveLength(1);
  });

  it("asks what was removed once a run, and only where a block's path isn't in HEAD", () => {
    const block = (path: string) => `\`\`\`\nsh ${path}\n\`\`\`\n`;
    const asked = (pages: Record<string, string>) => {
      const { r } = without(pages, "ops/rollback.sh");
      const log = join(tempDir(), "calls");
      withFakeGit(`echo "$@" >> '${log}'`, () => void gone(r.root));
      return readFileSync(log, "utf8").split("\n").filter((l) => l.includes("--name-only")).length;
    };
    expect(asked({ "a.md": block("ops/still.sh"), "b.md": "Uses `made/up.sh` and [it](made/up.sh).\n" })).toBe(0);
    expect(asked({ "a.md": block("made/up.sh"), "b.md": block("made/up.sh"), "c.md": block("ops/rollback.sh") })).toBe(1);
  });

  it("reads a word from the name the page had: one that climbs, on a page since moved to another depth", () => {
    const r = gitRepo();
    r.write({ "ops/rollback.sh": "x", "docs/pay/page.md": "```\nsh ../../ops/rollback.sh\n```\n" });
    r.commit("2024-01-01");
    r.git(["mv", "docs/pay/page.md", "docs/page.md"]);
    r.git(["rm", "-q", "ops/rollback.sh"]);
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "docs/page.md", plan: false, files: found(["ops/rollback.sh"], short(r)) }]);
  });

  it("finds a script only a merge brought in and another threw away, which no commit alone removed", () => {
    const r = gitRepo();
    r.write({ "page.md": "```\nsh ops/a.sh\n```\n" });
    r.commit("2024-01-01");
    r.git(["checkout", "-qb", "side"]);
    r.write({ "ops/a.sh": "a" });
    r.commit("2024-02-01");
    r.git(["checkout", "-q", "main"]);
    r.write({ "other.txt": "o" });
    r.commit("2024-03-01");
    r.git(["merge", "-q", "--no-ff", "-s", "ours", "-m", "merge side, without its script", "side"], { committer: "2024-04-01" });
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: found(["ops/a.sh"], short(r), "2024-04-01") }]);
  });

  it("reads one long run of dots in a block in the time of the same dots in short runs", { timeout: 120_000 }, () => {
    const inBlock = (text: string) => candidatesIn(`\`\`\`\n${text}\n\`\`\`\n`);
    // Each is read as meant: the dots that end a word are taken off, and none of a word's own.
    expect(inBlock("ops/a.sh... ...x ops/b.sh:.").map((c) => c.text)).toEqual(["ops/a.sh", "ops/b.sh"]);
    const [one, short] = bestInTurns(inBlock, [`${".".repeat(64_000)}a`, `${".".repeat(7)}a`.repeat(8_000)]);
    expect(one).toBeLessThan(Math.max(250, 10 * short));
  });

  it("looks a word up once, however often a page has it, among however many removed files of its name", { timeout: 120_000 }, () => {
    /** A page with one word 40,000 times, once 4,000 files called `name` were removed. */
    const repo = (name: string) => {
      const r = gitRepo();
      r.write({ "docs/page.md": `\`\`\`\n${"cat zz/index.ts\n".repeat(40_000)}\`\`\`\n`, ...Object.fromEntries(Array.from({ length: 4_000 }, (_, i) => [`src/m${i}/${name}`, `${i}\n`])) });
      r.commit("2024-01-01");
      r.git(["rm", "-rq", "src"]);
      r.commit("2025-01-01");
      expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
      return r.root;
    };
    const [same, others] = bestInTurns((root: string) => void gone(root), [repo("index.ts"), repo("other.ts")]);
    expect(same).toBeLessThan(Math.max(500, 4 * others));
  });

  it("reads each word as it reads a code span where git can't say what was removed", () => {
    const { r, sha } = without({ "docs/page.md": "```\nsh ops/rollback.sh\nvim config/my-app.yaml\n```\n" }, "ops/rollback.sh");
    withFakeGit(`case "$*" in *--name-only*) exit 1;; esac`, () =>
      expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "docs/page.md", plan: false, files: found(["ops/rollback.sh"], sha) }] }),
    );
  });
});

describe("freshness: each reference dated by the line that names it (dogfood finding 21)", () => {
  const gone = (dir: string, opts: Partial<FreshnessOptions> = {}) => freshness(dir, { now: NOW, ...opts }).report.gone;
  const short = (r: ReturnType<typeof gitRepo>, rev = "HEAD") => r.git(["rev-parse", "--short=7", rev]).trim();
  const remove = (r: ReturnType<typeof gitRepo>, ...paths: string[]) => {
    for (const p of paths) rmSync(join(r.root, p));
  };
  const merge = (r: ReturnType<typeof gitRepo>, date: string, branch: string, ...extra: string[]) => r.git(["merge", "-q", "--no-ff", ...extra, "-m", `merge ${branch}`, branch], { committer: date });
  const file = (path: string, removed: string | null, commit: string | null) => ({ path, removed, commit });

  it("doesn't let a later, unrelated edit to the page hide a file deleted before it", () => {
    const r = gitRepo();
    r.write({ "src/tools.py": "t", "docs/os.md": "# OS\n\nCreate it in `src/tools.py`.\n\nEnv files live in `.env`.\n" });
    r.commit("2024-01-01");
    remove(r, "src/tools.py");
    r.commit("2024-06-01", "drop tools");
    const dropped = short(r);
    r.write({ "docs/os.md": "# OS\n\nCreate it in `src/tools.py`.\n\nEnv files live in `.env.qa`.\n" });
    r.commit("2025-01-01", "rename env files");
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "docs/os.md", plan: false, files: [file("src/tools.py", "2024-06-01", dropped)] }] });
  });

  it("dates a span by its own line, in a paragraph whose other lines are newer", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "Use `src/a.py` here.\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    const dropped = short(r);
    r.write({ "page.md": "Use `src/a.py` here.\nAnd a newer line.\n" });
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("src/a.py", "2024-06-01", dropped)] }]);
  });

  /** A plan names a file before it exists; a branch adds it, edits the plan, deletes the file, and merges: the page's last change. */
  function addedAfterThePlan(named: string, added: string, opts: { diffMerges?: string } = {}) {
    const r = gitRepo();
    if (opts.diffMerges) r.git(["config", "log.diffMerges", opts.diffMerges]);
    r.write({ "docs/plan.md": `# Plan\n\nDeploy with \`${named}\`.\n` });
    r.commit("2024-01-01", "plan");
    r.git(["checkout", "-qb", "forge"]);
    r.write({ [added]: "{}" });
    r.commit("2024-02-01", "add the config");
    r.write({ "docs/plan.md": `# Plan\n\nDeploy with \`${named}\`.\n\n## Proof\n\nRan it.\n` });
    r.commit("2024-03-01", "proof");
    remove(r, added);
    r.commit("2024-04-01", "move off the config");
    const removed = short(r);
    r.git(["checkout", "-q", "main"]);
    merge(r, "2024-05-01", "forge");
    return { r, removed };
  }

  it("finds a file added after the line named it and deleted on a branch before the merge that is the page's last change", () => {
    const { r, removed } = addedAfterThePlan("infra/forge/railway.json", "infra/forge/railway.json");
    expect(gone(r.root).pages).toEqual([{ path: "docs/plan.md", plan: true, files: [file("infra/forge/railway.json", "2024-04-01", removed)] }]);
  });

  it("finds it when the span names it by its unique ending", () => {
    const { r, removed } = addedAfterThePlan("forge/railway.json", "infra/forge/railway.json");
    expect(gone(r.root).pages).toEqual([{ path: "docs/plan.md", plan: true, files: [file("infra/forge/railway.json", "2024-04-01", removed)] }]);
  });

  it("finds it with log.diffMerges set to combined, where a branch commit adds it (the merge case is its own test)", () => {
    const { r, removed } = addedAfterThePlan("infra/forge/railway.json", "infra/forge/railway.json", { diffMerges: "combined" });
    expect(gone(r.root).pages).toEqual([{ path: "docs/plan.md", plan: true, files: [file("infra/forge/railway.json", "2024-04-01", removed)] }]);
  });

  it("finds two files that were each the unique ending at different times, never together", () => {
    const r = gitRepo();
    r.write({ "page.md": "Run `app/x.py`.\n" });
    r.commit("2024-01-01");
    r.write({ "one/app/x.py": "1" });
    r.commit("2024-02-01");
    remove(r, "one/app/x.py");
    r.commit("2024-03-01");
    const first = short(r);
    r.write({ "two/app/x.py": "2" });
    r.commit("2024-04-01");
    remove(r, "two/app/x.py");
    r.commit("2024-05-01");
    const second = short(r);
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("one/app/x.py", "2024-03-01", first), file("two/app/x.py", "2024-05-01", second)] }]);
  });

  it("reads a span that climbs from a deep page from the page only, handing git no glob that climbs", () => {
    const r = gitRepo();
    r.write({ "docs/deep/page.md": "See `../../src/a.py`.\n" });
    r.commit("2024-01-01");
    r.write({ "src/a.py": "a" });
    r.commit("2024-02-01");
    remove(r, "src/a.py");
    r.commit("2024-03-01");
    expect(gone(r.root).pages).toEqual([{ path: "docs/deep/page.md", plan: false, files: [file("src/a.py", "2024-03-01", short(r))] }]);
  });

  it("dates an entity-written destination by its own line, not its paragraph's older one", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "Introduction.\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    r.write({ "page.md": "Introduction.\nSee [source](src/a&#46;py).\n" });
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("takes no line for a span whose literal its paragraph holds elsewhere too: nested, or beside a multi-line span", () => {
    for (const [old, added] of [
      ["Example: ``not a reference `src/a.py` here``.", "Now use `src/a.py`."],
      ["Old: ``a `src/a.py` b``.", "New: `\nsrc/a.py\n`."],
    ]) {
      const r = gitRepo();
      r.write({ "src/a.py": "a", "page.md": `${old}\n` });
      r.commit("2024-01-01");
      remove(r, "src/a.py");
      r.commit("2024-06-01");
      r.write({ "page.md": `${old}\n${added}\n` });
      r.commit("2025-01-01");
      expect(gone(r.root), old).toEqual({ naming: 0, unchecked: 0, undated: 1, pages: [] });
    }
  });

  it("dates a span its page's newest change reads as ambiguous by its line, where it named one file", () => {
    const r = gitRepo();
    r.write({ "svc/app/x.py": "x", "page.md": "Run `app/x.py`.\n" });
    r.commit("2024-01-01");
    r.write({ "old/app/x.py": "o", "page.md": "Run `app/x.py`.\nMore.\n" });
    r.commit("2024-02-01", "a second file with the ending, and an edit");
    remove(r, "svc/app/x.py", "old/app/x.py");
    r.commit("2024-03-01");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("svc/app/x.py", "2024-03-01", short(r))] }]);
  });

  it("dates a span whose literal its line holds twice (a span and its link, say) by that line", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "Use `src/a.py` (also linked as src/a.py).\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    const dropped = short(r);
    r.write({ "page.md": "Use `src/a.py` (also linked as src/a.py).\nMore.\n" });
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "page.md", plan: false, files: [file("src/a.py", "2024-06-01", dropped)] }] });
  });

  it("locates at most 200 span literals a page, and counts the page undated past them", () => {
    const r = gitRepo();
    const paths = Array.from({ length: 201 }, (_, i) => `p${i}/x.py`);
    r.write({ "page.md": `${paths.map((p) => `\`${p}\``).join(" ")}\n` });
    r.commit("2024-01-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 1, pages: [] });
    r.write({ "page.md": `${paths.slice(1).map((p) => `\`${p}\``).join(" ")}\n` });
    r.commit("2024-02-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("dates a reference link by its definition's line", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "Intro.\n\n[r]: src/a.py\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    const dropped = short(r);
    r.write({ "page.md": "Intro, see [the code][r].\n\n[r]: src/a.py\n" });
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("src/a.py", "2024-06-01", dropped)] }]);
  });

  it("resolves a line's relative link from the name the page had when the line was written", () => {
    const r = gitRepo();
    const body = (extra: string) => `# Page\n\nSee [a](../../src/a.py) for it.\n\n${"Some prose that stays put.\n".repeat(12)}${extra}`;
    r.write({ "src/a.py": "a", "docs/old/page.md": body("") });
    r.commit("2024-01-01");
    mkdirSync(join(r.root, "docs/new/deeper"), { recursive: true });
    r.git(["mv", "docs/old/page.md", "docs/new/deeper/page.md"]);
    r.write({ "docs/new/deeper/page.md": body("One more line.\n") });
    r.commit("2024-06-01", "move and edit");
    remove(r, "src/a.py");
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "docs/new/deeper/page.md", plan: false, files: [file("src/a.py", "2025-01-01", short(r))] }]);
  });

  it("reports the deletion after the line's witness: not one on main before a branch recreated the file", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "# Page\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-02-01", "main drops a");
    r.git(["checkout", "-qb", "again"]);
    r.write({ "src/a.py": "a2", "page.md": "# Page\n\nUses `src/a.py`.\n" });
    r.commit("2024-03-01", "recreate, and name it");
    remove(r, "src/a.py");
    r.commit("2024-04-01", "drop it again");
    const branchDrop = short(r);
    r.git(["checkout", "-q", "main"]);
    merge(r, "2024-05-01", "again");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("src/a.py", "2024-04-01", branchDrop)] }]);
  });

  it("reports the deletion after the line's witness: not one on a sibling line the witness doesn't descend from", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "# Page\n" });
    r.commit("2024-01-01");
    r.git(["checkout", "-qb", "side"]);
    r.git(["checkout", "-q", "main"]);
    remove(r, "src/a.py");
    r.commit("2024-02-01", "main drops a");
    r.git(["checkout", "-q", "side"]);
    r.write({ "page.md": "# Page\n\nUses `src/a.py`.\n" });
    r.commit("2024-03-01", "name it on the side");
    remove(r, "src/a.py");
    r.commit("2024-04-01", "side drops it too");
    const sideDrop = short(r);
    r.git(["checkout", "-q", "main"]);
    merge(r, "2024-05-01", "side");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("src/a.py", "2024-04-01", sideDrop)] }]);
  });

  it("dates a deletion on the default branch after a branch's line merged, not a later merge of a stale branch", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "# Page\n" });
    r.commit("2024-01-01");
    r.git(["checkout", "-qb", "p"]);
    r.write({ "page.md": "# Page\n\nUses `src/a.py`.\n" });
    r.commit("2024-02-01", "name it on a branch");
    r.write({ "x.txt": "x" });
    r.commit("2024-02-02", "more on the branch");
    r.git(["checkout", "-q", "main"]);
    merge(r, "2024-03-01", "p");
    r.git(["checkout", "-qb", "q"]);
    r.write({ "y.txt": "y" });
    r.commit("2024-04-01", "a branch from before the deletion");
    r.git(["checkout", "-q", "main"]);
    remove(r, "src/a.py");
    r.commit("2024-06-01", "drop a");
    const dropped = short(r);
    merge(r, "2024-07-01", "q");
    r.write({ "page.md": "# Page\n\nUses `src/a.py`.\n\nAnother line.\n" });
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("src/a.py", "2024-06-01", dropped)] }]);
  });

  it("dates a deletion by the merge that brought it to the default branch, though the line was written on a branch", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "# Page\n" });
    r.commit("2024-01-01");
    r.git(["checkout", "-qb", "p"]);
    r.write({ "page.md": "# Page\n\nUses `src/a.py`.\n" });
    r.commit("2024-02-01", "name it on a branch");
    r.write({ "x.txt": "x" });
    r.commit("2024-02-02", "more on the branch");
    r.git(["checkout", "-q", "main"]);
    merge(r, "2024-03-01", "p");
    r.git(["checkout", "-qb", "d"]);
    remove(r, "src/a.py");
    r.commit("2024-05-01", "a branch drops a");
    r.git(["checkout", "-q", "main"]);
    r.write({ "w.txt": "w" });
    r.commit("2024-05-15", "main moves on");
    merge(r, "2024-06-01", "d");
    const landed = short(r);
    r.write({ "page.md": "# Page\n\nUses `src/a.py`.\n\nAnother line.\n" });
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("src/a.py", "2024-06-01", landed)] }]);
  });

  it("dates a branch's own deletion before a later merge of a branch cut before it, which still had the file", () => {
    const { r, removed } = addedAfterThePlan("infra/forge/railway.json", "infra/forge/railway.json");
    // A branch cut from the forge branch while the file was there, merged later.
    r.git(["checkout", "-qb", "stale", r.git(["rev-parse", "forge~1"]).trim()]);
    r.write({ "z.txt": "z" });
    r.commit("2024-06-01", "stale work");
    r.git(["checkout", "-q", "main"]);
    merge(r, "2024-07-01", "stale", "-s", "ours");
    expect(gone(r.root).pages).toEqual([{ path: "docs/plan.md", plan: true, files: [file("infra/forge/railway.json", "2024-04-01", removed)] }]);
  });

  it("reads no file name as a commit: a file called dw:abc added after the line", () => {
    const r = gitRepo();
    r.write({ "page.md": "See [x](./dw:abc) and [y](./other.txt).\n" });
    r.commit("2024-01-01");
    r.write({ "dw:abc": "x", "other.txt": "y" });
    r.commit("2024-02-01");
    remove(r, "dw:abc", "other.txt");
    r.commit("2024-03-01");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("dw:abc", "2024-03-01", short(r)), file("other.txt", "2024-03-01", short(r))] }]);
  });

  it("dates a file a merge discards, which only its second parent had, by that merge", () => {
    const r = gitRepo();
    r.write({ "page.md": "# Page\n" });
    r.commit("2024-01-01");
    r.git(["checkout", "-qb", "side"]);
    r.write({ "src/b.py": "b", "page.md": "# Page\n\nUses `src/b.py`.\n" });
    r.commit("2024-02-01", "add b and name it");
    r.git(["checkout", "-q", "main"]);
    r.write({ "other.txt": "o" });
    r.commit("2024-03-01");
    merge(r, "2024-04-01", "side", "--no-commit");
    r.git(["rm", "-q", "-f", "src/b.py"]);
    r.git(["commit", "-q", "-m", "merge side, without b"], { committer: "2024-04-01" });
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("src/b.py", "2024-04-01", short(r))] }]);
  });

  it("puts plans and specs apart, in the JSON and the text", () => {
    const r = gitRepo();
    const names = ["handbook/sdlc/forge/plan.md", "docs/MIGRATION_PLAN.md", "docs/plan-q3.md", "docs/specs/api.md", "docs/guide.md", "docs/planning.md"];
    r.write(Object.fromEntries([["src/a.py", "a"], ...names.map((n) => [n, "Uses `src/a.py`.\n"])]));
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2025-01-01");
    const got = gone(r.root);
    expect(Object.fromEntries(got.pages.map((p) => [p.path, p.plan]))).toEqual({
      "handbook/sdlc/forge/plan.md": true,
      "docs/MIGRATION_PLAN.md": true,
      "docs/plan-q3.md": true,
      "docs/specs/api.md": true,
      "docs/guide.md": false,
      "docs/planning.md": false,
    });
    const text = formatFreshness(run(r.root), []).split("\n");
    const start = text.indexOf("2 pages name a file that's gone:");
    expect(text.slice(start, start + 8)).toEqual([
      "2 pages name a file that's gone:",
      `  docs/guide.md: src/a.py, removed 2025-01-01 (${short(r)})`,
      `  docs/planning.md: src/a.py, removed 2025-01-01 (${short(r)})`,
      "4 plans or specs name a file that's gone, which a plan may have meant to remove:",
      `  docs/MIGRATION_PLAN.md: src/a.py, removed 2025-01-01 (${short(r)})`,
      `  docs/plan-q3.md: src/a.py, removed 2025-01-01 (${short(r)})`,
      `  docs/specs/api.md: src/a.py, removed 2025-01-01 (${short(r)})`,
      `  handbook/sdlc/forge/plan.md: src/a.py, removed 2025-01-01 (${short(r)})`,
    ]);
    // Only plans: said so.
    for (const n of ["docs/guide.md", "docs/planning.md"]) r.write({ [n]: "Nothing here.\n" });
    r.commit("2025-02-01");
    const plans = formatFreshness(run(r.root), []).split("\n");
    expect(plans).toContain("No other page names a file that's gone.");
    expect(plans).toContain("4 plans or specs name a file that's gone, which a plan may have meant to remove:");
  });

  it("runs blame with no ignore-revs file a config names: such a file would date the line before the deletion", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "# Page\n\nUses `src/a.py` today.\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    r.write({ "page.md": "# Page\n\nUses `src/a.py` still, today.\n" });
    r.commit("2025-01-01", "reword");
    r.write({ ".git-blame-ignore-revs": `${r.git(["rev-parse", "HEAD"]).trim()}\n` });
    r.git(["config", "blame.ignoreRevsFile", ".git-blame-ignore-revs"]);
    // The control: git's own blame, reading the config, gives the line to the first commit.
    const first = r.git(["rev-list", "--max-parents=0", "HEAD"]).trim();
    expect(r.git(["blame", "--porcelain", "-L", "3,3", "HEAD", "--", "page.md"]).split(" ")[0]).toBe(first);
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("runs blame with no textconv program a repository's config names", () => {
    const r = gitRepo();
    const marker = join(tempDir(), "textconv-ran");
    const tool = join(tempDir(), "conv.sh");
    writeFileSync(tool, `#!/bin/sh\ntouch '${marker}'\ncat "$1"\n`, { mode: 0o755 });
    r.write({ ".gitattributes": "*.md diff=conv\n", "src/a.py": "a", "page.md": "Uses `src/a.py`.\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    r.write({ "page.md": "Uses `src/a.py`.\nMore.\n" });
    r.commit("2025-01-01");
    r.git(["config", "diff.conv.textconv", tool]);
    // The control: git's own blame runs it.
    r.git(["blame", "--porcelain", "HEAD", "--", "page.md"]);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    expect(gone(r.root).pages).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);
  });

  it("counts as undated a page whose lines git can't date: a name that isn't UTF-8, or the line budget spent", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "Uses `src/a.py`.\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    r.write({ "page.md": "Uses `src/a.py`.\nMore.\n" });
    r.commit("2025-01-01");
    expect(gone(r.root, { maxBlames: 0 })).toEqual({ naming: 0, unchecked: 0, undated: 1, pages: [] });
    expect(formatFreshness(freshness(r.root, { now: NOW, maxBlames: 0 }), []).split("\n")).toContain(
      "(1 page checked only at its newest change: git couldn't date its lines, or the run's 0 line reads were spent)",
    );
    // The same page under a name that isn't UTF-8, which blame can't be given.
    const page = r.git(["rev-parse", "HEAD:page.md"]).trim();
    const tree = r.git(["mktree", "-z"], undefined, Buffer.concat([Buffer.from(`100644 blob ${page}\t`), Buffer.from("p\xfe.md", "latin1"), Buffer.from([0])])).trim();
    r.git(["update-ref", "refs/heads/main", r.git(["commit-tree", tree, "-p", "HEAD", "-m", "rename"], { committer: "2025-02-01" }).trim()]);
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 1, pages: [] });
  });

  it("dates no line in a page with a lone CR, a line end to commonmark.js and not to blame", () => {
    // Read by commonmark.js, the span is on line 2; to blame, line 2 is the old line below it.
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "first\nold prose\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    r.write({ "page.md": "intro\rUses `src/a.py` here.\nold prose\n" });
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 1, pages: [] });
  });

  it("dates no line by a name blame had to quote (a control character in it)", () => {
    const r = gitRepo();
    r.write({ "d\tx/sub.py": "s", "d\tx/page.md": "[s](sub.py)\n" });
    r.commit("2024-01-01");
    remove(r, "d\tx/sub.py");
    r.commit("2024-06-01");
    r.write({ "d\tx/page.md": "[s](sub.py)\nMore.\n" });
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 1, pages: [] });
  });

  it("finds a file only a merge brought in after the line, with log.diffMerges set to combined", () => {
    // The side branch adds it before the line exists, so only the merge's own diff shows it arriving.
    const r = gitRepo();
    r.git(["config", "log.diffMerges", "combined"]);
    r.write({ "page.md": "# Page\n" });
    r.commit("2024-01-01");
    r.git(["checkout", "-qb", "side"]);
    r.write({ "src/f.py": "f" });
    r.commit("2024-02-01", "side adds f");
    r.git(["checkout", "-q", "main"]);
    r.write({ "page.md": "# Page\n\nUses `src/f.py`.\n" });
    r.commit("2024-03-01", "name it");
    merge(r, "2024-04-01", "side");
    remove(r, "src/f.py");
    r.commit("2024-05-01", "drop f");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("src/f.py", "2024-05-01", short(r))] }]);
  });

  it("blames no other page for one whose name isn't UTF-8: not the page its name would turn into", () => {
    const r = gitRepo();
    const blob = (text: string) => r.git(["hash-object", "-w", "--stdin"], undefined, text).trim();
    const tree = (files: [string, string][]) => r.git(["mktree", "-z"], undefined, Buffer.concat(files.flatMap(([name, oid]) => [Buffer.from(`100644 blob ${oid}\t`), Buffer.from(name, "latin1"), Buffer.from([0])]))).trim();
    const page = blob("Uses `src/a.py`.\n");
    const src = tree([["a.py", blob("a")]]);
    const withSrc = (files: [string, string][]) => r.git(["mktree", "-z"], undefined, Buffer.concat([...files.flatMap(([name, oid]) => [Buffer.from(`100644 blob ${oid}\t`), Buffer.from(name, "latin1"), Buffer.from([0])]), Buffer.from(`040000 tree ${src}\tsrc`), Buffer.from([0])])).trim();
    // "p\xef\xbf\xbd.md" is valid UTF-8 (U+FFFD): what the invalid "p\xfe.md" decodes to.
    const replacement = "p\xef\xbf\xbd.md";
    const c1 = r.git(["commit-tree", withSrc([[replacement, page]]), "-m", "one"], { committer: "2024-01-01" }).trim();
    const c2 = r.git(["commit-tree", tree([[replacement, page]]), "-p", c1, "-m", "drop a"], { committer: "2024-06-01" }).trim();
    const c3 = r.git(["commit-tree", tree([[replacement, page], ["p\xfe.md", page]]), "-p", c2, "-m", "a new page, after"], { committer: "2025-01-01" }).trim();
    r.git(["update-ref", "refs/heads/main", c3]);
    const got = gone(r.root);
    // The valid page named it while it existed; the other was written after: undated, not dated by the first.
    expect(got.pages.map((p) => p.path)).toEqual(["p\ufffd.md"]);
    expect(got.undated).toBe(1);
  });

  it("dates lines though the user's config names an ignore-revs file this repository lacks (the usual global setting)", () => {
    const r = gitRepo();
    r.write({ "src/tools.py": "t", "os.md": "Create it in `src/tools.py`.\n" });
    r.commit("2024-01-01");
    remove(r, "src/tools.py");
    r.commit("2024-06-01");
    const dropped = short(r);
    r.write({ "os.md": "Create it in `src/tools.py`.\nEnv files live elsewhere.\n" });
    r.commit("2025-01-01");
    const global = join(tempDir(), "gitconfig");
    writeFileSync(global, "[blame]\n\tignoreRevsFile = .git-blame-ignore-revs\n");
    // The control: with it, git's own blame dies.
    expect(spawnSync("git", ["-C", r.root, "blame", "--porcelain", "HEAD", "--", "os.md"], { env: { ...process.env, GIT_CONFIG_GLOBAL: global } }).status).not.toBe(0);
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      expect(gone(r.root)).toEqual({ naming: 1, unchecked: 0, undated: 0, pages: [{ path: "os.md", plan: false, files: [file("src/tools.py", "2024-06-01", dropped)] }] });
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved;
    }
  });

  it("dates lines though the repository's own config names an ignore-revs file it lacks", () => {
    const r = gitRepo();
    r.write({ "src/tools.py": "t", "os.md": "Create it in `src/tools.py`.\n" });
    r.commit("2024-01-01");
    remove(r, "src/tools.py");
    r.commit("2024-06-01");
    r.write({ "os.md": "Create it in `src/tools.py`.\nMore.\n" });
    r.commit("2025-01-01");
    r.git(["config", "blame.ignoreRevsFile", ".git-blame-ignore-revs"]);
    // The control: git's own blame dies on it.
    expect(spawnSync("git", ["-C", r.root, "blame", "--porcelain", "HEAD", "--", "os.md"], { env: { ...process.env, ...FIXTURE_ENV } }).status).not.toBe(0);
    expect(gone(r.root)).toMatchObject({ undated: 0, pages: [{ path: "os.md" }] });
  });

  it("hands git no reading with a NUL in it: a link whose destination decodes to one", () => {
    const r = gitRepo();
    r.write({ "page.md": "See [x](a%00.py).\n" });
    r.commit("2024-01-01");
    r.write({ "page.md": "See [x](a%00.py).\nMore.\n" });
    r.commit("2025-01-01");
    expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 0, pages: [] });
  });

  it("finds a file moved into place after the line, with log.follow set: one pathspec would follow it back", () => {
    const r = gitRepo();
    r.git(["config", "log.follow", "true"]);
    r.write({ "page.md": "Configure [it](infra/new.json).\n" });
    r.commit("2024-01-01");
    r.write({ "infra/old.json": "{}" });
    r.commit("2024-02-01");
    r.git(["mv", "infra/old.json", "infra/new.json"]);
    r.commit("2024-03-01", "rename");
    remove(r, "infra/new.json");
    r.commit("2024-04-01");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("infra/new.json", "2024-04-01", short(r))] }]);
  });

  it("keeps rule 1's own cap on old trees: dating one page's lines leaves no later page unchecked", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "a.md": "Uses `src/a.py`.\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-02-01");
    r.write({ "a.md": "Uses `src/a.py`.\nMore.\n" });
    r.commit("2024-03-01");
    r.write({ "src/b.py": "b", "b.md": "Uses `src/b.py`.\n" });
    r.commit("2024-04-01");
    remove(r, "src/b.py");
    r.commit("2024-05-01");
    // Two old trees: a.md's newest change and b.md's. a.md's line reads another, from the line budget.
    const got = gone(r.root, { maxTrees: 2 });
    expect(got).toMatchObject({ unchecked: 0, undated: 0 });
    expect(got.pages.map((p) => p.path)).toEqual(["a.md", "b.md"]);
  });

  it("counts a page undated, and goes on, where git refuses the lookup of what was added since a line", () => {
    const { r } = addedAfterThePlan("infra/forge/railway.json", "infra/forge/railway.json");
    withFakeGit(`case "$*" in *--diff-filter=A*) echo refused >&2; exit 128;; esac`, () => {
      expect(gone(r.root)).toEqual({ naming: 0, unchecked: 0, undated: 1, pages: [] });
    });
  });

  it("dates a line below frontmatter by its own commit: line numbers count the frontmatter", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "Uses `src/a.py`.\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    const dropped = short(r);
    // Three frontmatter lines written after the deletion, above the old line.
    r.write({ "page.md": "---\ntitle: Page\n---\nUses `src/a.py`.\n" });
    r.commit("2025-01-01");
    expect(gone(r.root).pages).toEqual([{ path: "page.md", plan: false, files: [file("src/a.py", "2024-06-01", dropped)] }]);
  });

  it("dates lines in a checkout another user owns, which the user's config trusts", () => {
    const r = gitRepo();
    r.write({ "src/tools.py": "t", "os.md": "Create it in `src/tools.py`.\n" });
    r.commit("2024-01-01");
    remove(r, "src/tools.py");
    r.commit("2024-06-01");
    r.write({ "os.md": "Create it in `src/tools.py`.\nMore.\n" });
    r.commit("2025-01-01");
    const global = join(tempDir(), "gitconfig");
    writeFileSync(global, `[safe]\n\tdirectory = ${r.root}\n`);
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, owner: process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER };
    // git's own test hook: every repository reads as another user's.
    process.env.GIT_CONFIG_GLOBAL = global;
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
    try {
      expect(gone(r.root)).toMatchObject({ undated: 0, pages: [{ path: "os.md" }] });
    } finally {
      for (const [key, value] of [["GIT_CONFIG_GLOBAL", saved.global], ["GIT_TEST_ASSUME_DIFFERENT_OWNER", saved.owner]] as const)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  });

  it("spends no blame on a page none of whose references has a certain line", () => {
    const r = gitRepo();
    r.write({ "src/a.py": "a", "page.md": "Old: ``a `src/a.py` b``.\n" });
    r.commit("2024-01-01");
    remove(r, "src/a.py");
    r.commit("2024-06-01");
    r.write({ "page.md": "Old: ``a `src/a.py` b``.\nNow use `src/a.py`.\n", "other.md": "Uses `src/a.py`.\n" });
    r.commit("2025-01-01");
    r.write({ "other.md": "Uses `src/a.py`.\nMore.\n" });
    r.commit("2025-02-01");
    // One line read: page.md has no certain line and spends none; other.md's blame takes it.
    expect(gone(r.root, { maxBlames: 1 })).toEqual({ naming: 0, unchecked: 0, undated: 2, pages: [] });
    const calls = join(tempDir(), "calls");
    withFakeGit(`case "$*" in *" blame "*) echo "$*" >> '${calls}';; esac`, () => gone(r.root));
    expect(execFileSync("cat", [calls], { encoding: "utf8" }).trim().split("\n")).toEqual([expect.stringMatching(/ -- other\.md$/)]);
  });

  // 52 commits to build: its own timeout, as long work gets (a loaded runner is several times slower).
  it("reads at most 25 trees of commits that added a span's ending for one line, and says the page is undated past them", { timeout: 120_000 }, () => {
    const r = gitRepo();
    r.write({ "page.md": "Run `app/x.py`.\n" });
    r.commit("2024-01-01");
    for (let i = 0; i < 26; i++) {
      r.write({ [`v${i}/app/x.py`]: "x" });
      r.commit(`2024-02-${String(i + 1).padStart(2, "0")}`);
      remove(r, `v${i}/app/x.py`);
      r.commit(`2024-03-${String(i + 1).padStart(2, "0")}`);
    }
    const got = gone(r.root);
    expect(got.undated).toBe(1);
    expect(got.pages[0]!.files).toHaveLength(25);
  });

  it("keeps lazy fetching off on blame, the later-added lookup and the branch removal lookup", () => {
    const { r } = addedAfterThePlan("infra/forge/railway.json", "infra/forge/railway.json");
    const log = join(tempDir(), "fetching");
    withFakeGit(`[ "$GIT_NO_LAZY_FETCH" = 1 ] || case "$*" in *--version*|*" config "*) ;; *) echo "$*" >> '${log}';; esac`, () => {
      expect(gone(r.root).pages).toHaveLength(1);
    });
    expect(existsSync(log) ? execFileSync("cat", [log], { encoding: "utf8" }) : "").toBe("");
  });
});
