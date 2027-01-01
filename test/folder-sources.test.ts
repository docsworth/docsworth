import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { type Affected, affected, type AffectedOptions, annotateAffected, firstLines, formatAffected, markdownAffected, mustEdit, toCheck } from "../src/core/affected.js";
import { offlinePins } from "../src/core/clone-source.js";
import { loadConfig } from "../src/core/config.js";
import { agentSentence, describes, formatDescribes } from "../src/core/describes.js";
import { GitHubClient } from "../src/core/github.js";
import { lintRepo } from "../src/core/lint.js";
import { isPage, parsePage } from "../src/core/repo.js";
import { parseSourceFiles, parseSources, type Source } from "../src/core/schema.js";
import { KnowledgeService, type ReadPage, resetSourceCaches } from "../src/core/service.js";
import { changedSourceLines, checkSources, nameSources, pinLine, pinResolver, staleSourceEntries } from "../src/core/sources.js";
import { A, cleanups, doc, kb } from "./changed-fixture.js";
import { type FakeFile, FakeSourceRepos } from "./fake-source-repos.js";
import { gitAt, type GitFixture } from "./git-fixture.js";
import { makeRepo, NOW, page } from "./helpers.js";

// A page can name a folder in `sources` (docs/format-spec.md, "Sources"), such as the service it's about: it changed if
// anything in it did, by git's own id for it. What each reader of `sources` says of one. A page that names files is
// answered as it always was, which those readers' own tests hold.

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
afterEach(() => resetSourceCaches());

const C1 = "a".repeat(40);
const WORKER = "services/worker";
const src = (path: string, commit = C1, repo = "acme/shop"): Source => ({ repo, path, commit });

/** `acme/shop` as GitHub has it: `before` at the commit it returns, then `after` on the default branch. */
function onGitHub(before: Record<string, FakeFile>, after: Record<string, FakeFile> = before) {
  const fake = new FakeSourceRepos();
  fake.add("acme/shop", { id: 10 });
  fake.add("acme/knowledge", { id: 1 });
  const pin = fake.commit("acme/shop", before);
  const head = after === before ? pin : fake.commit("acme/shop", after);
  const gh = new GitHubClient("t", { fetch: fake.fetch, sleep: async () => {} });
  return { fake, gh, pin, head, compare: `https://github.com/acme/shop/compare/${pin}..${head}` };
}
const pageOf = (...sources: Source[]) => {
  const p = parsePage("knowledge/p.md", page({ id: "p", sources }));
  if (!isPage(p)) throw new Error("fixture page didn't load");
  return p;
};
const IN_IT = { [`${WORKER}/main.ts`]: "1", [`${WORKER}/lib/retry.ts`]: "1", "services/worker-2/main.ts": "1", "README.md": "1" };

describe("how a page names a folder", () => {
  it("without a `/` at its end, which an older Docsworth refuses the whole list for; one a person or an agent types may have it", () => {
    expect(parseSources([src(WORKER)])).toEqual({ sources: [src(WORKER)] });
    expect(parseSources([src("a.sh"), src(`${WORKER}/`)])).toEqual({ problem: "`sources[1].path` ends in `/`: write a folder's path without it" });
    expect(parseSourceFiles([{ path: `${WORKER}/` }, { repo: "acme/x", path: WORKER }], "sources", "acme/shop")).toEqual({ files: [{ repo: "acme/shop", path: WORKER }, { repo: "acme/x", path: WORKER }] });
    expect(parseSourceFiles([{ path: `${WORKER}/` }, { path: WORKER }], "sources", "acme/shop")).toEqual({ problem: "`sources[1]` names the same file as `sources[0]`" });
    for (const path of ["/", `${WORKER}//`]) expect(parseSourceFiles([{ path }], "sources", "acme/shop")).toMatchObject({ problem: expect.stringContaining("no empty") });
  });

  it("never one that holds the pages, or Docsworth's own folder: said without its path, and the page is still served", () => {
    const config = "format: 1\nknowledge_root: services/worker/docs\ngithub:\n  org: acme\n  repo: acme/shop\n";
    const load = (path: string) => {
      const repo = makeRepo({ "services/worker/docs/a.md": page({ sources: [src(path)] }) }, { config });
      roots.push(repo.root);
      return { sources: repo.byId.get("a-page")!.sources, lint: lintRepo(repo, NOW).diagnostics.filter((d) => d.rule === "sources").map((d) => d.message) };
    };
    const HOLDS = "`sources[0]` is a folder that holds the knowledge repository's pages: a page can name only that repository's other files and folders";
    for (const path of ["services", "Services/Worker"]) expect(load(path), path).toEqual({ sources: [], lint: [HOLDS] });
    expect(load("services/worker/src")).toEqual({ sources: [src("services/worker/src")], lint: [] });
  });
});

