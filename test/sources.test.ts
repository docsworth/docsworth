import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HtmlRenderer } from "commonmark";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Parser } from "../src/core/commonmark.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { lintRepo } from "../src/core/lint.js";
import { isPage, loadRepo, parsePage, type Page } from "../src/core/repo.js";
import { parseSources, type Source } from "../src/core/schema.js";
import { KnowledgeService } from "../src/core/service.js";
import { checkSources, codeSpan, HEAD_TTL_MS, type Pin, pinLine, pinResolver, readSources, resolvePins, SourceCache } from "../src/core/sources.js";
import { parseRecord, RECORDS_BRANCH, recordPath, serializeRecord } from "../src/core/verifications.js";
import { gitBlobSha, recordVerification } from "../src/core/writes.js";
import { rewriteFrontmatter, sourcesOf, verifyPages } from "../src/core/verify-pages.js";
import { FAKE_REPO_ID, FakeGitHub } from "./fake-github.js";
import { blobSha, FakeSourceRepos } from "./fake-source-repos.js";
import { acmeOnGitHub, makeRepo, NOW, page, overHttp, readAndVerify } from "./helpers.js";

// Page sources (docs/format-spec.md, "Sources"): the files a page describes, each pinned to the
// commit it was verified against. `stale` reports a source that changed since; verify re-pins.

const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
const src = (repo: string, path: string, commit = C1): Source => ({ repo, path, commit });

describe("parseSources: the field's rules", () => {
  it("takes a list of repo, path and commit", () => {
    expect(parseSources([{ repo: "acme/payments", path: "docs/deploy.md", commit: C1 }])).toEqual({ sources: [src("acme/payments", "docs/deploy.md")] });
    expect(parseSources([{ repo: "a_b/c.d-e", path: "x", commit: "c".repeat(64) }])).toEqual({ sources: [src("a_b/c.d-e", "x", "c".repeat(64))] });
    expect(parseSources([])).toEqual({ sources: [] });
  });

  it("refuses each malformed shape, naming the entry and field", () => {
    const one = (e: unknown) => parseSources([e]);
    expect(parseSources("acme/payments")).toEqual({ problem: "`sources` must be a list of entries, each with `repo`, `path` and `commit`" });
    expect(parseSources(Array.from({ length: 21 }, (_, i) => src("acme/p", `f${i}.md`)))).toEqual({ problem: "`sources` lists more than 20 files" });
    expect(one("acme/payments")).toEqual({ problem: "`sources[0]` must be a mapping with `repo`, `path` and `commit`" });
    expect(one({ repo: "acme/p", path: "x", commit: C1, ref: "main" })).toEqual({ problem: "`sources[0]` has an unknown key `ref`" });
    for (const repo of ["acme", "acme/p/q", "-acme/p", "acme/.", "acme/..", "acme/p q", "", 7])
      expect(one({ repo, path: "x", commit: C1 })).toEqual({ problem: "`sources[0].repo` must be a repository as `owner/name`" });
    const pathRule =
      "`sources[0].path` must be a file's path from the repository's top: `/`-separated, with no empty, `.` or `..` segment, no backslash or control character, and at most 1024 characters";
    for (const path of ["/abs.md", "a//b.md", "a/./b.md", "a/../b.md", "..", "a\\b.md", "a\nb.md", "a\u2028b.md", "dir//", "/", "x".repeat(1025), "", 7])
      expect(one({ repo: "acme/p", path, commit: C1 })).toEqual({ problem: pathRule });
    // A folder is named without it: an older Docsworth refuses the whole list for one (folder-sources.test.ts).
    expect(one({ repo: "acme/p", path: "dir/", commit: C1 })).toEqual({ problem: "`sources[0].path` ends in `/`: write a folder's path without it" });
    const commitRule = "`sources[0].commit` must be a full commit id: 40 or 64 lowercase hex characters (quoted, where YAML would read it as a number)";
    for (const commit of ["abc1234", C1.toUpperCase(), `${C1}0`, 1234, null])
      expect(one({ repo: "acme/p", path: "x", commit })).toEqual({ problem: commitRule });
    expect(parseSources([src("acme/p", "x"), src("ACME/P", "x", C2)])).toEqual({ problem: "`sources[1]` names the same file as `sources[0]`" });
  });

  it("the page loads, sources and all, and a malformed field leaves it served with the problem kept", () => {
    const ok = parsePage("knowledge/a.md", page({ sources: [src("acme/payments", "docs/deploy.md")] }));
    expect(isPage(ok) && ok.sources).toEqual([src("acme/payments", "docs/deploy.md")]);
    expect(isPage(ok) && ok.unknownFields).toEqual([]);
    const bad = parsePage("knowledge/a.md", page({ sources: [{ repo: "acme/payments", path: "/x" }] }));
    expect(isPage(bad)).toBe(true);
    expect(bad).toMatchObject({ sources: [], sourcesProblem: expect.stringContaining("`sources[0].path`") });
  });
});

describe("a page of the knowledge repo is no source", () => {
  const config = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n";
  it("is refused by slug, case ignored, without the path; lint says so, and the page is still served", () => {
    const repo = makeRepo({ "knowledge/a.md": page({ sources: [src("acme/payments", "docs/x.md"), src("Acme/Knowledge", "knowledge/secret.md", C2)] }) }, { config });
    try {
      const p = repo.byId.get("a-page")!;
      expect(p).toMatchObject({ sources: [], sourcesProblem: "`sources[1]` is in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files" });
      const lint = lintRepo(repo, NOW).diagnostics.filter((d) => d.path === "knowledge/a.md");
      expect(lint).toEqual([{ severity: "error", path: "knowledge/a.md", rule: "sources", message: "`sources[1]` is in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files" }]);
      expect(JSON.stringify(lint)).not.toContain("secret");
    } finally {
      repo.cleanup();
    }
  });

  it("lint reports any other malformed field as an error, and no unknown-field warning for `sources`", () => {
    const repo = makeRepo({ "knowledge/a.md": page({ sources: [{ repo: "acme/p", path: "x", commit: "short" }] }), "knowledge/b.md": page({ id: "b", sources: [src("acme/p", "x")] }) });
    try {
      const lint = lintRepo(repo, NOW).diagnostics.filter((d) => d.path.startsWith("knowledge/a.md") || d.path.startsWith("knowledge/b.md"));
      expect(lint).toEqual([
        {
          severity: "error",
          path: "knowledge/a.md",
          rule: "sources",
          message: "`sources[0].commit` must be a full commit id: 40 or 64 lowercase hex characters (quoted, where YAML would read it as a number)",
        },
      ]);
    } finally {
      repo.cleanup();
    }
  });
});

/** Source repos, a client on them, and pages naming their files. */
function world() {
  const fake = new FakeSourceRepos();
  fake.add("acme/payments", { id: 10 });
  fake.add("acme/infra", { id: 11, defaultBranch: "trunk" });
  fake.add("acme/knowledge", { id: FAKE_REPO_ID });
  const gh = new GitHubClient("t", { fetch: fake.fetch, sleep: async () => {} });
  const pageWith = (id: string, sources: Source[], extra: Record<string, unknown> = {}) => {
    const p = parsePage(`knowledge/${id}.md`, page({ id, title: id, sources, ...extra }));
    if (!isPage(p)) throw new Error("fixture page didn't load");
    return p;
  };
  return { fake, gh, pageWith };
}

const outcomes = (r: Awaited<ReturnType<typeof checkSources>>) => Object.fromEntries(r.flatMap((p) => p.sources.map((s) => [`${p.id}:${s.path}`, s.outcome])));

