import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { goneFiles } from "../src/core/freshness.js";
import { GIT, type GitRunner } from "../src/core/git.js";
import { changedPaths, checkoutOf, fileLog, listTree, noHistory, overlayAt, pageDates, readBlobs, versionOf } from "../src/core/history.js";
import { loadRepo, parsePage } from "../src/core/repo.js";
import { gitAt } from "./git-fixture.js";
import { DEFAULT_CODEOWNERS, DEFAULT_CONFIG, page } from "./helpers.js";

// The web app's history, from git: page dates, a page's commits and blobs, the paths that differ
// from a commit, the overlay that redacts an old version as it was then, and the files a page
// names that are gone. Every fixture is a real repository with the dates it names.

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(sub = "") {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-history-")));
  made.push(top);
  const root = sub ? join(top, sub) : top;
  mkdirSync(root, { recursive: true });
  const g = gitAt(top);
  const w = (files: Record<string, string>) => g.write(Object.fromEntries(Object.entries(files).map(([p, t]) => [sub ? `${sub}/${p}` : p, t])));
  w({ ".knowledge/config.yaml": DEFAULT_CONFIG, CODEOWNERS: DEFAULT_CODEOWNERS });
  return { ...g, top, root, w };
}

/** Records every git call, so a test can see what ran and that nothing past a stop did. */
function recording(): GitRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: (cwd, args, opts) => (calls.push(args), GIT.run(cwd, args, opts)),
    lines: (cwd, args, on, sep) => (calls.push(args), GIT.lines(cwd, args, on, sep)),
  };
}

const LOCAL: Identity = { mode: "local", login: null, teams: new Set(), repoAccess: true, canWrite: false };
const SAM: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };

describe("a folder that isn't a checkout", () => {
  it("is known without running git, and a git init there is seen on the next call", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-nogit-")));
    made.push(outside);
    const git = recording();
    expect(await checkoutOf(git, outside)).toBeNull();
    expect(await noHistory(git, outside)).toBe("the served folder isn't a git checkout with commits");
    expect(git.calls).toEqual([]);
    const g = gitAt(outside);
    g.write({ "a.txt": "a" });
    g.commit("2026-09-01");
    expect(await checkoutOf(git, outside)).not.toBeNull();
  });
});

describe("checkoutOf", () => {
  it("names the top, the served folder's place in it, and HEAD; null outside git and before a commit", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-nogit-")));
    made.push(outside);
    expect(await checkoutOf(GIT, outside)).toBeNull();
    const r = repo("kb");
    expect(await checkoutOf(GIT, r.root)).toBeNull(); // no commit yet
    const sha = r.commit("2026-10-01");
    expect(await checkoutOf(GIT, r.root)).toEqual({ top: r.top, prefix: "kb/", head: sha });
  });
});

describe("a clone git can't read without fetching", () => {
  /** git answering as an older version would: one that ignores GIT_NO_LAZY_FETCH. */
  const olderGit = (version: string): GitRunner => ({
    run: (cwd, args, opts) => (args[0] === "--version" ? Promise.resolve({ status: 0, stdout: Buffer.from(`git version ${version}\n`), stderr: "" }) : GIT.run(cwd, args, opts)),
    lines: GIT.lines,
  });

  it("isn't read where git can't read the config that says whether it's a partial clone", async () => {
    const r = repo();
    r.w({ "knowledge/a.md": page({ id: "a" }) });
    r.commit("2026-09-01");
    const broken: GitRunner = {
      run: (cwd, args, opts) => (args[0] === "config" ? Promise.resolve({ status: 3, stdout: Buffer.alloc(0), stderr: "bad config" }) : GIT.run(cwd, args, opts)),
      lines: GIT.lines,
    };
    expect(await checkoutOf(broken, r.root)).toBeNull();
    expect(await noHistory(broken, r.root)).toBe("git couldn't read this checkout's config");
  });

  it("isn't read on a partial clone by a git that would fetch what it lacks, nor on a shallow one", async () => {
    const r = repo();
    r.w({ "knowledge/a.md": page({ id: "a" }) });
    r.commit("2026-09-01");
    r.w({ "knowledge/a.md": page({ id: "a" }, "# A\n\nmore\n") });
    r.commit("2026-10-01");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const clone = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-partial-")));
    made.push(clone);
    execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${r.top}`, clone], { env });
    expect(await checkoutOf(olderGit("2.43.0"), clone)).toBeNull();
    expect(await noHistory(olderGit("2.43.0"), clone)).toBe("this is a partial clone, and git 2.43.0 can't be kept from fetching what it lacks (2.44.1, 2.45.1, and 2.46 or later can)");
    expect(await pageDates(olderGit("2.43.0"), clone, "knowledge")).toBeNull();
    // A git that honours GIT_NO_LAZY_FETCH reads it.
    expect(await checkoutOf(olderGit("2.46.0"), clone)).not.toBeNull();
    const shallow = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-shallow-")));
    made.push(shallow);
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${r.top}`, shallow], { env });
    expect(await checkoutOf(GIT, shallow)).toBeNull();
    expect(await noHistory(GIT, shallow)).toBe("this is a shallow clone, whose oldest commit would date every page it holds");
  });
});