describe("whether a folder changed since the commit it's named by", () => {
  const outcome = async (before: Record<string, FakeFile>, after: Record<string, FakeFile>, path = WORKER) => {
    const t = onGitHub(before, after);
    return { ...t, source: (await checkSources([pageOf(src(path, t.pin))], t.gh))[0]!.sources[0]! };
  };

  it("it did where any file in it did, however deep, was added or went; not where only what's beside it did", async () => {
    const changed: Record<string, Record<string, FakeFile>> = {
      deep: { ...IN_IT, [`${WORKER}/lib/retry.ts`]: "2" },
      added: { ...IN_IT, [`${WORKER}/new.ts`]: "1" },
      gone: Object.fromEntries(Object.entries(IN_IT).filter(([p]) => p !== `${WORKER}/lib/retry.ts`)),
    };
    for (const [what, after] of Object.entries(changed)) {
      const { source, head, compare } = await outcome(IN_IT, after);
      expect(source, what).toMatchObject({ folder: true, outcome: { state: "changed", change: "modified", head, compare_url: compare, file_url: `https://github.com/acme/shop/tree/${head}/services/worker` } });
    }
    const { source } = await outcome(IN_IT, { ...IN_IT, "services/worker-2/main.ts": "2", "README.md": "2" });
    expect(source).toMatchObject({ folder: true, outcome: { state: "unchanged" } });
  });

  it("it's gone where nothing is there, or a file is; and a file that became a folder is no file, as it was", async () => {
    const { [`${WORKER}/main.ts`]: _, [`${WORKER}/lib/retry.ts`]: __, ...rest } = IN_IT;
    for (const after of [rest, { ...rest, [WORKER]: "a file" }, { ...rest, [WORKER]: { symlink: "worker-2" } }])
      expect((await outcome(IN_IT, after)).source).toMatchObject({ folder: true, outcome: { state: "changed", change: "removed", file_url: null } });
    const { source } = await outcome({ ...rest, [WORKER]: "a file" }, IN_IT);
    expect(source).toMatchObject({ outcome: { state: "changed", change: "not a file", file_url: null } });
    expect(source.folder).toBeUndefined();
  });

  it("asks GitHub for no more than a file beside it would: never for what's in it", async () => {
    const asked = async (path: string) => {
      const { fake, source } = await outcome({ ...IN_IT, "services/run.sh": "1" }, { ...IN_IT, [`${WORKER}/lib/retry.ts`]: "2", "services/run.sh": "2" }, path);
      expect(source.outcome).toMatchObject({ state: "changed", change: "modified" });
      return fake.requests;
    };
    const [folder, file] = [await asked(WORKER), await asked("services/run.sh")];
    expect(folder).toHaveLength(file.length);
    expect(folder.filter((r) => r.includes("/git/trees/"))).toHaveLength(4); // the top and `services`, at the pin and now
    expect(folder.some((r) => r.includes("recursive"))).toBe(false);
  });

  it("`stale` lists it, with no lines of it: which files changed is for GitHub's comparison to show", async () => {
    const t = onGitHub(IN_IT, { ...IN_IT, [`${WORKER}/main.ts`]: "2" });
    const repo = makeRepo({ "knowledge/p.md": page({ id: "p", sources: [src(WORKER, t.pin)] }) });
    roots.push(repo.root);
    const reports = await checkSources(repo.pages, t.gh, { texts: true });
    const [entry] = staleSourceEntries(reports, repo, NOW);
    expect(entry).toMatchObject({ detail: `acme/shop/services/worker changed since ${t.pin.slice(0, 7)}`, sources: [{ ...src(WORKER, t.pin), folder: true, change: "modified", diff: ["(it's a folder, and GitHub's comparison shows which of its files changed)"] }] });
    expect(changedSourceLines(reports).slice(1)).toEqual(["    (it's a folder, and GitHub's comparison shows which of its files changed)"]);
    expect(t.fake.requests.some((r) => r.includes("/git/blobs/"))).toBe(false);
  });
});

