import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { CommentStore } from "../src/core/comment-store.js";
import { noComments, type StoredComment } from "../src/core/comments.js";
import { GitHubClient } from "../src/core/github.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { KnowledgeService, resetSourceCaches } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeSourceRepos } from "./fake-source-repos.js";
import { fixedIdentity, makeRepo, page } from "./helpers.js";

// How long a flag has waited, where people see it: the overview's list of pages whose files changed
// (`ui_source_changes`), its problem reports, and `docsworth stale`.

const cleanups: (() => unknown)[] = [];
beforeEach(() => resetSourceCaches());
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** By the clock GitHub's record is kept by: it goes back a year. */
const NOW = new Date();
const day = (ago: number) => new Date(NOW.getTime() - ago * 86_400_000).toISOString().slice(0, 10);
const at = (ago: number) => ({ at: `${day(ago)}T12:00:00Z` });
const CONFIG = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n";
const who = (...teams: string[]): Identity => ({ mode: "github", login: "ana", teams: new Set(teams), repoAccess: true, canWrite: true });

/** Files that changed 60, 20 and 5 days ago, one that didn't, and a page for each. */
function world(more: Record<string, string> = {}) {
  const fake = new FakeSourceRepos();
  fake.add("acme/knowledge", { id: 1 });
  fake.add("acme/infra", { id: 2 });
  const files = { "a.sh": "1", "b.sh": "1", "c.sh": "1", "same.sh": "1" };
  const old = fake.commit("acme/infra", files, undefined, at(200));
  fake.commit("acme/infra", { ...files, "a.sh": "2" }, undefined, at(60));
  fake.commit("acme/infra", { ...files, "a.sh": "2", "b.sh": "2" }, undefined, at(20));
  fake.commit("acme/infra", { ...files, "a.sh": "2", "b.sh": "2", "c.sh": "2" }, undefined, at(5));
  const names = (...paths: string[]) => ({ last_verified: day(100), review_every: "1y", sources: paths.map((path) => ({ repo: "acme/infra", path, commit: old })) });
  const repo = makeRepo(
    {
      "knowledge/index.md": page({ id: "index", title: "Index", last_verified: day(100) }),
      "knowledge/late.md": page({ id: "late", title: "Late", ...names("b.sh") }),
      "knowledge/both.md": page({ id: "both", title: "Both", ...names("c.sh", "a.sh", "same.sh") }),
      "knowledge/same.md": page({ id: "same", title: "Same", ...names("same.sh") }),
      "knowledge/draft.md": page({ id: "draft", title: "Draft", ...names("c.sh"), status: "draft" }),
      "knowledge/retired.md": page({ id: "retired", ...names("a.sh"), status: "deprecated" }),
      "knowledge/keys.md": page({ id: "keys", title: "Keys", ...names("a.sh"), acl: "security" }),
      "knowledge/naming.md": page({ id: "naming", title: "See [it](keys.md)", ...names("a.sh") }),
      "knowledge/theirs.md": page({ id: "theirs", ...names("a.sh"), owner_team: "payments" }),
      ...more,
    },
    { config: CONFIG, codeowners: "/knowledge/ @acme/platform\n/knowledge/theirs.md @acme/payments\n" },
  );
  cleanups.push(repo.cleanup);
  const service = (as: Identity, github: GitHubClient | null = new GitHubClient("ana", { fetch: fake.fetch, sleep: async () => {} })) => {
    const s = new KnowledgeService(repo.root, { get: async () => as, fresh: async () => as, github }, () => NOW);
    cleanups.push(() => s.close());
    return s;
  };
  return { fake, repo, service, old, names };
}
type Rows = { checked: true; pages: { id: string; changed: number; waiting: unknown }[]; total: number; others: number; unchecked: number };
const rows = (r: unknown) => (r as Rows).pages.map((p) => [p.id, p.changed, p.waiting]);
const taint = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted];