describe("pageDates", () => {
  it("dates each file by its last change on the first-parent chain, from the served folder, a move by the move", async () => {
    const r = repo("kb");
    r.w({ "knowledge/a.md": page({ id: "a" }), "knowledge/b.md": page({ id: "b" }), "knowledge/é.md": page({ id: "e" }) });
    r.commit("2026-09-01");
    r.w({ "knowledge/a.md": page({ id: "a" }, "# A\n\nchanged\n") });
    r.commit("2026-10-01");
    r.git(["mv", "kb/knowledge/b.md", "kb/knowledge/c.md"]);
    r.commit("2026-10-15");
    const dates = await pageDates(GIT, r.root, "knowledge");
    expect(Object.fromEntries(dates!)).toEqual({ "knowledge/a.md": "2026-10-01", "knowledge/c.md": "2026-10-15", "knowledge/é.md": "2026-09-01", "knowledge/b.md": "2026-10-15" });
  });

  it("stops walking once every file git tracks has its date, and shares one walk per HEAD", async () => {
    const r = repo();
    r.w({ "knowledge/a.md": page({ id: "a" }) });
    r.commit("2026-01-01");
    for (const d of ["2026-02-01", "2026-03-01", "2026-04-01"]) {
      r.w({ "knowledge/a.md": page({ id: "a" }, `# A\n\n${d}\n`) });
      r.commit(d);
    }
    const git = recording();
    let lines = 0;
    const counting: GitRunner = { ...git, lines: (cwd, args, on, sep) => git.lines(cwd, args, (l) => (lines++, on(l)), sep) };
    const [one, two] = await Promise.all([pageDates(counting, r.root, "knowledge"), pageDates(counting, r.root, "knowledge")]);
    expect(one).toBe(two);
    expect(Object.fromEntries(one!)).toEqual({ "knowledge/a.md": "2026-04-01" });
    // The newest commit's date and its one file: nothing older was read.
    expect(lines).toBeLessThanOrEqual(3);
    expect(git.calls.filter((c) => c[0] === "log")).toHaveLength(1);
    // A new HEAD walks again.
    r.w({ "knowledge/b.md": page({ id: "b" }) });
    r.commit("2026-05-01");
    expect((await pageDates(counting, r.root, "knowledge"))!.get("knowledge/b.md")).toBe("2026-05-01");
    expect(git.calls.filter((c) => c[0] === "log")).toHaveLength(2);
  });

  it("is null outside git", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-nogit-")));
    made.push(outside);
    expect(await pageDates(GIT, outside, "knowledge")).toBeNull();
  });

  it("keeps no walk git didn't finish: the next call walks again", async () => {
    const r = repo();
    r.w({ "knowledge/a.md": page({ id: "a" }) });
    r.commit("2026-09-01");
    let fail = true;
    const flaky: GitRunner = {
      run: GIT.run,
      lines: (cwd, args, on, sep) => (args[0] === "log" && fail ? ((fail = false), Promise.resolve(128)) : GIT.lines(cwd, args, on, sep)),
    };
    expect(await pageDates(flaky, r.root, "knowledge")).toBeNull();
    expect(Object.fromEntries((await pageDates(flaky, r.root, "knowledge"))!)).toEqual({ "knowledge/a.md": "2026-09-01" });
  });

  it("dates a file whose name git would quote: a double quote, a backslash", async () => {
    const r = repo();
    r.w({ 'knowledge/a"b.md': page({ id: "q" }), "knowledge/c\\d.md": page({ id: "b" }), "knowledge/plain.md": page({ id: "p" }) });
    r.commit("2026-09-01");
    r.w({ "knowledge/plain.md": page({ id: "p" }, "# P\n\nchanged\n") });
    r.commit("2026-10-01");
    expect(Object.fromEntries((await pageDates(GIT, r.root, "knowledge"))!)).toEqual({ 'knowledge/a"b.md': "2026-09-01", "knowledge/c\\d.md": "2026-09-01", "knowledge/plain.md": "2026-10-01" });
  });
});