describe("verify", () => {
  it("moves a folder's pin, saying whether it changed, and gives one with no commit its first", async () => {
    const t = onGitHub(IN_IT, { ...IN_IT, [`${WORKER}/main.ts`]: "2" });
    const { pins, left } = await pinResolver(t.gh)([src(WORKER, t.pin), src("services/worker-2", t.pin), { repo: "acme/shop", path: `${WORKER}/lib` }]);
    expect(left).toEqual([]);
    expect(pins).toEqual([
      { repo: "acme/shop", path: WORKER, from: t.pin, to: t.head, folder: true, change: { state: "changed", compare_url: t.compare } },
      { repo: "acme/shop", path: "services/worker-2", from: t.pin, to: t.head, folder: true, change: { state: "unchanged" } },
      { repo: "acme/shop", path: `${WORKER}/lib`, from: null, to: t.head, folder: true },
    ]);
    const moved = `pin   k/p.md: acme/shop/services/worker ${t.pin.slice(0, 7)} -> ${t.head.slice(0, 7)}`;
    expect(pinLine({ ...pins[0]!, page: "k/p.md" })).toBe(`${moved}, and the folder changed: check the page against ${t.compare}`);
    expect(pinLine({ ...pins[0]!, change: { state: "unchanged" }, page: "k/p.md" })).toBe(`${moved} (the folder is unchanged)`);
  });

  it("leaves the pin of a folder that's gone, and of a file that became a folder", async () => {
    const t = onGitHub({ ...IN_IT, "run.sh": "1", "gone.sh": "1" }, { "run.sh/x": "1" });
    const left = (await pinResolver(t.gh)([src(WORKER, t.pin), src("gone.sh", t.pin), src("run.sh", t.pin)])).left.map((l) => l.reason);
    expect(left).toEqual([
      "the folder is gone from the default branch: remove or replace this source",
      "the file is gone from the default branch: remove or replace this source",
      "it isn't a regular file on the default branch: remove or replace this source",
    ]);
    // Its commit is one GitHub no longer has: what it was can't be told, so the pin moves, and says so.
    const lost = await pinResolver(t.gh)([src("run.sh", "f".repeat(40))]);
    expect(lost).toMatchObject({ pins: [{ folder: true, change: { state: "unchecked", reason: "the pinned commit isn't in the repository" } }], left: [] });
  });

  it("leaves the pin of a folder whatever took its place, a file or a link too, and asks for no more than to move a file's", async () => {
    const before = { ...IN_IT, "a.sh": "1", "b/x": "1", "c/x": "1" };
    const t = onGitHub(before, { ...IN_IT, "a.sh": "2", b: "now a file", c: { symlink: "a.sh" } });
    const { pins, left } = await pinResolver(t.gh)([src("b", t.pin), src("c", t.pin)]);
    expect(pins).toEqual([]);
    expect(left.map((l) => l.reason)).toEqual(Array(2).fill("the folder is gone from the default branch: remove or replace this source"));
    const asked = async (path: string) => {
      const from = t.fake.requests.length;
      await pinResolver(t.gh)([src(path, t.pin)]);
      return t.fake.requests.slice(from);
    };
    expect(await asked("b")).toEqual(await asked("a.sh"));
  });

  it("with no token, reads this repository's own from the clone, and never one that holds the pages there", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-folder-")));
    roots.push(root);
    const g = gitAt(root);
    const config = (at: string) => `format: 1\nknowledge_root: ${at}\ngithub:\n  org: acme\n  repo: acme/shop\n`;
    g.write({ ...IN_IT, ".knowledge/config.yaml": config("services/worker-2/docs"), "services/worker-2/docs/t.md": "x", "docs/t.md": "x" });
    const first = g.commit("2026-10-01");
    g.write({ [`${WORKER}/lib/retry.ts`]: "2" });
    const next = g.commit("2026-10-02");
    g.git(["remote", "add", "origin", "git@github.com:acme/shop.git"]);
    g.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    g.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    // Here the pages have moved, and that isn't on the default branch yet.
    g.write({ ".knowledge/config.yaml": config("docs") });
    const { pins, left } = await offlinePins(root, loadConfig(root), "no token")([src(WORKER, first), src("services/worker-2", first), src("docs", first)]);
    expect(pins).toEqual([{ repo: "acme/shop", path: WORKER, from: first, to: next, folder: true, change: { state: "changed", compare_url: `https://github.com/acme/shop/compare/${first}..${next}` } }]);
    expect(left.map((l) => l.reason)).toEqual([expect.stringMatching(/^it's a folder that holds the knowledge repository's pages: /), expect.stringMatching(/^it's in the knowledge repository's pages folder/)]);
  });
});

describe("naming one", () => {
  it("takes the commit it stood at that day, or the newest where a file was there then", async () => {
    const fake = new FakeSourceRepos();
    fake.add("acme/shop", { id: 10 });
    const gh = new GitHubClient("t", { fetch: fake.fetch, sleep: async () => {} });
    const then = fake.commit("acme/shop", { ...IN_IT, tool: "a file" }, undefined, { at: "2026-10-01T09:00:00Z" });
    const head = fake.commit("acme/shop", { ...IN_IT, [`${WORKER}/main.ts`]: "2", "tool/x": "1" }, undefined, { at: "2026-10-20T09:00:00Z" });
    const named = await nameSources([{ repo: "acme/shop", path: WORKER }, { repo: "acme/shop", path: "tool" }], gh, {}, "2026-10-14");
    expect(named).toEqual([
      { ...src(WORKER, then), stood: true, folder: true, change: { state: "changed", compare_url: `https://github.com/acme/shop/compare/${then}..${head}` } },
      { ...src("tool", head), stood: false, folder: true, change: { state: "unchanged" } },
    ]);
  });
});