describe("checkSources: one outcome per source, none read as another", () => {
  it("unchanged, a mode change alone, modified, removed and no longer a file", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "docs/a.md": "A", "docs/b.md": "B", "docs/c.md": "C", "docs/d.md": "D", "docs/e.md": "E", "docs/f.md": "F", "bin/run": "R" });
    const head = fake.commit("acme/payments", { "docs/a.md": "A", "docs/b.md": "B2", "docs/d.md/x": "now a dir", "docs/e.md": { symlink: "a.md" }, "docs/f.md": { gitlink: C2 }, "bin/run": { executable: "R" } });
    const p = pageWith("p", ["docs/a.md", "docs/b.md", "docs/c.md", "docs/d.md", "docs/e.md", "docs/f.md", "bin/run"].map((f) => src("acme/payments", f, old)));
    const links = { compare_url: `https://github.com/acme/payments/compare/${old}..${head}`, head };
    expect(outcomes(await checkSources([p], gh))).toEqual({
      "p:docs/a.md": { state: "unchanged" },
      "p:bin/run": { state: "unchanged" },
      "p:docs/b.md": { state: "changed", change: "modified", ...links, file_url: `https://github.com/acme/payments/blob/${head}/docs/b.md` },
      "p:docs/c.md": { state: "changed", change: "removed", ...links, file_url: null },
      "p:docs/d.md": { state: "changed", change: "not a file", ...links, file_url: null },
      "p:docs/e.md": { state: "changed", change: "not a file", ...links, file_url: null },
      "p:docs/f.md": { state: "changed", change: "not a file", ...links, file_url: null },
    });
    // The path is matched against tree entries, never put in a URL, and no tree is recursive.
    expect(fake.requests.every((r) => !r.includes("docs/") && !r.includes("recursive"))).toBe(true);
  });

  it("reads the default branch, whatever it's called, and encodes the file link per segment", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/infra", { "a b/c#d%e?.md": "1" });
    const head = fake.commit("acme/infra", { "a b/c#d%e?.md": "2" });
    fake.commit("acme/infra", { "a b/c#d%e?.md": "3" }, "main"); // not the default: never read
    const r = await checkSources([pageWith("p", [src("acme/infra", "a b/c#d%e?.md", old)])], gh);
    expect(r[0]!.sources[0]!.outcome).toMatchObject({ state: "changed", change: "modified", head, file_url: `https://github.com/acme/infra/blob/${head}/a%20b/c%23d%25e%3F.md` });
  });

  it("unchecked, never changed or unchanged, where it can't read the pinned side", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "docs/a.md": "A", "docs/link.md": { symlink: "a.md" }, "docs/sub": { gitlink: C2 } });
    fake.commit("acme/payments", { "docs/a.md": "A2" });
    const p = pageWith("p", [
      src("acme/gone", "x.md"),
      src("acme/payments", "docs/a.md", C2), // a commit the repo doesn't have
      src("acme/payments", "docs/missing.md", old),
      src("acme/payments", "docs/link.md", old),
      src("acme/payments", "docs/sub", old),
    ]);
    expect(outcomes(await checkSources([p], gh))).toEqual({
      "p:x.md": { state: "unchecked", reason: "GitHub doesn't show this repository to your token: it doesn't exist, or the token can't read it" },
      "p:docs/a.md": { state: "unchecked", reason: "the pinned commit isn't in the repository" },
      "p:docs/missing.md": { state: "unchecked", reason: "the file isn't at the pinned commit" },
      "p:docs/link.md": { state: "unchecked", reason: "it isn't a regular file or a folder at the pinned commit (a symbolic link or submodule)" },
      "p:docs/sub": { state: "unchecked", reason: "it isn't a regular file or a folder at the pinned commit (a symbolic link or submodule)" },
    });
  });

  it("unchecked on a truncated tree, on GitHub not answering, and once the request budget is spent", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "big/a.md": "A", "docs/b.md": "B" });
    fake.commit("acme/payments", { "big/a.md": "A2", "docs/b.md": "B2" });
    fake.truncated.add(fake.treeAt("acme/payments", old, "big"));
    const r1 = await checkSources([pageWith("p", [src("acme/payments", "big/a.md", old)])], gh);
    expect(r1[0]!.sources[0]!.outcome).toEqual({ state: "unchecked", reason: "a directory on its path is too big for GitHub to list" });

    fake.fail = (_m, path) => (path.includes("/git/trees/") ? { status: 502, json: { message: "Bad Gateway" } } : null);
    const r2 = await checkSources([pageWith("p", [src("acme/payments", "docs/b.md", old)])], gh);
    expect(r2[0]!.sources[0]!.outcome).toEqual({ state: "unchecked", reason: "GitHub didn't answer (a rate limit, a server error or the network)" });
    fake.fail = (_m, path) => (path.includes("/git/commits/") ? { status: 403, json: { message: "API rate limit exceeded" }, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "99999999999" } } : null);
    const r3 = await checkSources([pageWith("p", [src("acme/payments", "docs/b.md", old)])], gh);
    expect(r3[0]!.sources[0]!.outcome).toEqual({ state: "unchecked", reason: "GitHub didn't answer (a rate limit, a server error or the network)" });

    fake.fail = null;
    const before = fake.requests.length;
    const r4 = await checkSources([pageWith("p", [src("acme/payments", "docs/b.md", old), src("acme/payments", "big/a.md", old)])], gh, { budget: 3 });
    expect(fake.requests.length - before).toBe(3);
    expect(r4[0]!.sources.map((s) => s.outcome)).toContainEqual({ state: "unchecked", reason: "the request budget for this run (3) is spent" });
  });

  it("counts every HTTP attempt against the budget, retries included", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "a.md": "A" });
    fake.fail = () => ({ status: 502, json: { message: "Bad Gateway" } }); // retried by the client
    const r = await checkSources([pageWith("p", [src("acme/payments", "a.md", old)])], gh, { budget: 2 });
    expect(fake.requests).toHaveLength(2);
    expect(r[0]!.sources[0]!.outcome).toEqual({ state: "unchecked", reason: "the request budget for this run (2) is spent" });
  });

  it("walks the head's trees only for a pin that's there: files missing at theirs leave the budget to the others", async () => {
    const { fake, gh, pageWith } = world();
    const names = Array.from({ length: 19 }, (_, i) => `d${i}/deep/er/new.md`);
    const old = fake.commit("acme/payments", { "a.md": "A" });
    fake.commit("acme/payments", { "a.md": "A2", ...Object.fromEntries(names.map((n, i) => [n, String(i)])) });
    const r = await checkSources([pageWith("p", [...names, "a.md"].map((f) => src("acme/payments", f, old)))], gh, { budget: 8 });
    expect(r[0]!.sources.map((s) => (s.outcome.state === "unchecked" ? s.outcome.reason : s.outcome.state))).toEqual([...names.map(() => "the file isn't at the pinned commit"), "changed"]);
    // The repository, its head, and a commit and its top tree at each end.
    expect(fake.requests).toHaveLength(6);
  });

  it("shares calls: one repo and head lookup per repo, and each commit and tree once", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "docs/a.md": "A", "docs/b.md": "B" });
    fake.commit("acme/payments", { "docs/a.md": "A", "docs/b.md": "B", "README.md": "new" });
    await checkSources([pageWith("p", [src("acme/payments", "docs/a.md", old)]), pageWith("q", [src("acme/payments", "docs/b.md", old)])], gh);
    // The repo and its head, two commits, the two roots, and docs/, the same tree at both.
    expect(fake.requests).toHaveLength(2 + 2 + 3);
  });

  it("refuses the knowledge repo's pages by id, under another name, without reading its files", async () => {
    const { fake, gh, pageWith } = world();
    fake.rename("acme/old-name", "acme/knowledge");
    fake.commit("acme/knowledge", { "knowledge/secret.md": "S" });
    const r = await checkSources([pageWith("p", [src("acme/old-name", "knowledge/secret.md")])], gh, { knowledgeRepo: "acme/knowledge" });
    expect(r[0]!.sources[0]!.outcome).toEqual({ state: "unchecked", reason: "it's in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files" });
    expect(fake.requests.some((q) => q.includes("/git/"))).toBe(false);
  });

  it("reports a page whose field is malformed, as unchecked with its problem, and leaves out pages without sources", async () => {
    const { gh, pageWith } = world();
    const bad = parsePage("knowledge/bad.md", page({ id: "bad", sources: "acme/payments" })) as Page;
    const r = await checkSources([bad, pageWith("none", [])], gh);
    expect(r).toEqual([{ id: "bad", title: "A page", path: "knowledge/bad.md", owner_team: "platform", problem: "`sources` must be a list of entries, each with `repo`, `path` and `commit`", sources: [] }]);
  });
});