describe("fileLog and readBlobs", () => {
  it("lists a file's commits newest first, with author, date and blobs, an add and a delete as null sides, and no subject", async () => {
    const r = repo("kb");
    r.w({ "knowledge/a.md": page({ id: "a" }) });
    const c1 = r.commit("2026-09-01", "Add the payments-secret runbook", "Ana");
    r.w({ "knowledge/a.md": page({ id: "a" }, "# A\n\nmore\n"), "knowledge/other.md": page({ id: "o" }) });
    const c2 = r.commit("2026-10-01", "Rotate the payments-secret keys", "Bo");
    r.remove("kb/knowledge/a.md");
    const c3 = r.commit("2026-10-02", "Remove it", "Cy");
    const log = await fileLog(GIT, r.root, "knowledge/a.md", 10);
    expect(log!.map(({ sha, author, date }) => ({ sha, author, date }))).toEqual([
      { sha: c3, author: "Cy", date: "2026-10-02" },
      { sha: c2, author: "Bo", date: "2026-10-01" },
      { sha: c1, author: "Ana", date: "2026-09-01" },
    ]);
    expect(log![0]!.after).toBeNull();
    expect(log![2]!.before).toBeNull();
    expect(log![1]!.before).toBe(log![2]!.after);
    expect(JSON.stringify(log)).not.toMatch(/payments-secret|Remove it/);
    expect(await fileLog(GIT, r.root, "knowledge/a.md", 1)).toHaveLength(1);
    const texts = await readBlobs(GIT, r.root, [log![1]!.after!, log![1]!.before!, "f".repeat(40)], 1 << 20);
    expect(texts.get(log![1]!.after!)).toContain("more");
    expect(texts.size).toBe(2);
    // Over the limit: left out, not cut.
    expect((await readBlobs(GIT, r.root, [log![1]!.after!], 10)).size).toBe(0);
  });

  it("reads a pathspec character literally", async () => {
    const r = repo();
    r.w({ "knowledge/[a].md": page({ id: "a" }), "knowledge/a.md": page({ id: "b" }) });
    r.commit("2026-09-01");
    r.w({ "knowledge/a.md": page({ id: "b" }, "# B\n\nchanged\n") });
    r.commit("2026-10-01");
    expect(await fileLog(GIT, r.root, "knowledge/[a].md", 10)).toHaveLength(1);
    expect(await fileLog(GIT, r.root, "knowledge/*.md", 10)).toEqual([]);
  });
});

describe("listTree and changedPaths", () => {
  it("list blobs under a folder by their path from the served root, and what the working tree changed", async () => {
    const r = repo("kb");
    r.w({ "knowledge/a.md": page({ id: "a" }), "knowledge/b.md": page({ id: "b" }) });
    const c1 = r.commit("2026-09-01");
    r.remove("kb/knowledge/b.md");
    r.w({ "knowledge/a.md": page({ id: "a" }, "# A\n\nnow\n"), "knowledge/c.md": page({ id: "c" }) });
    expect([...(await listTree(GIT, r.root, c1, "knowledge"))!.keys()]).toEqual(["knowledge/a.md", "knowledge/b.md"]);
    // An untracked file that wasn't in the commit isn't one: the overlay never reads it.
    expect([...(await changedPaths(GIT, r.root, c1, "knowledge"))!].sort()).toEqual(["knowledge/a.md", "knowledge/b.md"]);
    // Against the commit named, not HEAD: a commit made meanwhile doesn't hide what differed.
    r.commit("2026-10-01");
    expect([...(await changedPaths(GIT, r.root, c1, "knowledge"))!].sort()).toEqual(["knowledge/a.md", "knowledge/b.md", "knowledge/c.md"]);
  });
});