// ---- On a checkout: what a change affects, and which pages describe a file ----

const CONFIG = "format: 1\nknowledge_root: docs\ngithub:\n  org: acme\n  repo: acme/shop\n";
const LONG = (what: string) => `${Array.from({ length: 20 }, (_, i) => `step ${i} of ${what}`).join("\n")}\n`;
const CODE = { [`${WORKER}/main.ts`]: LONG("main"), [`${WORKER}/lib/retry.ts`]: LONG("retry"), [`${WORKER}/lib/queue.ts`]: LONG("queue"), "services/worker-2/main.ts": LONG("two"), "scripts/deploy.sh": LONG("deploy") };
const names = (...paths: string[]) => ({ sources: paths.map((p) => src(p)) });

/** A checkout on `change`, a branch of a main holding CODE and `pages` (path under `docs/` → frontmatter and body). */
function shop(pages: Record<string, [fm: Record<string, unknown>, body: string]>): GitFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-folder-")));
  roots.push(root);
  const g = gitAt(root);
  g.write({ ".knowledge/config.yaml": CONFIG, CODEOWNERS: "/docs/ @acme/platform\n", ...CODE, ...Object.fromEntries(Object.entries(pages).map(([path, [fm, body]]) => [`docs/${path}`, page(fm, body)])) });
  g.commit("2026-10-15");
  g.git(["checkout", "-q", "-b", "change"]);
  return g;
}
const SERVICE = { "worker.md": [{ id: "worker", title: "The worker", type: "service", ...names(WORKER) }, "# W\n"] } satisfies Record<string, [Record<string, unknown>, string]>;
const run = (g: GitFixture, opts: Partial<AffectedOptions> = {}) => affected(g.root, { base: "main", now: NOW, ...opts });
const files = (r: Affected) => r.pages.map((p) => [p.id, ...p.files.map(({ named_in: _, ...f }) => f)]);