describe("checkSources with texts: a changed file's two texts, or why they can't be shown", () => {
  const texts = (r: Awaited<ReturnType<typeof checkSources>>) => Object.fromEntries(r.flatMap((p) => p.sources.map((s) => [s.path, s.text])));
  const BIG = 256 * 1024;

  it("gives both texts of a modified file, and none of one that's unchanged, gone or no longer a file", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "a.md": "A", "b.md": "one\ntwo\n", "c.md": "C", "d.md": "D" });
    fake.commit("acme/payments", { "a.md": "A", "b.md": "one\n2\n", "d.md": { symlink: "a.md" } });
    const p = pageWith("p", ["a.md", "b.md", "c.md", "d.md"].map((f) => src("acme/payments", f, old)));
    expect(texts(await checkSources([p], gh, { texts: true }))).toEqual({ "a.md": undefined, "b.md": { before: "one\ntwo\n", after: "one\n2\n" }, "c.md": undefined, "d.md": undefined });
    // Asked for by blob id, never by the file's name.
    expect(fake.requests.filter((r) => r.includes("/git/blobs/"))).toHaveLength(2);
    expect(fake.requests.every((r) => !r.includes(".md"))).toBe(true);
  });

  it("reads no file's text unless it's asked to: the same requests as before, and no text in the report", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "b.md": "B" });
    fake.commit("acme/payments", { "b.md": "B2" });
    const [r] = await checkSources([pageWith("p", [src("acme/payments", "b.md", old)])], gh);
    expect(r!.sources[0]).not.toHaveProperty("text");
    expect(fake.requests.some((q) => q.includes("/git/blobs/"))).toBe(false);
  });

  it.each([
    ["too big before", `${"x".repeat(BIG)}y`, "small", "the file is over 256 KB"],
    ["too big after", "small", `${"x".repeat(BIG)}y`, "the file is over 256 KB"],
    ["binary", "PNG\0before", "PNG\0after", "the file isn't UTF-8 text"],
    ["binary on one side", "text", "PNG\0after", "the file isn't UTF-8 text"],
    // Each byte reads as the same U+FFFD, so the two texts would look alike: an edit, called line endings.
    ["another encoding", { bytes: Buffer.from("caf\u00e9\n", "latin1") }, { bytes: Buffer.from("caf\u00e8\n", "latin1") }, "the file isn't UTF-8 text"],
    ["another encoding since", "cafe\n", { bytes: Buffer.from("caf\u00e8\n", "latin1") }, "the file isn't UTF-8 text"],
    ["line endings alone", "one\r\ntwo\r\n", "one\ntwo\n", "only its line endings changed"],
  ])("says why it can't show a file: %s", async (_what, before, after, why) => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "b.md": before });
    fake.commit("acme/payments", { "b.md": after });
    const [r] = await checkSources([pageWith("p", [src("acme/payments", "b.md", old)])], gh, { texts: true });
    expect(r!.sources[0]).toMatchObject({ outcome: { state: "changed" }, text: { why } });
  });

  it("shows a file of exactly 256 KB, and line endings that changed with the text as the text alone", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "big.md": "x".repeat(BIG), "crlf.md": "one\r\ntwo\r\n" });
    fake.commit("acme/payments", { "big.md": "y".repeat(BIG), "crlf.md": "one\n2\n" });
    const r = texts(await checkSources([pageWith("p", [src("acme/payments", "big.md", old), src("acme/payments", "crlf.md", old)])], gh, { texts: true }));
    expect(r["big.md"]).toEqual({ before: "x".repeat(BIG), after: "y".repeat(BIG) });
    expect(r["crlf.md"]).toEqual({ before: "one\ntwo\n", after: "one\n2\n" });
  });

  it("still says a file changed when GitHub won't give its text", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "b.md": "B" });
    fake.commit("acme/payments", { "b.md": "B2" });
    const page = pageWith("p", [src("acme/payments", "b.md", old)]);
    for (const [status, why] of [[500, "GitHub didn't answer (a rate limit, a server error or the network)"], [404, "GitHub didn't give the file's text"], [403, "GitHub didn't give the file's text"]] as const) {
      fake.fail = (_m, path) => (path.includes("/git/blobs/") ? { status, json: { message: "no" } } : null);
      const [r] = await checkSources([page], gh, { texts: true });
      expect(r!.sources[0], String(status)).toMatchObject({ outcome: { state: "changed" }, text: { why } });
    }
  });

  it("says what changed first: texts get only the requests that leaves", async () => {
    const { fake, gh, pageWith } = world();
    const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`d${i}/f.md`, `${i}`]));
    const old = fake.commit("acme/payments", files);
    fake.commit("acme/payments", Object.fromEntries(Object.keys(files).map((f) => [f, "new"])));
    const page = pageWith("p", Object.keys(files).map((f) => src("acme/payments", f, old)));
    await checkSources([page], gh);
    const needed = fake.requests.length;
    const [r] = await checkSources([page], gh, { texts: true, budget: needed + 2 });
    expect(r!.sources.map((s) => s.outcome.state)).toEqual(Array(6).fill("changed"));
    const said = r!.sources.map((s) => (s.text && "why" in s.text ? s.text.why : "shown"));
    expect(said.filter((w) => w !== "shown").every((w) => w === `the request budget for this run (${needed + 2}) is spent`)).toBe(true);
    expect(said).not.toEqual(Array(6).fill("shown"));
  });

  it("keeps no file's text for the next run, only what it kept before", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "b.md": "B" });
    fake.commit("acme/payments", { "b.md": "B2" });
    const page = pageWith("p", [src("acme/payments", "b.md", old)]);
    const cache = new SourceCache();
    await checkSources([page], gh, { texts: true, cache });
    const n = fake.requests.length;
    await checkSources([page], gh, { texts: true, cache });
    expect(fake.requests.slice(n).map((q) => q.replace(/[0-9a-f]{40}/, "<id>"))).toEqual(["GET /repos/acme/payments/git/blobs/<id>", "GET /repos/acme/payments/git/blobs/<id>"]);
  });

  it("reads nothing of a repository the person can't read", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "b.md": "B" });
    fake.commit("acme/payments", { "b.md": "B2" });
    const [r] = await checkSources([pageWith("p", [src("acme/payments", "b.md", old)])], gh, { texts: true, canRead: async () => "you can't read it" });
    expect(r!.sources[0]).toMatchObject({ outcome: { state: "unchecked", reason: "you can't read it" } });
    expect(r!.sources[0]).not.toHaveProperty("text");
    expect(fake.requests).toEqual([]);
  });
});