describe("ui_source_changes", () => {
  it("lists the caller's teams' pages, the longest waiting first, with how many of their files changed and since when", async () => {
    const r = await world().service(who("platform")).uiSourceChanges();
    expect(rows(r)).toEqual([
      ["both", 2, { since: day(60), days: 60 }],
      ["naming", 1, { since: day(60), days: 60 }],
      ["late", 1, { since: day(20), days: 20 }],
      ["draft", 1, { since: day(5), days: 5 }],
    ]);
    expect(r).toMatchObject({ checked: true, total: 4, others: 0, unchecked: 0 });
    // Which file it was is the page's own to say.
    expect(JSON.stringify(r)).not.toMatch(/\.sh|infra/);
  });

  it("shows unasked only what stops no save, counts the rest, and taints with them once they're asked for", async () => {
    const s = world().service(who("platform", "security"));
    const r = await s.uiSourceChanges({ limit: 1 });
    expect(rows(r).map(([id]) => id)).toEqual(["both"]);
    // A page of security's, and one whose title names it.
    expect(r).toMatchObject({ total: 3, others: 2 });
    expect(JSON.stringify(r)).not.toMatch(/keys/i);
    expect(taint(s)).toEqual([]);
    expect(rows(await s.uiSourceChanges({ all: true })).map(([id]) => id)).toEqual(["both", "keys", "naming", "late", "draft"]);
    expect(taint(s)).toEqual(["security"]);
  });

  it("says nothing of a page its reader can't see, whose team it is or not", async () => {
    // Payments owns it, and its `acl` is security's: with `all` or without, it's neither listed nor counted for payments.
    const w = world();
    writeFileSync(join(w.repo.root, "knowledge/theirs.md"), page({ id: "theirs", ...w.names("a.sh"), owner_team: "payments", acl: "security" }));
    for (const args of [{}, { all: true }]) expect(await w.service(who("payments")).uiSourceChanges(args)).toEqual({ checked: true, pages: [], total: 0, others: 0, unchecked: 0 });
    expect(rows(await w.service(who("payments", "security")).uiSourceChanges({ all: true })).map(([id]) => id)).toEqual(["theirs"]);
    expect(await world().service(who("security")).uiSourceChanges({ all: true })).toEqual({ checked: true, pages: [], total: 0, others: 0, unchecked: 0 });
  });

  it("counts what GitHub didn't answer for, and says when it doesn't give a day", async () => {
    const w = world({ "knowledge/bad.md": page({ id: "bad", sources: "x", last_verified: day(100) }) });
    w.fake.fail = (_, path) => (path.endsWith("/activity") ? { status: 403, json: { message: "no" } } : null);
    const r = await w.service(who("platform")).uiSourceChanges();
    expect(rows(r)).toEqual([["both", 2, null], ["draft", 1, null], ["late", 1, null], ["naming", 1, null]]);
    expect(r).toMatchObject({ unchecked: 1 });
    resetSourceCaches();
    w.fake.fail = () => ({ status: 503, json: {} });
    expect(await w.service(who("platform")).uiSourceChanges()).toMatchObject({ pages: [], unchecked: 8 });
    // Those on a page it wouldn't list unasked too, or it would look as if none had changed.
    resetSourceCaches();
    const theirs = world({ "knowledge/theirs.md": page({ id: "theirs", acl: "payments", owner_team: "payments", last_verified: day(100), sources: [{ repo: "acme/infra", path: "a.sh", commit: "a".repeat(40) }] }) });
    theirs.fake.fail = () => ({ status: 503, json: {} });
    expect(await theirs.service(who("payments")).uiSourceChanges()).toEqual({ checked: true, pages: [], total: 0, others: 0, unchecked: 1 });
  });

  it("reads no file whose path names a page its reader can't see, on whichever page names it", async () => {
    const path = "backup/knowledge/keys.md";
    const w = world();
    const old = w.fake.commit("acme/knowledge", { [path]: "1" }, undefined, at(90));
    w.fake.commit("acme/knowledge", { [path]: "2" }, undefined, at(30));
    writeFileSync(join(w.repo.root, "knowledge/own.md"), page({ id: "own", title: "Own", last_verified: day(100), review_every: "1y", sources: [{ repo: "acme/knowledge", path, commit: old }] }));
    const of = async (...teams: string[]) => (await w.service(who("platform", ...teams)).uiSourceChanges({ all: true })) as Rows;
    const [seen, hidden] = [await of("security"), await of()];
    expect(rows(seen)).toContainEqual(["own", 1, { since: day(30), days: 30 }]);
    expect(rows(hidden).map(([id]) => id)).not.toContain("own");
    expect([seen.unchecked, hidden.unchecked]).toEqual([0, 1]);
  });

  it("isn't looked for with no GitHub to ask", async () => {
    const w = world();
    expect(await w.service(who("platform"), null).uiSourceChanges()).toEqual({ checked: false, why: expect.stringMatching(/^reading sources needs GitHub mode/) });
    expect(w.fake.requests).toEqual([]);
  });
});