describe("what a change affects", () => {
  it("tells a folder once, with how many of its files changed: added, removed, and moved in, out or within it", async () => {
    const g = shop(SERVICE);
    g.write({ [`${WORKER}/lib/retry.ts`]: `${LONG("retry")}more\n`, [`${WORKER}/new.ts`]: "new\n", "services/worker-2/main.ts": `${LONG("two")}more\n` });
    g.commit("2026-10-20");
    const r = await run(g);
    expect(files(r)).toEqual([["worker", { path: WORKER, change: "changed", files: 2, first: `${WORKER}/lib/retry.ts` }]]);
    expect(formatAffected(r)).toBe("1 page describes what this change touches. Check it's still right:\n\ndocs/worker.md: The worker (platform, verified 2026-10-15)\n  services/worker/: 2 files changed, named in its sources");
    expect(markdownAffected(r)).toContain("  - `services/worker/`: 2 files changed, named in its sources");
    expect(await files(await run(g, { sourcesOnly: true }))).toEqual(files(r));

    const moves = shop(SERVICE);
    moves.git(["mv", `${WORKER}/main.ts`, `${WORKER}/start.ts`]);
    moves.git(["mv", `${WORKER}/lib/retry.ts`, "scripts/retry.ts"]);
    moves.git(["mv", "scripts/deploy.sh", `${WORKER}/deploy.sh`]);
    // Moved, and changed as well: still one file.
    moves.write({ [`${WORKER}/deploy.sh`]: `${LONG("deploy")}more\n` });
    moves.commit("2026-10-20");
    expect(files(await run(moves))).toEqual([["worker", { path: WORKER, change: "changed", files: 3, first: `${WORKER}/deploy.sh` }]]);
  });

  it("is silent of one where only what's beside it changed, or line endings, or another repository's of that path", async () => {
    const g = shop({ ...SERVICE, "theirs.md": [{ id: "theirs", sources: [src(WORKER, C1, "acme/other")] }, "# T\n"] });
    g.write({ "services/worker-2/main.ts": "two\n", [`${WORKER}/main.ts`]: LONG("main").replaceAll("\n", "\r\n") });
    g.commit("2026-10-20");
    expect(await run(g)).toMatchObject({ pages: [], others: 0 });
    g.write({ [`${WORKER}/lib/retry.ts`]: "other\n" });
    g.commit("2026-10-21");
    expect(files(await run(g))).toEqual([["worker", { path: WORKER, change: "changed", files: 1, first: `${WORKER}/lib/retry.ts` }]]);
    expect(files(await run(g, { repo: "acme/other", sourcesOnly: true }))[0]![0]).toBe("theirs");
  });

  it("says a folder that's gone is removed, also where the change is in another repository than the pages", async () => {
    const g = shop(SERVICE);
    g.git(["mv", WORKER, "services/payouts"]);
    g.commit("2026-10-20");
    const gone = await run(g);
    expect(files(gone)).toEqual([["worker", { path: WORKER, change: "removed", files: 3 }]]);
    expect(formatAffected(gone)).toContain("  services/worker/: removed, named in its sources");

    const pages = shop({ "worker.md": [{ id: "worker", sources: [src(WORKER, C1, "acme/code")] }, "# W\n"] });
    expect(files(await affected(pages.root, { base: "main", now: NOW, code: g.root, repo: "acme/code" }))).toEqual(files(gone));
  });

  it("names the file itself where the page names both, and the folder for the rest", async () => {
    const g = shop({ "worker.md": [{ id: "worker", ...names(WORKER, `${WORKER}/main.ts`) }, "Retries: `services/worker/lib/retry.ts`.\n"] });
    g.write({ [`${WORKER}/main.ts`]: "x\n", [`${WORKER}/lib/retry.ts`]: "x\n" });
    g.commit("2026-10-20");
    expect((await run(g)).pages[0]!.files).toEqual([
      { path: WORKER, change: "changed", named_in: "sources", files: 2, first: `${WORKER}/lib/retry.ts` },
      { path: `${WORKER}/main.ts`, change: "changed", named_in: "sources" },
      { path: `${WORKER}/lib/retry.ts`, change: "changed", named_in: "text" },
    ]);
  });

  it("`--fail` fails for a folder only once it's gone: it changes with nearly every change to a service", async () => {
    const g = shop(SERVICE);
    g.write({ [`${WORKER}/main.ts`]: "x\n" });
    g.commit("2026-10-20");
    expect(toCheck(await run(g)).map(mustEdit)).toEqual([false]);
    g.remove(WORKER);
    g.commit("2026-10-21");
    expect(toCheck(await run(g)).map(mustEdit)).toEqual([true]);
    const file = shop({ "a.md": [{ id: "a", ...names(`${WORKER}/main.ts`) }, "# A\n"] });
    file.write({ [`${WORKER}/main.ts`]: "x\n" });
    file.commit("2026-10-20");
    expect(toCheck(await run(file)).map(mustEdit)).toEqual([true]);
  });

  it("puts one note on a pull request, on the first of its files that's still there, at the line it touches", async () => {
    const g = shop(SERVICE);
    g.remove(`${WORKER}/lib/queue.ts`);
    g.write({ [`${WORKER}/lib/retry.ts`]: LONG("retry").replace("step 4 ", "step four "), [`${WORKER}/main.ts`]: "x\n" });
    g.commit("2026-10-20");
    const r = await run(g);
    expect(annotateAffected(r, await firstLines(g.root, r))).toBe("::notice file=services/worker/lib/retry.ts,line=5,title=Docsworth%3A 1 page to check::The worker: names services/worker/ in its sources, so check it's still right (docs/worker.md, verified 2026-10-15)");
  });

  it("says nothing of a page not everyone can see, but that there's one, nor a page's path that a folder's holds", async () => {
    const g = shop({
      "vault.md": [{ id: "vault", title: "Vault", acl: "security", ...names(WORKER) }, "# V\n"],
      "open.md": [{ id: "open", title: "Open", ...names("infra/docs/vault.md") }, "# O\n"],
    });
    g.write({ [`${WORKER}/main.ts`]: "x\n", "infra/docs/vault.md/a.tf": "x\n" });
    g.commit("2026-10-20");
    const r = await run(g);
    expect(r).toMatchObject({ others: 1, pages: [{ id: "open" }] });
    expect(JSON.stringify(r.pages)).not.toContain("vault");
  });
});