describe("readSources: what stale, drafts and the digest say wasn't checked", () => {
  it("escapes what a page's own field puts in a line for a terminal", async () => {
    const repo = makeRepo({ "knowledge/bad.md": page({ id: "bad", sources: [{ ...src("acme/infra", "a.md"), "\u001b[2J": "x" }] }) });
    try {
      // The token is never sent: a malformed field names nothing to read.
      const { reports, notes } = await readSources(repo, repo.pages, { env: { GITHUB_TOKEN: "tok" } });
      expect(reports.map((r) => r.id)).toEqual(["bad"]);
      expect(notes).toEqual(["docsworth: 1 source not checked:", "docsworth:   1 `sources` isn't valid (knowledge/bad.md): `sources[0]` has an unknown key `\\x1b[2J`"]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("checkSources for the web app: confirmed, and reads kept per caller", () => {
  it("says a source is confirmed only once its repo resolved, with a knowledge repo given, and none of that one's pages", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "docs/a.md": "A" });
    fake.rename("acme/old-name", "acme/knowledge");
    const p = pageWith("p", [src("acme/payments", "docs/a.md", old), src("acme/old-name", "knowledge/secret.md"), src("acme/nowhere", "x.md")]);
    const confirmed = (r: Awaited<ReturnType<typeof checkSources>>) => r[0]!.sources.map((s) => [s.repo, s.confirmed]);
    expect(confirmed(await checkSources([p], gh, { knowledgeRepo: "acme/knowledge" }))).toEqual([
      ["acme/payments", true],
      ["acme/old-name", false],
      ["acme/nowhere", false],
    ]);
    // With no knowledge repo to compare against, nothing is confirmed: the gate fails closed.
    expect(confirmed(await checkSources([p], gh))).toEqual([
      ["acme/payments", false],
      ["acme/old-name", false],
      ["acme/nowhere", false],
    ]);
  });

  it("keeps commits and trees with no expiry, a repo and its head for HEAD_TTL_MS, and no failure", async () => {
    const { fake, gh, pageWith } = world();
    const old = fake.commit("acme/payments", { "docs/a.md": "A" });
    fake.commit("acme/payments", { "docs/a.md": "A2" });
    let now = 0;
    const cache = new SourceCache(() => now);
    const p = pageWith("p", [src("acme/payments", "docs/a.md", old)]);
    const opts = { knowledgeRepo: "acme/knowledge", cache };
    const first = await checkSources([p], gh, opts);
    const asked = fake.requests.length;
    expect(await checkSources([p], gh, opts)).toEqual(first);
    expect(fake.requests).toHaveLength(asked);
    // Past the TTL: the repos and the head again, never a commit or tree.
    now = HEAD_TTL_MS;
    await checkSources([p], gh, opts);
    const again = fake.requests.slice(asked);
    expect(again.length).toBeGreaterThan(0);
    expect(again.some((q) => q.includes("/git/ref/"))).toBe(true);
    expect(again.some((q) => /\/git\/(commits|trees)\//.test(q))).toBe(false);
    // A read that failed is asked again next time.
    const n = fake.requests.length;
    fake.fail = (_m, path) => (path.includes("acme/infra") ? { status: 502, json: {} } : null);
    const q = pageWith("q", [src("acme/infra", "a.md")]);
    await checkSources([q], gh, opts);
    fake.fail = null;
    await checkSources([q], gh, opts);
    expect(fake.requests.slice(n).filter((r) => r.startsWith("GET /repos/acme/infra ") || r === "GET /repos/acme/infra").length).toBeGreaterThanOrEqual(2);
  });
});

describe("resolvePins: what verify may pin, and why the rest stays", () => {
  it("pins a regular file to its repo's head; leaves removed, non-file and unreadable ones, with the repo confirmed", async () => {
    const { fake, gh } = world();
    const old = fake.commit("acme/payments", { "a.md": "A", "b.md": "B", "c.md": "C" });
    const head = fake.commit("acme/payments", { "a.md": "A2", "c.md/x": "dir" });
    const r = await resolvePins([src("acme/payments", "a.md", old), src("acme/payments", "b.md", old), src("acme/payments", "c.md", old), src("acme/gone", "d.md")], gh, { knowledgeRepo: "acme/knowledge" });
    expect(r.pins).toEqual([{ repo: "acme/payments", path: "a.md", from: old, to: head, change: { state: "changed", compare_url: `https://github.com/acme/payments/compare/${old}..${head}` } }]);
    expect(r.left).toEqual([
      { repo: "acme/payments", path: "b.md", from: old, reason: "the file is gone from the default branch: remove or replace this source", confirmed: true },
      { repo: "acme/payments", path: "c.md", from: old, reason: "it isn't a regular file on the default branch: remove or replace this source", confirmed: true },
      { repo: "acme/gone", path: "d.md", from: C1, reason: "a source whose repository couldn't be confirmed", confirmed: false },
    ]);
  });

  it("says whether each file changed between its pin and the head, with the change's link, or why it couldn't tell: moving the pin ends stale's report", async () => {
    const { fake, gh } = world();
    const old = fake.commit("acme/payments", { "a.md": "A", "docs/b.md": "B" });
    const head = fake.commit("acme/payments", { "a.md": "A2", "docs/b.md": "B", "new.md": "N" });
    const r = await resolvePins([src("acme/payments", "a.md", old), src("acme/payments", "docs/b.md", old), src("acme/payments", "new.md", old), src("acme/payments", "docs/b.md", C1)], gh);
    const to = { repo: "acme/payments", to: head };
    expect(r.pins).toEqual([
      { ...to, path: "a.md", from: old, change: { state: "changed", compare_url: `https://github.com/acme/payments/compare/${old}..${head}` } },
      { ...to, path: "docs/b.md", from: old, change: { state: "unchanged" } },
      // Pinned before the file existed, and to a commit the repo doesn't have: the pin still moves.
      { ...to, path: "new.md", from: old, change: { state: "unchecked", reason: "the file isn't at the pinned commit" } },
      { ...to, path: "docs/b.md", from: C1, change: { state: "unchecked", reason: "the pinned commit isn't in the repository" } },
    ]);
    expect(r.left).toEqual([]);
  });

  it("verify's line for each pin it moved says what it knows of the file", () => {
    const moved = (change?: Pin["change"]) => pinLine({ page: "knowledge/t.md", repo: "acme/p", path: "a.md", from: C1, to: C2, ...(change ? { change } : {}) });
    expect(moved({ state: "changed", compare_url: `https://github.com/acme/p/compare/${C1}..${C2}` })).toBe(
      `pin   knowledge/t.md: acme/p/a.md aaaaaaa -> bbbbbbb, and the file changed: check the page against https://github.com/acme/p/compare/${C1}..${C2}`,
    );
    expect(moved({ state: "unchanged" })).toBe("pin   knowledge/t.md: acme/p/a.md aaaaaaa -> bbbbbbb (the file is unchanged)");
    expect(moved({ state: "unchecked", reason: "the pinned commit isn't in the repository" })).toBe(
      "pin   knowledge/t.md: acme/p/a.md aaaaaaa -> bbbbbbb (couldn't tell whether the file changed: the pinned commit isn't in the repository)",
    );
    expect(moved()).toBe("pin   knowledge/t.md: acme/p/a.md aaaaaaa -> bbbbbbb");
  });

  it("one resolver for a whole verify run: pages naming the same file share its reads, and one budget", async () => {
    const { fake, gh } = world();
    const old = fake.commit("acme/payments", { "a.md": "A", "b.md": "B" });
    fake.commit("acme/payments", { "a.md": "A2", "b.md": "B2" });
    const resolve = pinResolver(gh, { budget: 4 });
    const first = await resolve([src("acme/payments", "a.md", old)]);
    expect(first.pins).toHaveLength(1);
    expect(fake.requests).toHaveLength(4); // the repo, its head, the head commit and its root tree
    expect((await resolve([src("acme/payments", "a.md", old)])).pins).toHaveLength(1);
    expect(fake.requests).toHaveLength(4);
    fake.add("acme/other", { id: 12 });
    fake.commit("acme/other", { "c.md": "C" });
    expect((await resolve([src("acme/other", "c.md", old)])).left).toEqual([
      { repo: "acme/other", path: "c.md", from: old, confirmed: false, reason: "a source whose repository couldn't be confirmed" },
    ]);
    expect(fake.requests).toHaveLength(4);
  });

  it("refuses the knowledge repo's pages by name, case ignored, before asking GitHub anything", async () => {
    const { fake, gh } = world();
    fake.fail = () => ({ status: 500, json: {} });
    const r = await resolvePins([src("ACME/Knowledge", "knowledge/secret.md")], gh, { knowledgeRepo: "acme/knowledge" });
    expect(r.left).toEqual([{ repo: "ACME/Knowledge", path: "knowledge/secret.md", from: C1, confirmed: false, reason: "it's in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files" }]);
    expect(fake.requests).toEqual([]);
  });

  it("confirms nothing, and pins nothing, without both ids: a renamed alias of the knowledge repo, a failed lookup, a spent budget", async () => {
    const { fake, gh } = world();
    fake.rename("acme/old-name", "acme/knowledge");
    fake.commit("acme/knowledge", { "knowledge/secret.md": "S" });
    const alias = [src("acme/old-name", "knowledge/secret.md")];
    const unconfirmed = { repo: "acme/old-name", path: "knowledge/secret.md", from: C1, confirmed: false };
    expect((await resolvePins(alias, gh, { knowledgeRepo: "acme/knowledge" })).left).toEqual([{ ...unconfirmed, reason: "it's in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files" }]);
    fake.fail = (_m, path) => (path === "/repos/acme/old-name" ? { status: 500, json: {} } : null);
    expect((await resolvePins(alias, gh, { knowledgeRepo: "acme/knowledge" })).left).toEqual([{ ...unconfirmed, reason: "a source whose repository couldn't be confirmed" }]);
    fake.fail = (_m, path) => (path === "/repos/acme/knowledge" ? { status: 500, json: {} } : null);
    const old = fake.commit("acme/payments", { "a.md": "A" });
    fake.commit("acme/payments", { "a.md": "A2" });
    expect(await resolvePins([src("acme/payments", "a.md", old)], gh, { knowledgeRepo: "acme/knowledge" })).toEqual({
      pins: [],
      left: [{ repo: "acme/payments", path: "a.md", from: old, confirmed: false, reason: "a source whose repository couldn't be confirmed" }],
    });
    fake.fail = null;
    expect((await resolvePins(alias, gh, { knowledgeRepo: "acme/knowledge", budget: 1 })).left).toEqual([{ ...unconfirmed, reason: "a source whose repository couldn't be confirmed" }]);
  });
});

const FM = (sources: string, extra = "") =>
  `---\ntitle: T\nid: t\ntype: guide\nstatus: draft\nowner_team: platform\nlast_verified: 2026-01-01\nreview_every: 90d\n${sources}${extra}---\n# T\n`;
const pin = (path: string, from = C1, to = C2): Pin => ({ repo: "acme/p", path, from, to });

describe("rewriteFrontmatter: the values and the pins, written where YAML has them", () => {
  const block = `sources:\n  - repo: acme/p # the service\n    path: a.md\n    commit: ${C1}\n  - repo: acme/p\n    path: b.md\n    commit: "${C1}"\n`;

  it("moves only what it was given, keeping comments, quotes and order", () => {
    const r = rewriteFrontmatter(FM(block), { last_verified: "2026-11-02" }, [pin("a.md"), pin("b.md")]);
    expect(r).toEqual({ text: FM(block.replace(`commit: ${C1}`, `commit: ${C2}`).replace(`"${C1}"`, `"${C2}"`)).replace("2026-01-01", "2026-11-02"), moved: [pin("a.md"), pin("b.md")], left: [] });
  });

  it("writes a pin only where repo, path and the commit it was read at still match", () => {
    const moved = block.replace(`commit: "${C1}"`, `commit: "${"d".repeat(40)}"`); // b.md re-pinned since it was read
    const r = rewriteFrontmatter(FM(moved), { last_verified: "2026-11-02" }, [pin("b.md"), pin("gone.md")]);
    expect(r).toEqual({
      text: FM(moved).replace("2026-01-01", "2026-11-02"),
      moved: [],
      left: [
        { pin: pin("b.md"), reason: "the source changed since it was read: verify again" },
        { pin: pin("gone.md"), reason: "the source changed since it was read: verify again" },
      ],
    });
    // Reordered entries still match by repo and path.
    const swapped = `sources:\n  - repo: acme/p\n    path: b.md\n    commit: ${C1}\n  - repo: acme/p\n    path: a.md\n    commit: ${C1}\n`;
    expect(rewriteFrontmatter(FM(swapped), {}, [pin("a.md")])).toMatchObject({ text: FM(swapped.replace(`a.md\n    commit: ${C1}`, `a.md\n    commit: ${C2}`)), moved: [pin("a.md")] });
  });

  it("writes a quoted key's value, and quotes a pin YAML would read as a number", () => {
    const quoted = FM("").replace("last_verified: 2026-01-01", '"last_verified": 2026-01-01');
    expect(rewriteFrontmatter(quoted, { last_verified: "2026-11-02" }, [])).toEqual({ text: quoted.replace("2026-01-01", "2026-11-02"), moved: [], left: [] });
    const digits = "1".repeat(40);
    const r = rewriteFrontmatter(FM(block), {}, [pin("a.md", C1, digits)]);
    expect("text" in r && r.text).toContain(`commit: "${digits}"`);
  });

  it("leaves every pin, and still writes the values, where `sources` can't be rewritten in place", () => {
    for (const sources of [`sources: [{repo: acme/p, path: a.md, commit: ${C1}}]\n`, `x: &c ${C1}\nsources:\n  - repo: acme/p\n    path: a.md\n    commit: *c\n`]) {
      const r = rewriteFrontmatter(FM(sources), { last_verified: "2026-11-02" }, [pin("a.md")]);
      expect(r).toEqual({ text: FM(sources).replace("2026-01-01", "2026-11-02"), moved: [], left: [{ pin: pin("a.md"), reason: "`sources` can't be rewritten in place: re-pin it by hand" }] });
    }
  });

  it("leaves a pin, and writes the values, where moving it would change another key (an anchored commit)", () => {
    const anchored = `sources:\n  - repo: acme/p\n    path: a.md\n    commit: &k ${C1}\nalso: *k\n`;
    expect(rewriteFrontmatter(FM(anchored), { last_verified: "2026-11-02" }, [pin("a.md")])).toEqual({
      text: FM(anchored).replace("2026-01-01", "2026-11-02"),
      moved: [],
      left: [{ pin: pin("a.md"), reason: "`sources` can't be rewritten in place: re-pin it by hand" }],
    });
  });

  it("refuses, with the reason, frontmatter whose values it can't write", () => {
    expect(rewriteFrontmatter("---\n{title: T, last_verified: 2026-01-01}\n---\n", { last_verified: "2026-11-02" }, [])).toEqual({ reason: "its frontmatter is a flow mapping (`{…}`); verify edits a block mapping only" });
    expect(rewriteFrontmatter(FM("").replace("title: T\n", "x: &d 2026-01-01\ntitle: T\n").replace("last_verified: 2026-01-01", "last_verified: *d"), { last_verified: "2026-11-02" }, [])).toEqual({
      reason: "its `last_verified` isn't a plain value verify can write over: set it by hand",
    });
    expect(rewriteFrontmatter(FM("", "last_verified: 2026-02-02\n"), { last_verified: "2026-11-02" }, [])).toMatchObject({ reason: expect.stringContaining("its frontmatter doesn't parse") });
  });
});

describe("docsworth verify: pins move with the date", () => {
  it("writes the pins it's given, reports those it left, and lists each page's sources", () => {
    const repo = makeRepo({ "knowledge/t.md": FM(`sources:\n  - repo: acme/p\n    path: a.md\n    commit: ${C1}\n  - repo: acme/p\n    path: b.md\n    commit: ${C1}\n`) });
    try {
      expect(sourcesOf(repo.root, [join(repo.root, "knowledge")])).toEqual([{ path: "knowledge/t.md", sources: [src("acme/p", "a.md"), src("acme/p", "b.md")] }]);
      // A deprecated page isn't verified, so its sources aren't read: they'd spend the run's budget.
      writeFileSync(join(repo.root, "knowledge/old.md"), FM(`sources:\n  - repo: acme/p\n    path: z.md\n    commit: ${C1}\n`).replace("id: t", "id: old").replace("status: draft", "status: deprecated"));
      expect(sourcesOf(repo.root, [join(repo.root, "knowledge")]).map((x) => x.path)).toEqual(["knowledge/t.md"]);
      const left = { repo: "acme/p", path: "b.md", from: C1, reason: "the file is gone from the default branch: remove or replace this source" };
      const r = verifyPages(repo.root, [join(repo.root, "knowledge/t.md")], { now: NOW, pins: new Map([["knowledge/t.md", { pins: [pin("a.md")], left: [left] }]]) });
      expect(r.verified).toEqual(["knowledge/t.md"]);
      expect(r.sources).toEqual({ moved: [{ page: "knowledge/t.md", ...pin("a.md") }], left: [{ page: "knowledge/t.md", ...left }] });
      const text = readFileSync(join(repo.root, "knowledge/t.md"), "utf8");
      expect(text).toContain(`path: a.md\n    commit: ${C2}`);
      expect(text).toContain(`path: b.md\n    commit: ${C1}`);
      expect(text).toContain("status: canonical\n");
    } finally {
      repo.cleanup();
    }
  });
});

describe("codeSpan: a path in a PR body stays literal", () => {
  const rendered = (md: string) => new HtmlRenderer({ safe: true }).render(new Parser().parse(md));
  it.each(["plain.md", "`lead.md", "trail.md`", "`@some-user [link](https:example.org/pixel)", "![x](https://e.org/p.png)", " spaced ", "a``b```c", "<b>x</b>"])("%j", (path) => {
    const html = rendered(`Re-pinned ${codeSpan(path)}.`);
    expect(html).not.toMatch(/<a |<img |<b>/);
    const code = /<code>([\s\S]*)<\/code>/.exec(html)?.[1];
    const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    expect(decode(code ?? "")).toBe(path);
  });
});

describe("MCP verify: re-pins in its record, on the page as the caller may see it", () => {
  let acme: ReturnType<typeof acmeOnGitHub>;
  let gh: FakeGitHub;
  let fake: FakeSourceRepos;
  let old: string;
  let head: string;
  const PAGE = "knowledge/runbooks/scale-k8s-cluster.md";
  const withSources = (text: string, sources: string) => text.replace("review_every:", `${sources}review_every:`);
  beforeEach(() => {
    acme = acmeOnGitHub();
    fake = new FakeSourceRepos();
    fake.add("acme/infra", { id: 11 });
    fake.add("acme/old-name", { id: FAKE_REPO_ID }); // an old name of the knowledge repo: GitHub redirects
    old = fake.commit("acme/infra", { "docs/scale.md": "v1", "docs/gone.md": "g" });
    head = fake.commit("acme/infra", { "docs/scale.md": "v2" });
    fake.commit("acme/old-name", { "knowledge/policies/secret.md": "s" });
    const file = join(acme.root, PAGE);
    const sources = `sources:\n  - repo: acme/infra\n    path: docs/scale.md\n    commit: ${old}\n  - repo: acme/infra\n    path: docs/gone.md\n    commit: ${old}\n  - repo: acme/old-name\n    path: "knowledge/\`@sam [x](https:e.org/p)"\n    commit: ${C1}\n`;
    writeFileSync(file, withSources(readFileSync(file, "utf8"), sources));
    gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
    gh.sources = fake;
  });
  afterEach(() => {
    acme.cleanup();
    expect(gh.violations).toEqual([]);
  });
  /** The page's record on the records branch, as readers parse it. */
  const record = () => parseRecord(Buffer.from(gh.file(recordPath("rb-scale-cluster"), RECORDS_BRANCH) ?? "", "utf8"));
  const service = () => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} })), () => NOW);

  it("moves the pin it can confirm, and names no repo or path it couldn't confirm", async () => {
    const r = await readAndVerify(service(), "rb-scale-cluster");
    expect(r.sources).toEqual({
      repinned: [{ repo: "acme/infra", path: "docs/scale.md", from: old, to: head, change: { state: "changed", compare_url: `https://github.com/acme/infra/compare/${old}..${head}` } }],
      left: [
        { repo: "acme/infra", path: "docs/gone.md", reason: "the file is gone from the default branch: remove or replace this source" },
        { reason: "it's in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files" },
      ],
    });
    // The record carries the one pin it moved, from the commit the page's file names.
    expect(record()?.sources).toEqual([{ repo: "acme/infra", path: "docs/scale.md", from: old, to: head }]);
    expect(gh.pulls).toEqual([]);
    const written = gh.file(recordPath("rb-scale-cluster"), RECORDS_BRANCH)!;
    for (const text of [JSON.stringify(r), written]) {
      expect(text).not.toContain("old-name");
      expect(text).not.toContain("e.org");
    }
  });

  it("says a file is unchanged, and when whether it changed couldn't be read", async () => {
    const same = fake.commit("acme/infra", { "docs/scale.md": "v1" });
    const r = await readAndVerify(service(), "rb-scale-cluster");
    expect(r.sources?.repinned).toEqual([{ repo: "acme/infra", path: "docs/scale.md", from: old, to: same, change: { state: "unchanged" } }]);

    // The pinned side unreadable: the pin still moves, and the answer says why the change is unknown.
    fake.fail = (_m, path) => (path === `/repos/acme/infra/git/commits/${old}` ? { status: 500, json: {} } : null);
    const unread = await readAndVerify(service(), "rb-scale-cluster");
    expect(unread.sources?.repinned).toEqual([
      { repo: "acme/infra", path: "docs/scale.md", from: old, to: same, change: { state: "unchecked", reason: "GitHub didn't answer (a rate limit, a server error or the network)" } },
    ]);
    expect(record()?.sources).toEqual([{ repo: "acme/infra", path: "docs/scale.md", from: old, to: same }]);
  });

  it("a second verify moves the pin on from where the first left it, and keeps it where it can't (Codex finding 1)", async () => {
    const s = service();
    await readAndVerify(s, "rb-scale-cluster");
    // The default branch's file still names `old`: only the record moved the pin.
    expect(gh.file(PAGE)).toContain(`commit: ${old}`);
    const next = fake.commit("acme/infra", { "docs/scale.md": "v3" });
    const second = await readAndVerify(s, "rb-scale-cluster");
    // Its answer says what it moved: from the pin in effect, the first record's.
    expect(second.sources?.repinned).toEqual([{ repo: "acme/infra", path: "docs/scale.md", from: head, to: next, change: { state: "changed", compare_url: `https://github.com/acme/infra/compare/${head}..${next}` } }]);
    // Its record says it from the commit the file names, which a reader can match.
    expect(record()?.sources).toEqual([{ repo: "acme/infra", path: "docs/scale.md", from: old, to: next }]);

    // A third that can't read the source's repository moves nothing, and keeps the second's pin.
    fake.fail = (_m, path) => (path.startsWith("/repos/acme/infra") ? { status: 500, json: {} } : null);
    const third = await readAndVerify(s, "rb-scale-cluster");
    expect(third.sources?.repinned).toEqual([]);
    // A left source whose repository wasn't confirmed shows no repository or path.
    expect(third.sources?.left).toContainEqual({ reason: "a source whose repository couldn't be confirmed" });
    expect(JSON.stringify(third.sources)).not.toContain("docs/scale.md");
    expect(record()?.sources).toEqual([{ repo: "acme/infra", path: "docs/scale.md", from: old, to: next }]);

    // A fresh load, as a reader of the clone: the source reads as pinned at `next`, unchanged.
    fake.fail = null;
    const repo = loadRepo(acme.root, loadConfig(acme.root), { now: NOW, records: new Map([["rb-scale-cluster", [record()!]]]) });
    const page = repo.byId.get("rb-scale-cluster")!;
    expect(page.sources?.find((x) => x.path === "docs/scale.md")?.commit).toBe(next);
    const [report] = await checkSources([page], new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} }), { knowledgeRepo: "acme/knowledge" });
    expect(report!.sources.find((x) => x.path === "docs/scale.md")?.outcome).toEqual({ state: "unchanged" });
  });

  // A record's pins change what the page says of its sources, never the file: the version is the file's.
  it("verifies again the version the web app shows once a record moved its pins, and refuses it once main's page changed", async () => {
    const s = overHttp(service());
    const version = async () => {
      const page = await s.uiPage({ id: "rb-scale-cluster" });
      if (!("version" in page) || !page.version) throw new Error("ui_page gives a page's version");
      return page.version;
    };
    const first = await version();
    await s.verify({ id: "rb-scale-cluster", version: first });
    expect(record()?.sources).toEqual([{ repo: "acme/infra", path: "docs/scale.md", from: old, to: head }]);
    expect(await version()).toBe(first);
    const next = fake.commit("acme/infra", { "docs/scale.md": "v3" });
    await s.verify({ id: "rb-scale-cluster", version: first });
    const kept = record();
    expect(kept?.sources).toEqual([{ repo: "acme/infra", path: "docs/scale.md", from: old, to: next }]);
    gh.push("main", PAGE, gh.file(PAGE)!.replace(`commit: ${old}`, `commit: ${next}`));
    await expect(s.verify({ id: "rb-scale-cluster", version: first })).rejects.toMatchObject({
      code: "unavailable",
      message: "`rb-scale-cluster` on main isn't the text you read; update the checkout (a change it has to the page must be merged first), read it again, then verify",
    });
    expect(record()).toEqual(kept);
  });

  it("carries a pin the branch's own record moved, though this server hasn't fetched it (Codex, branch review)", async () => {
    // Another server recorded `old → head` for the source; this checkout has no record of it.
    const client = new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} });
    const theirs = (team: string) => ({ format: 1 as const, id: "rb-scale-cluster", path: PAGE, verified: "2026-11-01", by: "bob", team, commit: gh.heads.get("main")!, sources: [{ repo: "acme/infra", path: "docs/scale.md", from: old, to: head }] });
    await recordVerification(client, { repo: "acme/knowledge", defaults: ["main"], id: "rb-scale-cluster", content: serializeRecord(theirs("platform")), message: "theirs" });
    // This verify can't read the source's repository, so it moves nothing itself.
    fake.fail = (_m, path) => (path.startsWith("/repos/acme/infra") ? { status: 500, json: {} } : null);
    const r = await readAndVerify(service(), "rb-scale-cluster");
    expect(r.sources?.repinned).toEqual([]);
    expect(record()).toMatchObject({ by: "alice", sources: [{ repo: "acme/infra", path: "docs/scale.md", from: old, to: head }] });
  });

  it("carries no pin from a record on the branch that doesn't count", async () => {
    const client = new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} });
    const forged = { format: 1 as const, id: "rb-scale-cluster", path: PAGE, verified: "2026-11-01", by: "mallory", team: "security", commit: gh.heads.get("main")!, sources: [{ repo: "acme/infra", path: "docs/scale.md", from: old, to: head }] };
    await recordVerification(client, { repo: "acme/knowledge", defaults: ["main"], id: "rb-scale-cluster", content: serializeRecord(forged), message: "forged" });
    fake.fail = (_m, path) => (path.startsWith("/repos/acme/infra") ? { status: 500, json: {} } : null);
    await readAndVerify(service(), "rb-scale-cluster");
    expect(record()).toMatchObject({ by: "alice" });
    expect(record()?.sources).toBeUndefined();
  });

  it("taints the session with a restricted page whose sources it reports, as reading it would", async () => {
    // The page, restricted to its owners: what verify says of its sources is the page's.
    for (const branchOrDisk of ["disk", "main"]) {
      const text = (branchOrDisk === "disk" ? readFileSync(join(acme.root, PAGE), "utf8") : gh.file(PAGE)!).replace("owner_team: platform", "owner_team: platform\nacl: platform");
      if (branchOrDisk === "disk") writeFileSync(join(acme.root, PAGE), text);
      else gh.push("main", PAGE, text);
    }
    const s = service();
    // Sent the version, as the web app does, so the session is given no text of the page: a read would taint it by itself.
    await overHttp(s).verify({ id: "rb-scale-cluster", version: gitBlobSha(Buffer.from(gh.file(PAGE)!, "utf8")) });
    const err = await s.proposeEdit({ id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "45 minutes" }], reason: "r" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/platform") });
  });

  it.each([
    ["its audience", (t: string) => t.replace("owner_team: platform", "owner_team: platform\nacl: security")],
    ["its owner", (t: string) => t.replace("owner_team: platform", "owner_team: security")],
    ["its id", (t: string) => t.replace("id: rb-scale-cluster", "id: rb-scale-cluster-2")],
  ])("refuses when the default branch's page no longer matches the checkout (%s), and says nothing of it", async (_, change) => {
    const s = service();
    await s.read({ id: "rb-scale-cluster", include_stale: true }); // loaded
    gh.push("main", PAGE, change(gh.file(PAGE)!));
    const err = await readAndVerify(s, "rb-scale-cluster").catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "unavailable", message: "`rb-scale-cluster` on main no longer matches the server's checkout; update the checkout, then try again" });
    expect(gh.createdBranches.size).toBe(0);
  });

  it("a draft's verify PR still tells its reviewer what it did with the sources", async () => {
    const draft = (t: string) => t.replace("status: canonical", "status: draft");
    writeFileSync(join(acme.root, PAGE), draft(readFileSync(join(acme.root, PAGE), "utf8")));
    gh.push("main", PAGE, draft(gh.file(PAGE)!));
    const r = await readAndVerify(service(), "rb-scale-cluster");
    if (!("pr_number" in r)) throw new Error("a draft's verify opens a PR");
    const body = gh.pulls[0]!.body;
    expect(body).toContain(
      `Moved the pin of ${codeSpan("docs/scale.md")} in ${codeSpan("acme/infra")} from \`${old.slice(0, 7)}\` to \`${head.slice(0, 7)}\`. The file changed in between: check the page against <https://github.com/acme/infra/compare/${old}..${head}>.`,
    );
    expect(body).toContain("Left a source's pin: it's in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files.");
    expect(body).not.toContain("old-name");
  });

  // The PR path's (a draft's): its frontmatter is what it writes.
  it("refuses a draft's verify, opening nothing, where the frontmatter's values can't be written", async () => {
    // The checkout holds main's text: verify refuses a file that isn't the one read before it writes.
    const aliased = (t: string) => t.replace("status: canonical", "status: draft").replace("last_verified: 2026-08-01", "last_verified: *d").replace("title:", "x: &d 2026-08-01\ntitle:");
    writeFileSync(join(acme.root, PAGE), aliased(readFileSync(join(acme.root, PAGE), "utf8")));
    gh.push("main", PAGE, aliased(gh.file(PAGE)!));
    expect(gh.file(PAGE)).toBe(readFileSync(join(acme.root, PAGE), "utf8"));
    const err = await readAndVerify(service(), "rb-scale-cluster").catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "invalid", message: "can't verify `rb-scale-cluster`: its `last_verified` isn't a plain value verify can write over: set it by hand" });
    expect(gh.createdBranches.size).toBe(0);
  });
});