describe("overlayAt: an old version redacted as it was then, and as things are now", () => {
  const fm = (id: string, acl = "internal") => page({ id, title: id, acl });
  const today = (files: Record<string, string>) => {
    const r = repo();
    r.w({ "knowledge/index.md": fm("index"), ...files });
    return loadRepo(r.root);
  };
  const v = (path: string, id: string, acl = "internal") => versionOf(path, fm(id, acl));

  it("hides a path that held a page the reader couldn't see then, whatever holds it now", () => {
    const now = today({ "knowledge/keys.md": fm("keys-new") });
    const { repo: o, kept } = overlayAt(now, LOCAL, new Map([["knowledge/keys.md", v("knowledge/keys.md", "keys", "security")]]));
    expect(o.invalid.map((p) => p.path)).toContain("knowledge/keys.md");
    expect(kept).toEqual([]);
    // sam could see it then, and sees what's there now.
    expect(overlayAt(now, SAM, new Map([["knowledge/keys.md", v("knowledge/keys.md", "keys", "security")]])).kept.map((p) => p.id)).toEqual(["keys"]);
  });

  it("hides one the reader could see then that's hidden now, at that path or under its id elsewhere", () => {
    const atPath = today({ "knowledge/keys.md": fm("keys", "security") });
    expect(overlayAt(atPath, LOCAL, new Map([["knowledge/keys.md", v("knowledge/keys.md", "keys")]])).repo.invalid.map((p) => p.path)).toContain("knowledge/keys.md");
    const moved = today({ "knowledge/security/keys.md": fm("keys", "security") });
    const o = overlayAt(moved, LOCAL, new Map([["knowledge/keys.md", v("knowledge/keys.md", "keys")]]));
    expect(o.repo.invalid.map((p) => p.path)).toContain("knowledge/keys.md");
    expect(o.kept).toEqual([]);
  });

  it("hides a version that wasn't a page, and keeps today's pages and invalid files as they are", () => {
    const now = today({});
    const o = overlayAt(now, LOCAL, new Map([["knowledge/x.md", versionOf("knowledge/x.md", "no frontmatter")], ["knowledge/gone.md", null]]));
    expect(o.repo.invalid.map((p) => p.path)).toEqual([...now.invalid.map((p) => p.path), "knowledge/x.md"]);
    expect(o.repo.pages).toBe(now.pages);
  });
});