describe("a folder that held the pages before the change, or holds them after it", () => {
  const at = (root: string) => `format: 1\nknowledge_root: ${root}\ngithub:\n  org: acme\n  repo: acme/shop\n`;
  const pages = (root: string, hidden: number) => ({
    [`${root}/open.md`]: page({ id: "open", title: "Open", ...names(WORKER) }, "# O\n"),
    ...Object.fromEntries(Array.from({ length: hidden }, (_, i) => [`${root}/k${i}.md`, page({ id: `sec-k${i}`, acl: "security" }, `# Hidden ${i}\n\n${LONG(`hidden ${i}`)}`)])),
  });
  /** The pages moved from one folder to another, with `hidden` of them that not everyone can see, and `more` changed. */
  async function moved(from: string, to: string, hidden: number, more: Record<string, string> = {}, before: Record<string, string> = {}) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-folder-")));
    roots.push(root);
    const g = gitAt(root);
    g.write({ ".knowledge/config.yaml": at(from), CODEOWNERS: `/${from}/ @acme/platform\n`, ...CODE, ...pages(from, hidden), ...before });
    g.commit("2026-10-15");
    g.git(["checkout", "-q", "-b", "change"]);
    g.git(["rm", "-rq", from, ...Object.keys(before).filter((p) => !p.startsWith(`${from}/`))]);
    g.write({ ".knowledge/config.yaml": at(to), CODEOWNERS: `/${to}/ @acme/platform\n`, ...pages(to, hidden), ...more });
    g.commit("2026-10-20");
    const r = await run(g);
    return { pages: r.pages.map((p) => p.files), text: formatAffected(r), notes: annotateAffected(r) };
  }

  it("counts none of them, and names none: how many pages are hidden changes nothing", async () => {
    const more = { [`${WORKER}/main.ts`]: "x\n" };
    const files = [{ path: WORKER, change: "changed", named_in: "sources", files: 1, first: `${WORKER}/main.ts` }];
    const [none, three] = [await moved(`${WORKER}/docs`, "docs", 0, more), await moved(`${WORKER}/docs`, "docs", 3, more)];
    expect(none.pages).toEqual([files]);
    expect(three).toEqual(none);
    // With nothing else changed in it, there's nothing to tell.
    expect((await moved(`${WORKER}/docs`, "docs", 2)).pages).toEqual([]);
  });

  it("nor one taken away from there, or a file that's a page now where it moved to", async () => {
    const page1 = page({ id: "sec-a", acl: "security" }, LONG("a hidden page"));
    expect((await moved(`${WORKER}/docs`, "docs", 0, {}, { [`${WORKER}/docs/a.md`]: page1 })).pages).toEqual([]);
    expect((await moved(`${WORKER}/docs`, "docs", 0, { "docs/a.md": page1 }, { [`${WORKER}/a.md`]: page1 })).pages).toEqual([]);
    // Moved anywhere else, it's one of the folder's files.
    expect((await moved(`${WORKER}/docs`, "docs", 0, { "scripts/a.md": page1 }, { [`${WORKER}/a.md`]: page1 })).pages).toEqual([[{ path: WORKER, change: "changed", named_in: "sources", files: 1 }]]);
  });

  it("nor of a page's folder in it where the knowledge base is a folder of the repository", async () => {
    const build = async (hidden: number) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-folder-")));
      roots.push(root);
      const g = gitAt(root);
      const kbFiles = (text: string) => Object.fromEntries(Object.entries({ ".knowledge/config.yaml": at("docs"), CODEOWNERS: "/docs/ @acme/platform\n", "docs/open.md": page({ id: "open", ...names(WORKER) }, "# O\n"), ...Object.fromEntries(Array.from({ length: hidden }, (_, i) => [`docs/k${i}.md`, page({ id: `sec-k${i}`, acl: "security" }, text)])) }).map(([p, t]) => [`${WORKER}/kb/${p}`, t]));
      g.write({ ...CODE, ...kbFiles("# One\n") });
      g.commit("2026-10-15");
      g.git(["checkout", "-q", "-b", "change"]);
      g.write({ ...kbFiles("# Two\n"), [`${WORKER}/main.ts`]: "x\n" });
      g.commit("2026-10-20");
      return (await affected(join(root, WORKER, "kb"), { base: "main", now: NOW })).pages.map((p) => p.files);
    };
    expect(await build(0)).toEqual([[{ path: WORKER, change: "changed", named_in: "sources", files: 1, first: `${WORKER}/main.ts` }]]);
    expect(await build(3)).toEqual(await build(0));
  });
});