describe("docsworth stale and verify, through the real CLI", () => {
  const cli = (args: string[], env: Record<string, string>) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", ...args], { env: { ...process.env, DOCSWORTH_NO_GH_CLI: "1", GITHUB_TOKEN: "", GH_TOKEN: "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => done({ status, stdout, stderr }));
    });
  const run = (args: string[], env: Record<string, string>) => cli(["stale", ...args], env);

  it("lists changed sources after the SLA lines, unchecked ones on stderr, with the deprecated and other teams' pages left out", async () => {
    const gh = new FakeGitHub("acme/knowledge", "acme", { tok: { login: "alice", teams: ["platform"], push: true } });
    const fake = new FakeSourceRepos();
    fake.add("acme/infra", { id: 11 });
    gh.sources = fake;
    const old = fake.commit("acme/infra", { "a.md": "1", "b.md": "1" });
    const head = fake.commit("acme/infra", { "a.md": "2", "b.md": "2" });
    const repo = makeRepo(
      {
        "knowledge/changed.md": page({ id: "changed", sources: [src("acme/infra", "a.md", old)] }),
        "knowledge/dep.md": page({ id: "dep", status: "deprecated", sources: [src("acme/infra", "b.md", old)] }),
        "knowledge/sec.md": page({ id: "sec", owner_team: "security", sources: [src("acme/infra", "b.md", old)] }),
        "knowledge/nope.md": page({ id: "nope", sources: [src("acme/gone", "x.md", old)] }),
        "knowledge/bad.md": page({ id: "bad", sources: "acme/infra" }),
        "knowledge/old.md": page({ id: "old", last_verified: "2026-01-01" }),
      },
      { codeowners: "/knowledge/ @acme/platform\n/knowledge/sec.md @acme/security\n" },
    );
    const api = await gh.listen();
    try {
      const env = { GITHUB_TOKEN: "tok", DOCSWORTH_GITHUB_API_URL: api };
      const r = await run([repo.root, "--owner-team", "platform"], env);
      expect(r.status).toBe(0);
      expect(r.stdout.split("\n")).toEqual([
        expect.stringMatching(/^overdue +old /),
        "1 stale or unowned pages",
        `${"source".padEnd(10)} ${"changed".padEnd(30)} @${"platform".padEnd(10)} acme/infra/a.md changed since ${old.slice(0, 7)} (GitHub doesn't say since when): https://github.com/acme/infra/compare/${old}..${head}`,
        "1 page with a changed source",
        "",
      ]);
      expect(r.stderr).toBe(
        "docsworth: 2 sources not checked:\n" +
          "docsworth:   1 GitHub doesn't show this repository to your token: it doesn't exist, or the token can't read it\n" +
          "docsworth:   1 `sources` isn't valid (knowledge/bad.md): `sources` must be a list of entries, each with `repo`, `path` and `commit`\n",
      );
      const json = JSON.parse((await run([repo.root, "--owner-team", "platform", "--json"], env)).stdout) as { id: string; reason: string; sources?: unknown[] }[];
      expect(json.map((e) => [e.id, e.reason])).toEqual([["old", "overdue"], ["changed", "source_changed"]]);
      expect(json[1]!.sources).toEqual([{ repo: "acme/infra", path: "a.md", commit: old, change: "modified", head, compare_url: `https://github.com/acme/infra/compare/${old}..${head}`, file_url: `https://github.com/acme/infra/blob/${head}/a.md`, changed_on: null }]);
      expect(json).toMatchObject([{ waiting: { since: "2026-04-01", days: 215 } }, { waiting: null }]);

      const none = await run([repo.root], { DOCSWORTH_GITHUB_API_URL: api });
      expect(none.stdout).not.toContain("source ");
      expect(none.stderr).toBe("docsworth: 4 pages name sources; not checked: set GITHUB_TOKEN or run `gh auth login`\n");
      const skipped = await run([repo.root, "--no-sources"], env);
      expect(skipped.stderr).toBe("");
      expect(skipped.stdout).not.toContain("source ");
      expect(fake.requests.filter((q) => q.includes("/git/")).length).toBeGreaterThan(0);
    } finally {
      await gh.close();
      repo.cleanup();
    }
  });

  it("--diff prints a changed file's lines under it, escaped and at most 200 of them, and gives them in --json as they are", async () => {
    const gh = new FakeGitHub("acme/knowledge", "acme", { tok: { login: "alice", teams: ["platform"], push: true } });
    const fake = new FakeSourceRepos();
    fake.add("acme/infra", { id: 11 });
    gh.sources = fake;
    const many = (word: string, n: number) => Array.from({ length: n }, (_, i) => `${word} ${i}\n`).join("");
    const old = fake.commit("acme/infra", { "a.md": "# Scale\n\none\ntwo\nthree\nfour\nfive\n\tuse blue\n", "long.md": many("old", 150), "whole.md": many("old", 900), "wide.md": "x", "bin": "a\0", "gone.md": "1" });
    fake.commit("acme/infra", { "a.md": "# Scale\n\none\ntwo\nthree\nfour\nfive\n\tuse \u001b[2Jgreen \u202e\n", "long.md": many("new", 150), "whole.md": many("new", 900), "wide.md": "y".repeat(2000), "bin": "b\0" });
    const repo = makeRepo({ "knowledge/p.md": page({ id: "p", sources: ["a.md", "long.md", "whole.md", "wide.md", "bin", "gone.md"].map((f) => src("acme/infra", f, old)) }) });
    const api = await gh.listen();
    try {
      const env = { GITHUB_TOKEN: "tok", DOCSWORTH_GITHUB_API_URL: api };
      const [r, plain, j] = await Promise.all([run([repo.root, "--diff"], env), run([repo.root], env), run([repo.root, "--diff", "--json"], env)]);
      expect(r.status).toBe(0);
      const all = r.stdout.split("\n");
      const under = (file: string) => {
        const at = all.findIndex((l) => l.includes(`acme/infra/${file} `));
        const rest = all.slice(at + 1);
        return rest.slice(0, rest.findIndex((l) => !l.startsWith("    ")));
      };
      expect(under("a.md")).toEqual(["    \u22ef 4 unchanged lines", "      three", "      four", "      five", "    -     use blue", "    +     use \\x1b[2Jgreen \\u202e"]);
      expect(under("long.md")).toHaveLength(201);
      expect(under("long.md").slice(-2)).toEqual(["    + new 49", "    (and 100 more lines)"]);
      expect(under("whole.md")).toEqual(["    (too much of it changed to show line by line)"]);
      expect(under("wide.md")).toEqual(["    - x", `    + ${"y".repeat(500)}\u2026`]);
      expect(under("bin")).toEqual(["    (the file isn't UTF-8 text)"]);
      expect(under("gone.md")).toEqual([]);
      // Without it, the lines it had, and no file's text read.
      expect(plain.stdout.split("\n")).toEqual(all.filter((l) => !l.startsWith("    ")));
      const sources = (JSON.parse(j.stdout) as { reason: string; sources?: { path: string; diff?: string[] }[] }[]).find((e) => e.reason === "source_changed")!.sources!;
      expect(sources.find((s) => s.path === "a.md")!.diff!.slice(-2)).toEqual(["- \tuse blue", "+ \tuse \u001b[2Jgreen \u202e"]);
      expect(sources.find((s) => s.path === "gone.md")).not.toHaveProperty("diff");
      expect(j.stdout).not.toMatch(/[\u001b\u202e]/); // printed as escapes, for whoever's terminal it is
    } finally {
      await gh.close();
      repo.cleanup();
    }
  });

  it("--diff shows a source's lines in a folder with no github.repo, and never the knowledge repo's pages under an old name", async () => {
    const gh = new FakeGitHub("acme/knowledge", "acme", { tok: { login: "alice", teams: ["platform"], push: true } });
    const fake = new FakeSourceRepos();
    fake.add("acme/infra", { id: 11 });
    fake.add("acme/old-name", { id: FAKE_REPO_ID });
    gh.sources = fake;
    const old = fake.commit("acme/infra", { "a.md": "one" });
    fake.commit("acme/infra", { "a.md": "two" });
    const pin = fake.commit("acme/old-name", { "knowledge/s.md": "SECRET one" });
    fake.commit("acme/old-name", { "knowledge/s.md": "SECRET two" });
    const files = { "knowledge/p.md": page({ id: "p", sources: [src("acme/infra", "a.md", old), src("acme/old-name", "knowledge/s.md", pin)] }) };
    const folder = makeRepo({ "knowledge/p.md": page({ id: "p", sources: [src("acme/infra", "a.md", old)] }) });
    const onGitHub = makeRepo(files, { config: "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n" });
    const api = await gh.listen();
    try {
      const env = { GITHUB_TOKEN: "tok", DOCSWORTH_GITHUB_API_URL: api };
      const [local, r] = await Promise.all([folder.root, onGitHub.root].map((root) => run([root, "--diff"], env)));
      expect(local!.stdout).toContain("\n    - one\n    + two\n");
      expect(r!.stdout).toContain("\n    - one\n    + two\n");
      expect(r!.stdout).not.toContain("SECRET");
      expect(r!.stderr).toContain("1 it's in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files");
    } finally {
      await gh.close();
      folder.cleanup();
      onGitHub.cleanup();
    }
  });

  it("--diff and --no-sources can't both be asked for", async () => {
    const r = await run(["examples/acme", "--diff", "--no-sources"], {});
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("option '--diff' cannot be used with option '--no-sources'");
  });

  it("verify pins each source to its repo's head, leaves what it can't, and without a token verifies and moves no pin", async () => {
    const gh = new FakeGitHub("acme/knowledge", "acme", { tok: { login: "alice", teams: ["platform"], push: true } });
    const fake = new FakeSourceRepos();
    fake.add("acme/infra", { id: 11 });
    gh.sources = fake;
    const old = fake.commit("acme/infra", { "a.md": "1", "gone.md": "1" });
    const head = fake.commit("acme/infra", { "a.md": "2" });
    const sources = `sources:\n  - repo: acme/infra\n    path: a.md\n    commit: ${old}\n  - repo: acme/infra\n    path: gone.md\n    commit: ${old}\n`;
    const repo = makeRepo({ "knowledge/t.md": FM(sources), "knowledge/u.md": FM(sources).replace("id: t", "id: u") });
    const api = await gh.listen();
    try {
      const file = join(repo.root, "knowledge/t.md");
      const offline = await cli(["verify", "--dir", repo.root, "--dry-run", file], { DOCSWORTH_GITHUB_API_URL: api });
      expect(offline.stdout).toContain("left pin acme/infra/a.md (knowledge/t.md): not read: set GITHUB_TOKEN or run `gh auth login`\n");
      expect(offline.stdout).toContain("Would verify 1 page");
      const repoReads = () => fake.requests.filter((q) => q === "GET /repos/acme/infra").length;
      const r = await cli(["verify", "--dir", repo.root, file, join(repo.root, "knowledge/u.md")], { GITHUB_TOKEN: "tok", DOCSWORTH_GITHUB_API_URL: api });
      expect(r.status).toBe(0);
      // One run, one reader: two pages naming the same files read the repo once.
      expect(repoReads()).toBe(1);
      expect(r.stdout).toContain(
        `pin   knowledge/t.md: acme/infra/a.md ${old.slice(0, 7)} -> ${head.slice(0, 7)}, and the file changed: check the page against https://github.com/acme/infra/compare/${old}..${head}\n`,
      );
      expect(r.stdout).toContain("\n2 pins moved past a changed file: check each page against its change before you commit.\n");
      expect(r.stdout).toContain("left pin acme/infra/gone.md (knowledge/t.md): the file is gone from the default branch: remove or replace this source\n");
      expect(readFileSync(file, "utf8")).toBe(FM(sources.replace(`a.md\n    commit: ${old}`, `a.md\n    commit: ${head}`)).replace("status: draft", "status: canonical").replace("2026-01-01", "2026-11-02"));
      // Verified: stale lists no changed source on it now, but the one that's gone.
      const after = await run([repo.root], { GITHUB_TOKEN: "tok", DOCSWORTH_GITHUB_API_URL: api });
      expect(after.stdout).toContain("acme/infra/gone.md removed since");
      expect(after.stdout).not.toContain("acme/infra/a.md");
    } finally {
      await gh.close();
      repo.cleanup();
    }
  });

  it("sends the token only where lint would: not to an API only the config names", async () => {
    const gh = new FakeGitHub("acme/knowledge", "acme", { tok: { login: "alice", teams: ["platform"], push: true } });
    const api = await gh.listen();
    const config = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n  api_url: https://ghe.example.com/api/v3\n";
    const repo = makeRepo({ "knowledge/a.md": page({ sources: [src("acme/infra", "a.md")] }) }, { config });
    try {
      const r = await run([repo.root], { GITHUB_TOKEN: "tok" });
      expect(r.stderr).toBe(
        "docsworth: 1 page names sources; not checked: the config's github.api_url, https://ghe.example.com, isn't github.com's API, and a token goes only there or to DOCSWORTH_GITHUB_API_URL: set DOCSWORTH_GITHUB_API_URL to the config's github.api_url\n" +
          // The folder isn't in git, so what the page said when it was verified isn't there to compare.
          "docsworth: couldn't tell whether 1 citable page changed since being verified:\n  knowledge/a.md: this folder is in no git repository with a commit git can read\n",
      );
      // Named by the environment, that API is read.
      await run([repo.root], { GITHUB_TOKEN: "tok", DOCSWORTH_GITHUB_API_URL: api });
      expect(gh.requests.some((q) => q.path === "/repos/acme/infra")).toBe(true);
    } finally {
      await gh.close();
      repo.cleanup();
    }
  });

  it("names every page's blob it compared, not a guess: the fake's blob ids are git's", () => {
    expect(blobSha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });
});