describe("goneFiles: what one page names that's gone, from what its reader is shown", () => {
  it("reports a file named in a code span that existed when the page last changed, with when it went", async () => {
    const r = repo("kb");
    r.write({ "src/payments/keys.ts": "x", "src/still.ts": "y" });
    r.w({ "knowledge/a.md": page({ id: "a" }) });
    r.commit("2026-08-01");
    // At kb/'s top: `src/...` from the repository's top is `../src/...` from kb/.
    const body = "# A\n\nSee `src/payments/keys.ts` and `src/still.ts`.\n";
    r.w({ "knowledge/a.md": page({ id: "a" }, body) });
    r.commit("2026-09-01");
    r.git(["rm", "-q", "src/payments/keys.ts"]);
    const removed = r.commit("2026-10-01");
    const raw = page({ id: "a" }, body);
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", raw, body)).toEqual({ checked: true, files: [{ path: "src/payments/keys.ts", removed: "2026-10-01", commit: removed.slice(0, 7) }], undated: false });
    // Not named in what the reader is shown (a hidden link took it): not reported.
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", raw, "# A\n\n[restricted page] and `src/still.ts`.\n")).toEqual({ checked: true, files: [], undated: false });
  });

  it("judges at the page's newest content change: a later move or mode change doesn't hide a gone file", async () => {
    const r = repo("kb");
    r.write({ "src/keys.ts": "k" });
    r.w({ "knowledge/a.md": page({ id: "a" }, "# A\n\nSee `src/keys.ts`.\n") });
    r.commit("2026-08-01");
    r.git(["rm", "-q", "src/keys.ts"]);
    const gone = r.commit("2026-09-01");
    r.git(["mv", "kb/knowledge/a.md", "kb/knowledge/b.md"]);
    r.commit("2026-10-01");
    r.git(["update-index", "--chmod=+x", "kb/knowledge/b.md"]);
    r.commit("2026-10-02");
    const body = "# A\n\nSee `src/keys.ts`.\n";
    expect(await goneFiles(GIT, r.root, "knowledge/b.md", page({ id: "a" }, body), body)).toEqual({ checked: true, files: [{ path: "src/keys.ts", removed: "2026-09-01", commit: gone.slice(0, 7) }], undated: false });
  });

  it("reads the page's name then as git writes it, a quote in it included", async () => {
    const r = repo();
    r.write({ "files/report.pdf": "pdf" });
    r.w({ 'knowledge/q"a/a.md': page({ id: "a" }, "# A\n\nSee [the report](../../files/report.pdf).\n") });
    r.commit("2026-08-01");
    r.git(["rm", "-q", "files/report.pdf"]);
    const gone = r.commit("2026-09-01");
    // A move to another depth: the old directory is what the link was written from.
    r.git(["mv", 'knowledge/q"a/a.md', "knowledge/a.md"]);
    r.commit("2026-10-01");
    const body = "# A\n\nSee [the report](../../files/report.pdf).\n";
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", page({ id: "a" }, body), body)).toEqual({ checked: true, files: [{ path: "files/report.pdf", removed: "2026-09-01", commit: gone.slice(0, 7) }], undated: false });
  });

  it("dates a reference by its line, as freshness does: written while the file was there, gone since", async () => {
    const r = repo("kb");
    r.write({ "src/keys.ts": "k" });
    const line = "See `src/keys.ts`.";
    r.w({ "knowledge/a.md": page({ id: "a" }, `# A\n\n${line}\n`) });
    r.commit("2026-08-01");
    r.git(["rm", "-q", "src/keys.ts"]);
    const gone = r.commit("2026-09-01");
    // The page's newest content change came after the file went: rule 1 alone finds nothing there.
    const body = `# A\n\nIntro.\n\n${line}\n`;
    const raw = page({ id: "a" }, body);
    r.w({ "knowledge/a.md": raw });
    r.commit("2026-10-01");
    const found = { checked: true, files: [{ path: "src/keys.ts", removed: "2026-09-01", commit: gone.slice(0, 7) }], undated: false };
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", raw, body)).toEqual(found);
    // A line elsewhere that redaction changed leaves this one's: the same lines, by their text.
    const linked = raw.replace("Intro.", "Intro, [the runbook](security/rotate.md).");
    r.w({ "knowledge/a.md": linked });
    r.commit("2026-10-02");
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", linked, body.replace("Intro.", "Intro, [restricted page]."))).toEqual(found);
    // Redaction changed that line: it has no line to be dated by, and is checked at the newest change alone.
    const sameLine = raw.replace(line, `${line} [the runbook](security/rotate.md)`);
    r.w({ "knowledge/a.md": sameLine });
    r.commit("2026-10-03");
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", sameLine, body.replace(line, `${line} [restricted page]`))).toEqual({ checked: true, files: [], undated: true });
    // Unreadable as loaded (null): no line to date it by.
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", null, body)).toEqual({ checked: true, files: [], undated: true });
  });

  it("dates lines of the page as the checkout has it, not HEAD's, and doesn't date one HEAD lacks", async () => {
    const r = repo("kb");
    r.write({ "src/keys.ts": "k", "src/old.ts": "o" });
    const body = "# A\n\nSee `src/keys.ts`.\n";
    r.w({ "knowledge/a.md": page({ id: "a" }, body) });
    r.commit("2026-08-01");
    r.git(["rm", "-q", "src/keys.ts", "src/old.ts"]);
    const gone = r.commit("2026-09-01");
    r.w({ "knowledge/a.md": page({ id: "a" }, `${body}\nMore.\n`) });
    r.commit("2026-10-01");
    // Not committed: lines above it move it down, and a new line names another gone file.
    const local = `# A\n\nFirst.\n\nSecond.\n\nSee \`src/keys.ts\`.\n\nMore. And \`src/old.ts\`.\n`;
    const raw = page({ id: "a" }, local);
    r.w({ "knowledge/a.md": raw });
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", raw, local)).toEqual({ checked: true, files: [{ path: "src/keys.ts", removed: "2026-09-01", commit: gone.slice(0, 7) }], undated: true });
  });

  it("finds a file added after the line naming it was written (rule 3), its pathspecs read with their magic", async () => {
    const r = repo("kb");
    const line = "See `src/new.ts`.";
    r.w({ "knowledge/a.md": page({ id: "a" }, `# A\n\n${line}\n`) });
    r.commit("2026-07-01");
    r.write({ "src/new.ts": "n" });
    r.commit("2026-08-01");
    r.git(["rm", "-q", "src/new.ts"]);
    const gone = r.commit("2026-09-01");
    const body = `# A\n\nIntro.\n\n${line}\n`;
    const raw = page({ id: "a" }, body);
    r.w({ "knowledge/a.md": raw });
    r.commit("2026-10-01");
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", raw, body)).toEqual({ checked: true, files: [{ path: "src/new.ts", removed: "2026-09-01", commit: gone.slice(0, 7) }], undated: false });
  });

  it("doesn't date a line by another with the same text that the reader isn't shown", async () => {
    const r = repo("kb");
    r.write({ "src/keys.ts": "k" });
    const line = "See `src/keys.ts`.";
    // Written while the file was there, inside a link to a page the reader can't see.
    const hidden = `[Rotate\n${line}\n](security/rotate.md)\n`;
    r.w({ "knowledge/a.md": page({ id: "a" }, `# A\n\n${hidden}`) });
    r.commit("2026-08-01");
    r.git(["rm", "-q", "src/keys.ts"]);
    r.commit("2026-09-01");
    // The same text again, written after the file went, where the reader sees it.
    const raw = page({ id: "a" }, `# A\n\n${hidden}\n${line}\n`);
    r.w({ "knowledge/a.md": raw });
    r.commit("2026-10-01");
    const shown = `# A\n\n[restricted page]\n\n${line}\n`;
    // Dated by its own place, so nothing is left undated either: that would say a hidden line has these words.
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", raw, shown)).toEqual({ checked: true, files: [], undated: false });
  });

  it("dates a line by its own place, whatever a hidden one says: the same words in a hidden link change nothing", async () => {
    const r = repo("kb");
    r.write({ "src/keys.ts": "k" });
    const line = "Uses `src/keys.ts`.";
    // Two pages that read the same to who can't see the link, one of them with the shown line's words inside it, and a lone CR.
    const text = (hidden: string, opening = "") => `# A\n\n${opening}[Rotate with\n${hidden}\nand wait](security/rotate.md).\n\n${line}\n`;
    const pages = { "knowledge/a.md": line, "knowledge/b.md": "Uses something else.", "knowledge/c.md": "Uses\rthis." };
    const put = (opening?: string) => r.w(Object.fromEntries(Object.entries(pages).map(([path, hidden]) => [path, page({ id: "a" }, text(hidden, opening))])));
    put();
    r.commit("2026-08-01");
    r.git(["rm", "-q", "src/keys.ts"]);
    const gone = r.commit("2026-09-01");
    put("First.\n\n");
    r.commit("2026-10-01");
    const shown = `# A\n\nFirst.\n\n[restricted page].\n\n${line}\n`;
    for (const [path, hidden] of Object.entries(pages))
      expect(await goneFiles(GIT, r.root, path, page({ id: "a" }, text(hidden, "First.\n\n")), shown), path).toEqual({ checked: true, files: [{ path: "src/keys.ts", removed: "2026-09-01", commit: gone.slice(0, 7) }], undated: false });
    // Beside each other in one paragraph, which of the two is shown can't be told: neither dates it.
    const beside = page({ id: "a" }, `# A\n\n[Rotate with\n${line}\nand wait](security/rotate.md)\n${line}\n`);
    r.w({ "knowledge/a.md": beside });
    r.commit("2026-10-02");
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", beside, `# A\n\n[restricted page]\n${line}\n`)).toEqual({ checked: true, files: [], undated: true });
  });

  it("dates no line in a page with a lone CR, a line end to commonmark.js and not to blame", async () => {
    const r = repo("kb");
    r.write({ "src/a.py": "a" });
    r.w({ "knowledge/a.md": page({ id: "a" }, "first\nold prose\n") });
    r.commit("2024-01-01");
    r.git(["rm", "-q", "src/a.py"]);
    r.commit("2024-06-01");
    const body = "intro\rUses `src/a.py` here.\nold prose\n";
    const raw = page({ id: "a" }, body);
    r.w({ "knowledge/a.md": raw });
    r.commit("2025-01-01");
    expect(await goneFiles(GIT, r.root, "knowledge/a.md", raw, body)).toEqual({ checked: true, files: [], undated: true });
  });

  it("dates a command in a code block by its line, and asks what was removed once for each HEAD, only for a page that needs it", async () => {
    const r = repo("kb");
    r.write({ "src/keys.sh": "k", "src/pay.sh": "p" });
    const block = (...lines: string[]) => `# A\n\n\`\`\`sh\n${lines.join("\n")}\n\`\`\`\n`;
    r.w({ "knowledge/a.md": page({ id: "a" }, block("sh src/keys.sh")), "knowledge/b.md": page({ id: "b" }, "# B\n\nUses `src/never.sh`.\n") });
    r.commit("2026-08-01");
    r.git(["rm", "-q", "src/keys.sh", "src/pay.sh"]);
    const gone = r.commit("2026-09-01");
    // Written after the files went: a line above the command, which redaction changes, and one below that names the other.
    const body = block("open security/rotate.md", "sh src/keys.sh", "sh src/pay.sh");
    const raw = page({ id: "a" }, body);
    r.w({ "knowledge/a.md": raw });
    r.commit("2026-10-01");
    const git = recording();
    const asked = () => git.calls.filter((c) => c.includes("--name-only")).length;
    await goneFiles(git, r.root, "knowledge/b.md", page({ id: "b" }, "# B\n\nUses `src/never.sh`.\n"), "# B\n\nUses `src/never.sh`.\n");
    expect(asked()).toBe(0);
    const found = { checked: true, files: [{ path: "src/keys.sh", removed: "2026-09-01", commit: gone.slice(0, 7) }], undated: false };
    expect(await goneFiles(git, r.root, "knowledge/a.md", raw, body)).toEqual(found);
    expect(await goneFiles(git, r.root, "knowledge/a.md", raw, body.replace("security/rotate.md", "[restricted page]"))).toEqual(found);
    expect(asked()).toBe(1);
    // A new HEAD, which took away another: asked again.
    r.w({ "knowledge/c.md": page({ id: "c" }, block("sh src/late.sh")) });
    r.write({ "src/late.sh": "l" });
    r.commit("2026-10-02");
    r.git(["rm", "-q", "src/late.sh"]);
    const late = r.commit("2026-10-03");
    expect(await goneFiles(git, r.root, "knowledge/c.md", page({ id: "c" }, block("sh src/late.sh")), block("sh src/late.sh"))).toMatchObject({ files: [{ path: "src/late.sh", commit: late.slice(0, 7) }] });
    expect(asked()).toBe(2);
  });

  it("says why it couldn't check: outside git, or a page git doesn't have", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-nogit-")));
    made.push(outside);
    expect(await goneFiles(GIT, outside, "knowledge/a.md", null, "x")).toEqual({ checked: false, why: "the served folder isn't a git checkout with commits" });
    const r = repo();
    r.w({ "knowledge/a.md": page({ id: "a" }) });
    r.commit("2026-09-01");
    expect(await goneFiles(GIT, r.root, "knowledge/new.md", null, "x")).toEqual({ checked: false, why: "git has no commit of this page" });
  });
});

describe("versionOf", () => {
  it("parses a blob as a page, a page that didn't load, or nothing", () => {
    expect(versionOf("knowledge/a.md", undefined)).toBeNull();
    expect(versionOf("knowledge/a.md", page({ id: "a" }))).toMatchObject({ id: "a" });
    expect(versionOf("knowledge/a.md", "x")).toEqual(parsePage("knowledge/a.md", "x"));
  });
});