describe("the pages that describe a file", () => {
  const TOKEN = { DOCSWORTH_NO_GH_CLI: "1", GITHUB_TOKEN: "gho_madeup" };
  const g = shop({
    ...SERVICE,
    "file.md": [{ id: "file", ...names("services", `${WORKER}/main.ts`) }, "# F\n"],
    "near.md": [{ id: "near", ...names("services", WORKER) }, "# N\n"],
    "text.md": [{ id: "text" }, "`services/worker/main.ts`\n"],
    "theirs.md": [{ id: "theirs", sources: [src(WORKER, C1, "acme/other")] }, "# T\n"],
  });
  const at = (file: string) => join(g.root, file);

  it("are those that name its folder too, after those that name it, and say which folder", async () => {
    const r = await describes(g.root, at(`${WORKER}/main.ts`), NOW);
    expect(r.pages.map((p) => [p.id, p.named_in, p.folder, p.agents_told])).toEqual([
      ["file", "sources", undefined, true],
      ["near", "sources", WORKER, true],
      ["worker", "sources", WORKER, true],
      ["text", "text", undefined, true],
    ]);
    expect(formatDescribes(r)).toContain("  docs/worker.md: The worker (platform, verified 2026-10-15), which names services/worker/ in its sources");
    // One that isn't there yet is in the folder all the same.
    expect((await describes(g.root, at(`${WORKER}/new/a.ts`), NOW)).pages.map((p) => [p.id, p.folder])).toEqual([["file", "services"], ["near", WORKER], ["worker", WORKER]]);
    expect((await describes(g.root, at("services/worker-2/main.ts"), NOW)).pages.map((p) => p.id)).toEqual(["file", "near"]);
  });

  it("an agent is told of them once a session for each folder, however many of its files it changes", async () => {
    const heard: string[] = [];
    const once = (folder: string) => !heard.includes(folder) && heard.push(folder) > 0;
    const told = (file: string, first: typeof once | undefined = once) => agentSentence(g.root, at(file), NOW, TOKEN, undefined, first);
    expect(await told(`${WORKER}/lib/retry.ts`)).toBe(
      "3 pages in your team's knowledge base describe the folder of `services/worker/lib/retry.ts`. They may say why the file is as it is, so check a change to it against them: Docsworth's `search` with that path gives them first.",
    );
    expect(heard).toEqual([at("services"), at(WORKER)]);
    expect(await told(`${WORKER}/lib/queue.ts`)).toBeNull();
    // A page that names the file is told of still, alone.
    expect(await told(`${WORKER}/main.ts`)).toMatch(/^2 pages in your team's knowledge base describe `services\/worker\/main\.ts`\. /);
    // A hook that can't say what the session has heard is told of none.
    expect(await agentSentence(g.root, at(`${WORKER}/lib/retry.ts`), NOW, TOKEN)).toBeNull();
  });

  it("and once where the page also names a file in it by the end of its path, which an agent isn't told by", async () => {
    const both = shop({ "worker.md": [{ id: "worker", ...names(WORKER) }, "Retries are in `lib/retry.ts` and `lib/queue.ts`, and it starts in `services/worker/main.ts`.\n"] });
    const heard = new Set<string>();
    const told = (file: string) => agentSentence(both.root, join(both.root, file), NOW, TOKEN, undefined, (folder) => !heard.has(folder) && Boolean(heard.add(folder)));
    const by = async (file: string) => (await describes(both.root, join(both.root, file), NOW)).pages.map((p) => [p.named_in, p.folder, p.agents_told]);
    expect([await by(`${WORKER}/lib/retry.ts`), await by(`${WORKER}/main.ts`)]).toEqual([[["sources", WORKER, true]], [["text", undefined, true]]]);
    expect(await told(`${WORKER}/lib/retry.ts`)).toContain("describes the folder of `services/worker/lib/retry.ts`");
    expect(await told(`${WORKER}/lib/queue.ts`)).toBeNull();
    // By its whole path it's the file itself that's named.
    expect(await told(`${WORKER}/main.ts`)).toContain("describes `services/worker/main.ts`");
  });

  it("a folder of that name in another repository costs an edit no load of the pages", async () => {
    const other = shop({ "theirs.md": [{ id: "theirs", sources: [src("scripts", C1, "acme/other")] }, "# T\n"] });
    // Loading them fails now, so an answer is one given without.
    other.remove("CODEOWNERS");
    other.write({ "CODEOWNERS/x": "" });
    await expect(agentSentence(other.root, join(other.root, "scripts/deploy.sh"), NOW, TOKEN, undefined, () => true)).resolves.toBeNull();
    other.write({ "docs/ours.md": page({ id: "ours", ...names("scripts") }, "# O\n") });
    await expect(agentSentence(other.root, join(other.root, "scripts/deploy.sh"), NOW, TOKEN, undefined, () => true)).rejects.toThrow("EISDIR");
  });
});

// ---- What agents and the web app are told ----

describe("the service", () => {
  const who = { mode: "github" as const, login: "ana", teams: new Set<string>(), repoAccess: true, canWrite: true };
  function service(sources: Source[], fake: FakeSourceRepos, fm: Record<string, unknown> = {}) {
    const k = kb();
    k.put("2026-10-01", { [A]: doc("a", "It pays people out.\n", { sources, ...fm }) });
    const s = new KnowledgeService(k.root, { get: async () => who, fresh: async () => who, github: new GitHubClient("ana", { fetch: fake.fetch, sleep: async () => {} }) }, () => NOW);
    cleanups.push(() => s.close());
    return s;
  }

  it("`read` names a folder that changed, says it's one, and what to make of it; a file is told as it was", async () => {
    const t = onGitHub(IN_IT, { ...IN_IT, [`${WORKER}/main.ts`]: "2", "README.md": "2" });
    const both = await service([src(WORKER, t.pin), src("README.md", t.pin)], t.fake, { source_of_truth: "code" }).read({ id: "a" }) as ReadPage;
    expect(both.changed_sources).toEqual([{ ...src(WORKER, t.pin), folder: true, change: "modified" }, { ...src("README.md", t.pin), change: "modified" }]);
    expect(both.source_of_truth).toEqual({ where: "code", files: [{ repo: "acme/shop", path: WORKER, folder: true }, { repo: "acme/shop", path: "README.md" }] });
    expect(both.note).toContain("One with `folder: true` is a folder: look at what changed in it, since much of it may have nothing to do with the page.");
    const file = await service([src("README.md", t.pin)], t.fake).read({ id: "a" }) as ReadPage;
    expect(file.changed_sources).toEqual([{ ...src("README.md", t.pin), change: "modified" }]);
    expect(file.note).not.toContain("folder");
  });

  it("`ui_sources` says it's a folder, and `ui_source_change` why it has no lines to show", async () => {
    const t = onGitHub(IN_IT, { ...IN_IT, [`${WORKER}/main.ts`]: "2" });
    const s = service([src(WORKER, t.pin)], t.fake);
    const row = { repo: "acme/shop", path: WORKER, commit: t.pin.slice(0, 7), folder: true, state: "changed", change: "modified", compare_url: t.compare };
    expect(await s.uiSources({ id: "a" })).toMatchObject({ checked: true, sources: [row] });
    expect(await s.uiSourceChange({ id: "a", source: 0 })).toMatchObject({ ...row, why: "it's a folder, and GitHub's comparison shows which of its files changed" });
  });

  it("`search` with a file's path finds the page that names its folder, after one that names the file, and the folder's own path does", async () => {
    const k = kb();
    k.put("2026-10-01", {
      [A]: doc("folder", "It pays people out.\n", { sources: [src(WORKER)] }),
      "knowledge/b.md": doc("file", "It waits between tries.\n", { sources: [src(`${WORKER}/main.ts`)] }),
      "knowledge/c.md": doc("words", "Services: the worker, main ts, services worker main ts.\n"),
      "knowledge/d.md": doc("other", "Another one.\n", { sources: [src("services/work")] }),
    });
    const s = new KnowledgeService(k.root, { get: async () => who, fresh: async () => who, github: null }, () => NOW);
    cleanups.push(() => s.close());
    const found = async (query: string) => (await s.search({ query })).results.map((r) => r.id);
    expect(await found(`${WORKER}/main.ts`)).toEqual(["file", "folder", "words"]);
    expect((await found(`${WORKER}/lib/x.ts`))[0]).toBe("folder");
    for (const asked of [WORKER, `${WORKER}/`]) expect((await found(asked))[0], asked).toBe("folder");
  });

  it("neither that nor `describes` finds a page by a folder whose path is a hidden page's for the reader", async () => {
    const HIDDEN = "infra/knowledge/keys.md"; // a folder all the same
    const k = kb("format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n");
    k.put("2026-10-01", {
      [A]: doc("open", "Rotate them.\n", { sources: [HIDDEN, "infra/plain"].map((path) => src(path, C1, "acme/knowledge")) }),
      "knowledge/b.md": doc("words", "Infra, knowledge, keys, main tf, infra knowledge keys main tf.\n"),
      "knowledge/keys.md": doc("sec-keys", "# K\n", { acl: "security" }),
    });
    const as = (teams: string[]) => {
      const reader = { ...who, teams: new Set(teams) };
      const s = new KnowledgeService(k.root, { get: async () => reader, fresh: async () => reader, github: null }, () => NOW);
      cleanups.push(() => s.close());
      return s.search({ query: `${HIDDEN}/main.tf` }).then((r) => r.results.map((x) => x.id));
    };
    expect(await as(["security"])).toEqual(["open", "words", "sec-keys"]);
    expect(await as([])).toEqual(["words"]);
    // `describes` answers for a reader on no team.
    const by = async (file: string) => (await describes(k.root, join(k.root, file), NOW)).pages.map((p) => p.id);
    expect([await by("infra/plain/main.tf"), await by(`${HIDDEN}/main.tf`)]).toEqual([["open"], []]);
  });
});

it("git's id for a folder is what the fake GitHub's stands for: it changes with anything in it, and with nothing else", () => {
  const g = shop({});
  const id = (path: string) => execFileSync("git", ["-C", g.root, "rev-parse", `HEAD:${path}`], { encoding: "utf8" }).trim();
  const before = id(WORKER);
  g.write({ "services/worker-2/main.ts": "x\n" });
  g.commit("2026-10-20");
  expect(id(WORKER)).toBe(before);
  g.write({ [`${WORKER}/lib/retry.ts`]: "x\n" });
  g.commit("2026-10-21");
  expect(id(WORKER)).not.toBe(before);
});