describe("docsworth drafts and stale agree on a draft whose source changed (dogfood finding 20)", () => {
  const cli = (args: string[], env: Record<string, string>) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", ...args], { env: { ...process.env, DOCSWORTH_NO_GH_CLI: "1", GITHUB_TOKEN: "", GH_TOKEN: "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => done({ status, stdout, stderr }));
    });

  /** Five drafts (a source changed beside one unread, one unchanged, one unread, a malformed field, none) and a canonical page whose source changed. */
  function world() {
    const gh = new FakeGitHub("acme/knowledge", "acme", { tok: { login: "alice", teams: ["platform"], push: true } });
    const fake = new FakeSourceRepos();
    fake.add("acme/infra", { id: 11 });
    gh.sources = fake;
    const old = fake.commit("acme/infra", { "a.md": "1", "b.md": "1" });
    const head = fake.commit("acme/infra", { "a.md": "2", "b.md": "1" });
    const draft = (id: string, last_verified: string, sources?: Source[]) => page({ id, title: id[0]!.toUpperCase() + id.slice(1), status: "draft", last_verified, ...(sources ? { sources } : {}) });
    const repo = makeRepo({
      "knowledge/changed.md": draft("changed", "2026-10-30", [src("acme/infra", "a.md", old), src("acme/gone", "y.md", old)]),
      "knowledge/same.md": draft("same", "2026-10-20", [src("acme/infra", "b.md", old)]),
      "knowledge/unread.md": draft("unread", "2026-10-10", [src("acme/gone", "x.md", old)]),
      "knowledge/plain.md": draft("plain", "2026-10-01"),
      "knowledge/bad.md": page({ id: "bad", title: "Bad", status: "draft", last_verified: "2026-09-01", sources: "acme/infra" }),
      "knowledge/canon.md": page({ id: "canon", sources: [src("acme/infra", "a.md", old)] }),
    });
    return { gh, repo, old, head };
  }

  it("drafts marks a draft whose source changed, to re-sync before verifying, with the change", async () => {
    const { gh, repo, old, head } = world();
    const api = await gh.listen();
    try {
      const env = { GITHUB_TOKEN: "tok", DOCSWORTH_GITHUB_API_URL: api };
      const r = await cli(["drafts", repo.root], env);
      expect(r.status).toBe(0);
      const compare = `https://github.com/acme/infra/compare/${old}..${head}`;
      expect(r.stdout.split("\n")).toEqual([
        "2026-10-30  fresh  re-sync  @platform  knowledge/changed.md  Changed",
        "2026-10-20  fresh           @platform  knowledge/same.md     Same",
        "2026-10-10  fresh           @platform  knowledge/unread.md   Unread",
        "2026-10-01  fresh           @platform  knowledge/plain.md    Plain",
        "2026-09-01  fresh           @platform  knowledge/bad.md      Bad",
        "",
        "5 drafts. A team verifies a page once it has read it: docsworth verify <path>",
        "1 draft's source changed since it was copied: re-sync it from its source, then verify it.",
        `${"source".padEnd(10)} ${"changed".padEnd(30)} @${"platform".padEnd(10)} acme/infra/a.md changed since ${old.slice(0, 7)}: ${compare}`,
        "",
      ]);
      expect(r.stderr).toBe(
        "docsworth: 3 sources not checked:\n" +
          "docsworth:   2 GitHub doesn't show this repository to your token: it doesn't exist, or the token can't read it\n" +
          "docsworth:   1 `sources` isn't valid (knowledge/bad.md): `sources` must be a list of entries, each with `repo`, `path` and `commit`\n",
      );
      const json = JSON.parse((await cli(["drafts", repo.root, "--json"], env)).stdout) as { id: string; source: string; changed_sources: unknown[] }[];
      expect(json.map((d) => [d.id, d.source, d.changed_sources.length])).toEqual([
        ["changed", "changed", 1],
        ["same", "unchanged", 0],
        ["unread", "unchecked", 0],
        ["plain", "none", 0],
        ["bad", "unchecked", 0],
      ]);
      expect(json[0]!.changed_sources).toEqual([{ repo: "acme/infra", path: "a.md", commit: old, change: "modified", head, compare_url: compare, file_url: `https://github.com/acme/infra/blob/${head}/a.md` }]);
      // stale says the same of it.
      expect((await cli(["stale", repo.root], env)).stdout).toContain(`acme/infra/a.md changed since ${old.slice(0, 7)} (GitHub doesn't say since when): ${compare}`);
    } finally {
      await gh.close();
      repo.cleanup();
    }
  });

  it("drafts prints and lists as before when no source changed, and when sources aren't read", async () => {
    const { gh, repo } = world();
    const api = await gh.listen();
    const plainJson = JSON.stringify(
      [
        { id: "changed", title: "Changed", path: "knowledge/changed.md", owner_team: "platform", changed: "2026-10-30", sla_state: "fresh" },
        { id: "same", title: "Same", path: "knowledge/same.md", owner_team: "platform", changed: "2026-10-20", sla_state: "fresh" },
        { id: "unread", title: "Unread", path: "knowledge/unread.md", owner_team: "platform", changed: "2026-10-10", sla_state: "fresh" },
        { id: "plain", title: "Plain", path: "knowledge/plain.md", owner_team: "platform", changed: "2026-10-01", sla_state: "fresh" },
        { id: "bad", title: "Bad", path: "knowledge/bad.md", owner_team: "platform", changed: "2026-09-01", sla_state: "fresh" },
      ],
      null,
      2,
    );
    try {
      const env = { GITHUB_TOKEN: "tok", DOCSWORTH_GITHUB_API_URL: api };
      const skipped = await cli(["drafts", repo.root, "--no-sources", "--json"], env);
      expect(skipped.stdout).toBe(`${plainJson}\n`);
      expect(skipped.stderr).toBe("");
      const text = (await cli(["drafts", repo.root, "--no-sources"], env)).stdout.split("\n");
      expect(text[0]).toBe("2026-10-30  fresh  @platform  knowledge/changed.md  Changed");
      expect(text).not.toContain("1 draft's source changed since it was copied: re-sync it from its source, then verify it.");
      const offline = await cli(["drafts", repo.root, "--json"], { DOCSWORTH_GITHUB_API_URL: api });
      expect(offline.stdout).toBe(`${plainJson}\n`);
      expect(offline.stderr).toBe("docsworth: 4 drafts name sources; not checked: set GITHUB_TOKEN or run `gh auth login`\n");
      // Read, and none changed: no column, no note.
      writeFileSync(join(repo.root, "knowledge/changed.md"), readFileSync(join(repo.root, "knowledge/changed.md"), "utf8").replace(/sources:[\s\S]*?(?=---)/, ""));
      const calm = (await cli(["drafts", repo.root], env)).stdout.split("\n");
      expect(calm.slice(0, 2)).toEqual(["2026-10-30  fresh  @platform  knowledge/changed.md  Changed", "2026-10-20  fresh  @platform  knowledge/same.md     Same"]);
      expect(calm.filter((l) => /source changed|^source /.test(l))).toEqual([]);
    } finally {
      await gh.close();
      repo.cleanup();
    }
  });

  it("stale lists drafts past their review date apart from verified pages past theirs; --json as before", async () => {
    const repo = makeRepo({
      "knowledge/old.md": page({ id: "old", last_verified: "2026-01-01" }),
      "knowledge/dr.md": page({ id: "dr", status: "draft", last_verified: "2026-01-01" }),
      "knowledge/dr2.md": page({ id: "dr2", status: "draft", last_verified: "2026-02-01" }),
      "knowledge/ok.md": page({ id: "ok", status: "draft", last_verified: "2026-10-30" }),
      // Unowned: a problem whatever the status, so it stays with the rest.
      "knowledge/orphan.md": page({ id: "orphan", status: "draft", owner_team: "security", last_verified: "2026-10-30" }),
    });
    try {
      const r = await cli(["stale", repo.root], {});
      expect(r.stdout.split("\n")).toEqual([
        expect.stringMatching(/^overdue {4}old {28}@platform {3}due 2026-04-01, \d+ days ago$/),
        expect.stringMatching(/^unowned {4}orphan {25}@security {3}/),
        "2 stale or unowned pages",
        expect.stringMatching(/^draft {6}dr {29}@platform {3}due 2026-04-01, \d+ days ago$/),
        expect.stringMatching(/^draft {6}dr2 {28}@platform {3}due 2026-05-02, \d+ days ago$/),
        "2 drafts past their review date. A draft isn't verified yet, so that says they're old, not wrong: `docsworth drafts` is the verify queue.",
        "",
      ]);
      const json = JSON.parse((await cli(["stale", repo.root, "--json"], {})).stdout) as { id: string; reason: string; status: string }[];
      // As before: by due date (ties in page order), drafts among the rest, each with its status.
      expect(json.map((e) => [e.id, e.reason, e.status])).toEqual([["dr", "overdue", "draft"], ["old", "overdue", "canonical"], ["dr2", "overdue", "draft"], ["orphan", "unowned", "draft"]]);
      // One draft: its own sentence.
      writeFileSync(join(repo.root, "knowledge/dr2.md"), page({ id: "dr2", status: "draft", last_verified: "2026-10-30" }));
      expect((await cli(["stale", repo.root], {})).stdout).toContain("\n1 draft past its review date. A draft isn't verified yet, so that says it's old, not wrong: `docsworth drafts` is the verify queue.\n");
    } finally {
      repo.cleanup();
    }
  });
});