describe("the overview's problem reports", () => {
  it("say how long the first has waited: since it was opened again, or the page was verified, where that's later", async () => {
    const report = (n: number, ago: number, over: Partial<StoredComment> = {}): StoredComment => ({ id: `${n}`.padStart(16, "0"), by: { name: "Sam" }, at: `${day(ago)}T10:00:00.000Z`, acl: "internal", text: "It hung.", problem: true, ...over });
    const repo = makeRepo({ "knowledge/a.md": page({ id: "a", title: "A", last_verified: day(80) }), "knowledge/b.md": page({ id: "b", title: "B", last_verified: day(3) }), "knowledge/c.md": page({ id: "c", title: "C", last_verified: day(80) }), "knowledge/d.md": page({ id: "d", title: "D" }) });
    cleanups.push(repo.cleanup);
    const store = new CommentStore(repo.root);
    store.writeLocal("a", { ...noComments("a"), comments: [report(2, 9), report(1, 13), report(3, 30, { problem: undefined })] });
    store.writeLocal("b", { ...noComments("b"), comments: [report(1, 13)] });
    store.writeLocal("c", { ...noComments("c"), comments: [report(1, 40, { resolved: [{ by: { name: "Bo" }, at: `${day(20)}T10:00:00.000Z`, acl: "internal" }] }), report(2, 7, { reply_to: `${1}`.padStart(16, "0"), problem: undefined })] });
    store.writeLocal("d", { ...noComments("d"), comments: [report(1, 13, { problem: undefined })] });
    const local: Identity = { ...LOCAL_IDENTITY, login: "Ana", teams: new Set(["platform"]) };
    const s = new KnowledgeService(repo.root, fixedIdentity(local), () => NOW);
    cleanups.push(() => s.close());
    const o = (await s.uiOverview()) as { open_comments: { id: string; problems?: number; problems_waiting?: unknown }[] };
    expect(Object.fromEntries(o.open_comments.map((c) => [c.id, [c.problems, c.problems_waiting]]))).toEqual({
      a: [2, { since: day(13), days: 13 }],
      b: [1, { since: day(3), days: 3 }],
      c: [1, { since: day(7), days: 7 }],
      d: [undefined, undefined],
    });
  });
});

describe("docsworth stale", () => {
  it("says of each changed source when that was, and gives each flag's wait with --json", async () => {
    const w = world({ "knowledge/due.md": page({ id: "due", last_verified: day(100), review_every: "30d" }) });
    const gh = new FakeGitHub("acme/knowledge", "acme", { tok: { login: "ana", teams: ["platform"], push: true } });
    gh.sources = w.fake;
    const api = await gh.listen();
    cleanups.push(() => gh.close());
    const home = mkdtempSync(join(tmpdir(), "docsworth-stale-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const stale = (...args: string[]) =>
      new Promise<string>((done) => {
        let out = "";
        const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "stale", w.repo.root, ...args], { env: { PATH: process.env.PATH ?? "", HOME: home, DOCSWORTH_NO_GH_CLI: "1", GITHUB_TOKEN: "tok", DOCSWORTH_GITHUB_API_URL: api }, stdio: ["ignore", "pipe", "inherit"] });
        child.stdout.on("data", (d: Buffer) => (out += d));
        child.on("close", () => done(out));
      });
    const [text, json] = await Promise.all([stale(), stale("--json")]);
    expect(text).toMatch(new RegExp(`source +late +@platform +acme/infra/b\\.sh changed since ${w.old.slice(0, 7)} \\(20 days ago, on ${day(20)}\\): https://`));
    const entries = JSON.parse(json) as { id: string; reason: string; waiting?: unknown; sources?: { path: string; changed_on: unknown }[] }[];
    const of = (id: string) => entries.find((e) => e.id === id)!;
    expect(of("due")).toMatchObject({ reason: "overdue", waiting: { since: day(70), days: 70 } });
    expect(of("both")).toMatchObject({ waiting: { since: day(60), days: 60 }, sources: [{ path: "c.sh", changed_on: { day: day(5) } }, { path: "a.sh", changed_on: { day: day(60) } }] });
  }, 60_000);
});
