import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { parseRecord, recordPath, RECORDS_BRANCH } from "../src/core/verifications.js";
import { htmlUrls } from "../src/core/move-folder.js";
import { gitTreeOf } from "../src/core/writes.js";
import type { FakeGitHub } from "./fake-github.js";
import { bestInTurns, NOW, page } from "./helpers.js";
import { png } from "./image-fixtures.js";
import { writePathFixture } from "./write-path-fixture.js";

// ui_move_folder on GitHub: every page of a folder the caller can see, with its attachments, and the
// links to them, in one pull request, after a preview that writes nothing. That a hidden page changes
// none of it: move-folder.property.test.ts. In a folder on disk: move-folder-local.test.ts.

let gh: FakeGitHub;
let f: ReturnType<typeof writePathFixture>;
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  expect(gh?.violations ?? []).toEqual([]);
});

const devex = (id: string, body: string, fm: Record<string, unknown> = {}) => page({ id, title: id, owner_team: "devex", ...fm }, body);
/** knowledge/hb: links between its pages, out of it, in to it, to an attachment and to a file that's nobody's. */
const HB = {
  "knowledge/hb/index.md": devex("hb", "# HB\n\n[a](a.md) [deep](more/deep.md) [terms](../glossary.md) [here](./)\n"),
  "knowledge/hb/a.md": devex("hb-a", "# A\n\n[b](./b.md) ![x](a.assets/x.png)\n"),
  "knowledge/hb/b.md": devex("hb-b", "# B\n\n![p](img/pic.png)\n"),
  "knowledge/hb/more/deep.md": devex("hb-deep", "# Deep\n\n[up](../a.md#a) [all](..)\n"),
  "knowledge/hb/img/pic.png": "a picture",
  "knowledge/guides/out.md": devex("g-out", "# Out\n\n[hb](../hb/) [a](../hb/a.md?x=1#a) [terms](../glossary.md)\n"),
};
const SECRET = page({ id: "hb-secret", title: "Secret plan", acl: "security", owner_team: "devex" }, "# S\n\n[a](a.md)\n");

function setup(extra: Record<string, string> = {}) {
  f = writePathFixture({ ...HB, ...extra });
  gh = f.gh;
  cleanups.push(f.cleanup);
  f.both("knowledge/hb/a.assets/x.png", png() as unknown as string);
  gh.requests.length = 0;
}
type Preview = Extract<Awaited<ReturnType<KnowledgeService["uiMoveFolder"]>>, { preview: true }>;
type Moved = Extract<Awaited<ReturnType<KnowledgeService["uiMoveFolder"]>>, { pr_number: number }>;
const HERE = { from: "hb", to: "team/handbook" };
const show = async (s: KnowledgeService, args: Partial<Parameters<KnowledgeService["uiMoveFolder"]>[0]> = {}) => {
  const r = await s.uiMoveFolder({ ...HERE, ...args });
  if (!("preview" in r)) throw new Error("a preview was expected");
  return r as Preview;
};
/** Preview, then move exactly what it showed. */
const move = async (s: KnowledgeService, args: Partial<Parameters<KnowledgeService["uiMoveFolder"]>[0]> = {}) => {
  const { seen } = await show(s, args);
  const r = await s.uiMoveFolder({ ...HERE, reason: "It's the team's now", ...args, seen });
  if (!("pr_number" in r)) throw new Error(`a pull request was expected, not ${JSON.stringify(r)}`);
  return r as Moved;
};
const refusal = (p: Promise<unknown>) => p.then((v) => v, (e: { code?: string; message: string }) => ({ code: e.code, message: e.message }));
const writes = () => gh.requests.filter((r) => r.method !== "GET");
const branches = () => [...gh.branches.keys()];
const tainted = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();

describe("the preview", () => {
  it("says what would move, and writes nothing", async () => {
    setup();
    const r = await show(f.service("alice"));
    expect(r).toMatchObject({ preview: true, from: "hb", to: "team/handbook", ready: true, reload: false, others: 0, attachments: 1, linking_others: 0, files: 11, teams: ["devex"], problems: [], problems_others: 0, owners: null });
    expect(r.pages).toEqual([
      { id: "hb-a", title: "hb-a", path: "hb/a.md", to: "team/handbook/a.md" },
      { id: "hb-b", title: "hb-b", path: "hb/b.md", to: "team/handbook/b.md" },
      { id: "hb", title: "hb", path: "hb/index.md", to: "team/handbook/index.md" },
      { id: "hb-deep", title: "hb-deep", path: "hb/more/deep.md", to: "team/handbook/more/deep.md" },
    ]);
    expect(r.linking).toEqual([{ id: "g-out", title: "g-out" }]);
    expect(r.prs).toEqual({ checked: true, list: [], others: 0, truncated: false });
    expect(writes()).toEqual([]);
    expect(branches()).toEqual(["main"]);
  });

  it("names internal pages alone and taints nothing; with `all`, every page they can see, and taints", async () => {
    setup({ "knowledge/hb/secret.md": SECRET });
    const s = f.service("sam");
    const r = await show(s);
    expect(r.pages.map((p) => p.id)).not.toContain("hb-secret");
    expect(r).toMatchObject({ others: 1, reload: false });
    expect(JSON.stringify(r)).not.toMatch(/secret/i);
    expect(tainted(s)).toEqual([]);
    const all = await show(s, { all: true });
    expect(all.pages.map((p) => p.id)).toContain("hb-secret");
    expect(all).toMatchObject({ others: 0, reload: true, seen: r.seen });
    expect(tainted(s)).toEqual(["security"]);
  });

  it("lists the open Docsworth PRs on the pages that move, and why it couldn't", async () => {
    setup({ "knowledge/hb/secret.md": SECRET });
    const { pr_number: n } = (await f.service("alice").proposeEdit({ id: "hb-a", append: "More.", reason: "r" })) as { pr_number: number };
    await f.service("alice").proposeEdit({ id: "glossary", append: "More.", reason: "r" });
    const { pr_number: s } = (await f.service("sam").proposeEdit({ id: "hb-secret", append: "More.", reason: "r" })) as { pr_number: number };
    expect((await show(f.service("alice"))).prs).toEqual({ checked: true, list: [{ number: n, url: `https://github.com/acme/knowledge/pull/${n}`, kind: "propose", yours: true }], others: 0, truncated: false });
    expect((await show(f.service("sam"))).prs).toMatchObject({ list: [{ number: n, yours: false }], others: 1 });
    expect((await show(f.service("sam"), { all: true })).prs).toMatchObject({ list: [{ number: s, yours: true }, { number: n }], others: 0 });
    // One that only adds a page's attachment is on that page.
    f.both("knowledge/hb/b.md", `${gh.file("knowledge/hb/b.md")}![y](b.assets/y.png)\n`);
    const { pr_number: y } = (await f.service("alice").proposeEdit({ id: "hb-b", attachments: [{ name: "y.png", data: png().toString("base64") }], reason: "r" })) as { pr_number: number };
    expect((await show(f.service("alice"))).prs).toMatchObject({ list: [{ number: y }, { number: n }] });
    gh.users.alice!.noPulls = true;
    const r = await show(f.service("alice"));
    expect(r).toMatchObject({ ready: true, prs: { checked: false, why: expect.stringContaining("can't read pull requests") } });
  });
});

describe("while the preview is read", () => {
  it("a change to the checkout, which may change who sees a page, stops it", async () => {
    setup();
    let changed = false;
    const fetch: typeof gh.fetch = async (url, init) => {
      if (!changed && String(url).includes("/git/trees/")) {
        changed = true;
        writeFileSync(join(f.root, "knowledge/hb/b.md"), page({ id: "hb-b", title: "hb-b", acl: "security", owner_team: "devex" }, "# B\n"));
        s.reload();
      }
      return gh.fetch(url, init);
    };
    const s = f.service("alice", fetch);
    expect(await refusal(s.uiMoveFolder(HERE))).toEqual({ code: "unavailable", message: "the pages changed while this was read; try again" });
    expect(changed).toBe(true);
  });

  it("and stops the move, where it comes before that is planned: another team owns the place by now", async () => {
    setup();
    let armed = false;
    const fetch: typeof gh.fetch = async (url, init) => {
      if (armed && String(url).includes("/heads/main")) {
        armed = false;
        f.both("CODEOWNERS", `${gh.file("CODEOWNERS")}/knowledge/team/ @acme/sre\n`);
        s.reload();
      }
      return gh.fetch(url, init);
    };
    const s = f.service("alice", fetch);
    const { seen } = await show(s);
    armed = true;
    expect(await refusal(s.uiMoveFolder({ ...HERE, reason: "r", seen }))).toEqual({ code: "unavailable", message: "the pages changed while this was read; try again" });
    expect(armed).toBe(false);
    expect(writes()).toEqual([]);
  });
});

describe("the move", () => {
  it("is one PR: every page with its attachments, each link naming what it named", async () => {
    setup();
    const before = new Map([...gh.branches.get("main")!].map(([p, r]) => [p, r.sha]));
    const r = await move(f.service("alice"));
    expect(r).toMatchObject({ moved: { pages: 4, attachments: 1, linking: 1 }, branch: expect.stringMatching(/^docsworth\/move\/team-handbook-\d{8}T\d{6}-[0-9a-f]{6}$/) });
    const after = gh.branches.get(r.branch)!;
    const body = (path: string) => gh.file(path, r.branch)!.split("---\n").slice(2).join("---\n");
    expect(body("knowledge/team/handbook/index.md")).toBe("# HB\n\n[a](a.md) [deep](more/deep.md) [terms](../../glossary.md) [here](./)\n");
    expect(body("knowledge/team/handbook/b.md")).toBe("# B\n\n![p](../../hb/img/pic.png)\n");
    expect(body("knowledge/guides/out.md")).toBe("# Out\n\n[hb](../team/handbook/) [a](../team/handbook/a.md?x=1#a) [terms](../glossary.md)\n");
    // Links among pages that move together need no change, so these are the very same files.
    for (const p of ["a.md", "more/deep.md", "a.assets/x.png"]) expect(after.get(`knowledge/team/handbook/${p}`)!.sha).toBe(before.get(`knowledge/hb/${p}`));
    // And nothing else: the picture stays, every other file is as it was.
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p)?.sha).sort();
    expect(changed).toEqual(
      [...["a.assets/x.png", "a.md", "b.md", "index.md", "more/deep.md"].flatMap((p) => [`knowledge/hb/${p}`, `knowledge/team/handbook/${p}`]), "knowledge/guides/out.md"].sort(),
    );
    expect([...after.keys()].filter((p) => p.startsWith("knowledge/hb/"))).toEqual(["knowledge/hb/img/pic.png"]);
  });

  it("cuts a title too long for GitHub, and gives both paths whole in the PR's text", async () => {
    const from = `old/${"a".repeat(80)}/${"a".repeat(40)}`;
    const to = `new/${"b".repeat(80)}/${"b".repeat(40)}`;
    setup({ [`knowledge/${from}/x.md`]: devex("x", "x") });
    const { pr_number } = await move(f.service("alice"), { from, to });
    const opened = gh.pulls.find((p) => p.number === pr_number)!;
    expect(opened.title).toBe(`Move folder: ${from} → ${to}`.slice(0, 249) + "…");
    expect(opened.body).toContain(`\`knowledge/${from}\` → \`knowledge/${to}\``);
  });

  it("says in the PR what moves and why, and that other pages in the folder stay whether or not there are any", async () => {
    setup();
    const { pr_number } = await move(f.service("alice"));
    const pr = gh.pulls.find((p) => p.number === pr_number)!;
    expect(pr.title).toBe("Move folder: hb → team/handbook");
    for (const words of [
      "**Moved:** `knowledge/hb` → `knowledge/team/handbook`: 4 pages and 1 attachment",
      "- `hb-a`, owned by @acme/devex: `knowledge/hb/a.md` → `knowledge/team/handbook/a.md`",
      "**Links updated in:** `knowledge/guides/out.md`",
      "Only pages @alice can see in Docsworth move, with their attachments; anything else in the folder stays.",
      "It's the team's now",
    ])
      expect(pr.body).toContain(words);
  });

  it.each([2, 13, 40])("takes at most 20 requests, for %i pages", async (count) => {
    const many = Object.fromEntries(Array.from({ length: count }, (_, i) => [`knowledge/lots/p${i}.md`, devex(`lots-${i}`, `# P\n\n[next](p${(i + 1) % count}.md) [terms](../glossary.md)\n`)]));
    setup(many);
    const args = { from: "lots", to: "team/lots" };
    const { seen } = await show(f.service("alice"), args);
    gh.requests.length = 0;
    const r = (await f.service("alice").uiMoveFolder({ ...args, reason: "r", seen })) as Moved;
    expect(r.moved.pages).toBe(count);
    expect(gh.requests.length).toBeLessThanOrEqual(20);
    // The texts go in the one tree request, not as a blob each.
    expect(writes().map((w) => w.path.replace(/^.*\/knowledge\//, ""))).toEqual(["git/trees", "git/commits", "git/refs", "pulls"]);
  });

  it("keeps an executable file executable, whether its text changes or not", async () => {
    setup();
    for (const p of ["knowledge/hb/a.md", "knowledge/hb/b.md", "knowledge/guides/out.md"]) {
      gh.push("main", p, gh.file(p)!, "100755");
      chmodSync(join(f.root, p), 0o755);
    }
    const { branch } = await move(f.service("alice"));
    for (const p of ["knowledge/team/handbook/a.md", "knowledge/team/handbook/b.md", "knowledge/guides/out.md"]) expect(gh.branches.get(branch)!.get(p)!.mode, p).toBe("100755");
  });

  it("goes under a folder that's there, beside its pages", async () => {
    setup({ "knowledge/team/handbook/there.md": devex("there", "# T\n\n[a](../../hb/a.md)\n") });
    const { branch } = await move(f.service("alice"));
    expect(gh.file("knowledge/team/handbook/there.md", branch)).toContain("[a](a.md)");
  });

  it("to a path given from the repository's top, as `read` gives a page's, and shown as the one it is", async () => {
    setup();
    const s = f.service("alice");
    const r = await show(s, { to: "knowledge/team/handbook" });
    expect(r).toMatchObject({ to: "team/handbook", seen: (await show(s)).seen });
    const m = await s.uiMoveFolder({ from: "hb", to: r.to, reason: "r", seen: r.seen });
    expect(m).toMatchObject({ to: "team/handbook", moved: { pages: 4 } });
    expect(gh.pulls[0]!.title).toBe("Move folder: hb → team/handbook");
  });

  it("to such a path whatever folders are there", async () => {
    setup({ "knowledge/knowledge/x.md": devex("in-x", "# X\n") });
    expect(await show(f.service("alice"), { to: "knowledge/team/handbook" })).toMatchObject({ to: "team/handbook" });
  });

  it("to a new folder with the root's own name, which it's asked for in full, both times", async () => {
    setup();
    const s = f.service("alice");
    const r = await show(s, { to: "knowledge/knowledge/hb" });
    expect(r).toMatchObject({ to: "knowledge/knowledge/hb", pages: [{ to: "knowledge/hb/a.md" }, {}, {}, {}] });
    expect(await show(s, { to: r.to })).toEqual(r);
  });

  it("commits nothing GitHub stored other than as it was sent", async () => {
    setup();
    const s = f.service("alice");
    const { seen } = await show(s);
    gh.garble = (path, text) => (path.endsWith("index.md") ? text.trimEnd() : text);
    expect(await refusal(s.uiMoveFolder({ ...HERE, reason: "r", seen }))).toEqual({ code: "unavailable", message: "GitHub didn't store the change as it was sent, so nothing was opened; try again" });
    expect(writes().map((w) => w.path.split("/").pop())).toEqual(["trees"]);
    expect(branches()).toEqual(["main"]);
  });

  it("leaves no branch and no PR where any request fails", async () => {
    setup();
    const { seen } = await show(f.service("alice"));
    gh.requests.length = 0;
    await f.service("alice").uiMoveFolder({ ...HERE, reason: "r", seen });
    const calls = gh.requests.map((r) => ({ method: r.method, path: r.path }));
    for (const [i, call] of calls.entries()) {
      setup();
      const again = (await show(f.service("alice"))).seen;
      const nth = calls.slice(0, i).filter((c) => c.method === call.method && c.path.split("?")[0]!.replace(/[0-9a-f]{40}/, "") === call.path.split("?")[0]!.replace(/[0-9a-f]{40}/, "")).length;
      let seenSoFar = 0;
      const same = (path: string) => path.split("?")[0]!.replace(/[0-9a-f]{40}/, "") === call.path.split("?")[0]!.replace(/[0-9a-f]{40}/, "");
      const failing: typeof gh.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if ((init?.method ?? "GET") === call.method && same(path) && seenSoFar++ === nth) return new Response(JSON.stringify({ message: "boom" }), { status: 422 });
        return gh.fetch(url, init);
      };
      const r = await refusal(f.service("alice", failing).uiMoveFolder({ ...HERE, reason: "r", seen: again }));
      expect(r, `${call.method} ${call.path}`).not.toHaveProperty("pr_number");
      expect(branches(), `${call.method} ${call.path}`).toEqual(["main"]);
      expect(gh.pulls, `${call.method} ${call.path}`).toEqual([]);
    }
    expect(calls.length).toBeGreaterThan(7);
  });
});

describe("what was shown is what's sent (R14)", () => {
  it.each([
    ["a page that moves changed", () => f.both("knowledge/hb/b.md", `${gh.file("knowledge/hb/b.md")}More.\n`)],
    ["a page was added to the folder", () => f.both("knowledge/hb/new.md", devex("hb-new", "# New\n"))],
    ["another page now links in", () => f.both("knowledge/guides/two.md", devex("g-two", "[a](../hb/a.md)\n"))],
    ["an attachment was replaced", () => f.both("knowledge/hb/a.assets/x.png", "another picture")],
  ])("%s: nothing is written, and the new preview comes back", async (_, change) => {
    setup();
    const { seen } = await show(f.service("alice"));
    change();
    const r = await f.service("alice").uiMoveFolder({ ...HERE, reason: "r", seen });
    expect(r).toMatchObject({ preview: true, changed: true, ready: true });
    expect((r as Preview).seen).not.toBe(seen);
    expect(writes()).toEqual([]);
    expect(await f.service("alice").uiMoveFolder({ ...HERE, reason: "r", seen: (r as Preview).seen })).toHaveProperty("pr_number");
  });

  it("isn't another folder's, nor another place's", async () => {
    setup();
    const { seen } = await show(f.service("alice"));
    expect(await f.service("alice").uiMoveFolder({ from: "hb", to: "team/other", reason: "r", seen })).toMatchObject({ preview: true, changed: true });
    expect(writes()).toEqual([]);
  });

  it("shows what stops it now, where the same pages would move", async () => {
    setup();
    const { seen } = await show(f.service("alice"));
    // A file that's no page took a name: the pages are as shown.
    gh.push("main", "knowledge/team/handbook/a.assets", "in the way");
    const r = (await f.service("alice").uiMoveFolder({ ...HERE, reason: "r", seen })) as Preview;
    expect(r).toMatchObject({ preview: true, ready: false, seen, problems: ["`team/handbook/a.assets/` already exists on main"] });
    expect(r).not.toHaveProperty("changed");
    expect(writes()).toEqual([]);
  });

  it("needs a reason to write", async () => {
    setup();
    const { seen } = await show(f.service("alice"));
    expect(await refusal(f.service("alice").uiMoveFolder({ ...HERE, reason: "  ", seen }))).toEqual({ code: "invalid", message: "a reason is required" });
  });
});

describe("who may move a folder", () => {
  it("only someone with push access, told before anything else", async () => {
    setup();
    gh.users.bob!.push = false;
    for (const from of ["hb", "not/there"]) expect(await refusal(f.service("bob").uiMoveFolder({ from, to: "team/x" }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("no push access") });
  });

  it("a tab that has read a team's page can't move internal ones, nor change a link in one", async () => {
    setup({ "knowledge/sec/plan.md": page({ id: "sec-plan", acl: "security", owner_team: "devex" }), "knowledge/guides/two.md": devex("g-two", "[plan](../sec/plan.md)\n") });
    const s = f.service("sam");
    const first = await show(s);
    const team = await show(s, { from: "sec", to: "team/sec" });
    await s.read({ id: "sec-plan" });
    expect(await show(s)).toMatchObject({ ready: true, reload: true });
    const refused = { code: "forbidden", message: "this tab read pages restricted to @acme/security, so it can't move pages that others read, or change the links in them: reload it, then move the folder" };
    expect(await refusal(s.uiMoveFolder({ ...HERE, reason: "r", seen: first.seen }))).toEqual(refused);
    // Its own team's page, but for the internal page that links to it.
    expect(await refusal(s.uiMoveFolder({ from: "sec", to: "team/sec", reason: "r", seen: team.seen }))).toEqual(refused);
    expect(writes()).toEqual([]);
    f.both("knowledge/guides/two.md", devex("g-two", "Nothing.\n"));
    expect(await move(s, { from: "sec", to: "team/sec" })).toMatchObject({ moved: { pages: 1, linking: 0 } });
  });
});

describe("what refuses it: all of it, nothing created", () => {
  const problems = async (extra: Record<string, string>, args = {}, who = "alice") => {
    setup(extra);
    const r = await show(f.service(who), args);
    expect(r.ready).toBe(false);
    // And a write of the same is refused, whatever was shown.
    expect(await f.service(who).uiMoveFolder({ ...HERE, ...args, reason: "r", seen: r.seen })).toMatchObject({ preview: true, ready: false });
    expect(writes()).toEqual([]);
    return r;
  };

  it("every problem at once: a name taken, an unwritable name, an attachments directory it can't carry, a link it can't keep", async () => {
    const r = await problems({
      "knowledge/team/handbook/b.md": devex("taken", "x"),
      "knowledge/hb/my page.md": devex("hb-space", "x"),
      "knowledge/hb/b.assets/inner.md": devex("hb-inner", "x"),
      "knowledge/hb/link.md": devex("hb-link", "[x](../../../outside.md)\n"),
      "knowledge/guides/odd.md": devex("g-odd", "[x](../hb/a%23b.md)\n"),
      "knowledge/hb/a#b.md": devex("hb-hash", "x"),
    });
    expect(r.problems.sort()).toEqual(
      [
        "`hb-b`'s attachments directory (`b.assets/`) holds a Markdown file, another `.assets` directory, a link or a submodule, which a move doesn't carry: move it by hand",
        "`hb/a#b.md` can't be written at `team/handbook/a#b.md`: a page's path there is at most 200 letters, digits, `.`, `-`, `_` and `/`. Move that page on its own first",
        "`hb/b.assets/inner.md` can't be written at `team/handbook/b.assets/inner.md`: a page's path there is at most 200 letters, digits, `.`, `-`, `_` and `/`. Move that page on its own first",
        "`hb/my page.md` can't be written at `team/handbook/my page.md`: a page's path there is at most 200 letters, digits, `.`, `-`, `_` and `/`. Move that page on its own first",
        "`team/handbook/b.md` already exists on main",
        "a link in `g-odd` (`../hb/a%23b.md`) can't be rewritten to follow the move: change it first",
        "a link in `hb-link` (`../../../outside.md`) can't be rewritten to follow the move: change it first",
      ].sort(),
    );
  });

  it("a file where a folder would go, said once", async () => {
    setup();
    gh.push("main", "knowledge/team", "a file");
    expect((await show(f.service("alice"))).problems).toEqual(["`team` on main is a file, so nothing can go under it"]);
  });

  it("and as an internal page's where one is stopped by it too, not as a team's", async () => {
    setup({ "knowledge/hb/more/aaa.md": SECRET.replace("[a](a.md)", "") });
    gh.push("main", "knowledge/team/handbook/more", "a file");
    const r = await show(f.service("sam"));
    expect(r.problems).toEqual(["`team/handbook/more` on main is a file, so nothing can go under it"]);
    expect(r.problems_others).toBe(0);
  });

  it("names a team's page only to `all`, and a link to one as its reader sees it", async () => {
    const files = {
      "knowledge/hb/secret.md": SECRET,
      "knowledge/team/handbook/secret.md": devex("taken", "x"),
      // `%23` reads as two files, and the page Docsworth reads there is the security team's.
      "knowledge/hb/a#b.md": page({ id: "hb-hash", acl: "security", owner_team: "devex" }),
      "knowledge/guides/odd.md": devex("g-odd", "[x](../hb/a%23b.md)\n"),
    };
    const counted = await problems(files, {}, "sam");
    expect(JSON.stringify(counted.problems)).not.toMatch(/secret|a#b|a%23b/);
    expect(counted.problems_others).toBeGreaterThan(0);
    const all = await show(f.service("sam"), { all: true });
    expect(all.problems).toContain("`team/handbook/secret.md` already exists on main");
    expect(all.problems.length).toBe(counted.problems.length + counted.problems_others);
    expect(all.problems_others).toBe(0);
    // Alice, who can't see that page, is told of the link as her page shows it.
    expect((await show(f.service("alice"))).problems).toEqual([]);
  });

  it("taints with the page a link it names leads to, where that's all it shows of a team's", async () => {
    // The page that moves is internal, and so is the one whose link can't be kept: that link names the security team's.
    const r = await problems({ "knowledge/hb/odd.md": devex("hb-odd", "[x](../sec/a%23b.md)\n"), "knowledge/sec/a#b.md": page({ id: "sec-hash", acl: "security", owner_team: "devex" }) }, {}, "sam");
    expect(r).toMatchObject({ problems: [], problems_others: 1 });
    const s = f.service("sam");
    await show(s);
    expect(tainted(s)).toEqual([]);
    expect(await show(s, { all: true })).toMatchObject({ problems: ["a link in `hb-odd` (`../sec/a%23b.md`) can't be rewritten to follow the move: change it first"] });
    expect(tainted(s)).toEqual(["security"]);
  });

  it("more than 100 files", async () => {
    const lots = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`knowledge/lots/p${i}.md`, devex(`lots-${i}`, "x")]));
    const r = await problems(lots, { from: "lots", to: "team/lots" });
    expect(r.problems).toEqual(["this would change 102 files, and one move changes at most 100 (two for each page or attachment that moves, one for each page that links in): move its subfolders one at a time"]);
  });

  it("more text than one request carries", async () => {
    const long = `[t](../glossary.md)\n\n${"Some words. ".repeat(87_000)}\n`;
    const lots = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`knowledge/lots/p${i}.md`, devex(`lots-${i}`, long)]));
    const r = await problems(lots, { from: "lots", to: "deep/er/lots" });
    expect(r.problems).toEqual(["this would rewrite 21 MB of text, and one move rewrites at most 20: move its subfolders one at a time"]);
  }, 180_000);

  it("a page that isn't UTF-8 whose links must change; one whose links stay moves as its bytes", async () => {
    setup();
    const latin = Buffer.concat([Buffer.from(devex("hb-latin", "# Caf")), Buffer.from([0xe9]), Buffer.from("\n")]);
    f.both("knowledge/hb/latin.md", latin as unknown as string);
    const r = await move(f.service("alice"));
    expect(gh.fileBytes("knowledge/team/handbook/latin.md", r.branch)!.equals(latin)).toBe(true);
    f.both("knowledge/hb/latin.md", Buffer.concat([latin, Buffer.from("[t](../glossary.md)\n")]) as unknown as string);
    expect((await show(f.service("alice"))).problems).toEqual(["`hb-latin` isn't UTF-8 text, so its links can't be rewritten: save it as UTF-8 first"]);
  });

  it.each([
    ["the root", { from: "." }, { code: "invalid", message: "the knowledge root itself can't be moved" }],
    ["outside the root", { from: "../x" }, { code: "invalid", message: "path must stay inside the knowledge root" }],
    ["a folder that isn't there", { from: "nope" }, { code: "not_found", message: "no directory `nope`" }],
    ["its own path", { to: "hb" }, { code: "invalid", message: "that's the folder's own path" }],
    ["into itself", { to: "hb/more" }, { code: "invalid", message: "a folder can't move into itself, or into a folder it's in" }],
    ["into its parent", { from: "hb/more", to: "hb" }, { code: "invalid", message: "a folder can't move into itself, or into a folder it's in" }],
    ["a path climbing", { to: "../x" }, { code: "invalid", message: expect.stringContaining("a folder's new path must be under the knowledge root") }],
    ["a page's name", { to: "team/x.md" }, { code: "invalid", message: expect.stringContaining("a folder's new path must be under the knowledge root") }],
    ["an attachments directory", { to: "team/x.assets/y" }, { code: "invalid", message: expect.stringContaining("a folder's new path must be under the knowledge root") }],
    ["a trailing slash", { to: "team/x/" }, { code: "invalid", message: expect.stringContaining("a folder's new path must be under the knowledge root") }],
  ])("%s", async (_, args, refused) => {
    setup();
    expect(await refusal(f.service("alice").uiMoveFolder({ ...HERE, ...args }))).toEqual(refused);
  });

  it("a folder of hidden pages alone is one that isn't there", async () => {
    setup({ "knowledge/vault/one.md": page({ id: "v", acl: "security", owner_team: "security" }), "knowledge/bad/one.md": "no frontmatter\n" });
    for (const from of ["vault", "bad", "nope"]) expect(await refusal(f.service("alice").uiMoveFolder({ from, to: "team/x" }))).toEqual({ code: "not_found", message: `no directory \`${from}\`` });
    expect(await refusal(f.service("alice").uiMoveFolder({ from: "vault", to: "../x" }))).toEqual({ code: "not_found", message: "no directory `vault`" });
  });
});

describe("owners (decision 2)", () => {
  it("refuses a place CODEOWNERS gives to others, with the lines that keep each page its team's", async () => {
    setup();
    const r = await show(f.service("alice"), { from: "runbooks", to: "ops/runbooks" });
    expect(r).toMatchObject({ ready: false, problems: [], owners: { file: "CODEOWNERS", pages: 13, others: 0 } });
    expect(r.owners!.lines[0]).toBe("/knowledge/ops/runbooks/ @acme/platform");
    expect(r.owners!.lines.slice(1).sort()).toEqual([
      "/knowledge/ops/runbooks/payments-chargeback-dispute.md @acme/payments",
      "/knowledge/ops/runbooks/payments-refund-failure.md @acme/payments",
      "/knowledge/ops/runbooks/payments-webhook-backlog.md @acme/payments",
      "/knowledge/ops/runbooks/sre-incident-response.md @acme/sre",
      "/knowledge/ops/runbooks/sre-page-escalation.md @acme/sre",
    ]);
    // Sent anyway, nothing is written.
    expect(await f.service("alice").uiMoveFolder({ from: "runbooks", to: "ops/runbooks", reason: "r", seen: r.seen })).toMatchObject({ preview: true, ready: false });
    expect(writes()).toEqual([]);
    // Added, they let it through.
    f.both("CODEOWNERS", `${gh.file("CODEOWNERS")}${r.owners!.lines.join("\n")}\n`);
    expect(await show(f.service("alice"), { from: "runbooks", to: "ops/runbooks" })).toMatchObject({ ready: true, owners: null });
  });

  it("gives a line for each page where the folder's would take another page from its team", async () => {
    setup({ "knowledge/services/hb/there.md": page({ id: "there", owner_team: "payments" }) });
    const r = await show(f.service("alice"), { to: "services/hb" });
    expect(r.owners!.lines).toEqual(["a.md", "b.md", "index.md", "more/deep.md"].map((p) => `/knowledge/services/hb/${p} @acme/devex`));
  });

  it("and where it would take a team's page the mover can see, which the answer doesn't name", async () => {
    setup({ "knowledge/services/hb/there.md": page({ id: "there", acl: "payments", owner_team: "payments" }) });
    gh.users.gita = { login: "gita", teams: ["payments"], push: true };
    // gita is on the payments team; alice isn't, and has the one line, as if that page weren't there.
    const told = await show(f.service("gita"), { to: "services/hb" });
    expect(told.owners).toMatchObject({ others: 0, lines: ["a.md", "b.md", "index.md", "more/deep.md"].map((p) => `/knowledge/services/hb/${p} @acme/devex`) });
    expect(JSON.stringify(told)).not.toContain("there");
    expect((await show(f.service("alice"), { to: "services/hb" })).owners!.lines).toEqual(["/knowledge/services/hb/ @acme/devex"]);
    // So too one that moves, and is its team's there already.
    f.both("knowledge/hb/pay.md", page({ id: "hb-pay", acl: "payments", owner_team: "payments" }));
    f.both("CODEOWNERS", `${gh.file("CODEOWNERS")}/knowledge/team/ @acme/sre\n/knowledge/team/handbook/pay.md @acme/payments\n`);
    const moves = await show(f.service("gita"));
    expect(moves.owners).toMatchObject({ others: 0, lines: ["a.md", "b.md", "index.md", "more/deep.md"].map((p) => `/knowledge/team/handbook/${p} @acme/devex`) });
    expect(JSON.stringify(moves)).not.toContain("pay");
  });

  it("but keeps the one line where it gives such a page to its own team", async () => {
    setup({ "knowledge/hb/secret.md": SECRET });
    f.both("CODEOWNERS", `${gh.file("CODEOWNERS")}/knowledge/team/ @acme/sre\n`);
    expect((await show(f.service("sam"))).owners).toEqual({ file: "CODEOWNERS", pages: 4, others: 1, lines: ["/knowledge/team/handbook/ @acme/devex"] });
  });

  it("counts a team's page, and works the lines out without it unless `all`", async () => {
    setup({ "knowledge/hb/secret.md": SECRET.replace("owner_team: devex", "owner_team: security").replace("id: hb-secret", "id: hb-secret") });
    f.both("CODEOWNERS", `${gh.file("CODEOWNERS")}/knowledge/hb/secret.md @acme/security\n/knowledge/team/ @acme/sre\n`);
    const r = await show(f.service("sam"));
    expect(r.owners).toEqual({ file: "CODEOWNERS", pages: 4, others: 1, lines: ["/knowledge/team/handbook/ @acme/devex"] });
    expect((await show(f.service("sam"), { all: true })).owners).toEqual({ file: "CODEOWNERS", pages: 5, others: 0, lines: ["/knowledge/team/handbook/ @acme/devex", "/knowledge/team/handbook/secret.md @acme/security"] });
  });
});

describe("what it doesn't rewrite, counted (R6)", () => {
  const count = async (files: Record<string, string>, site = true) => {
    setup(files);
    if (site) f.both(".knowledge/config.yaml", `${gh.file(".knowledge/config.yaml")}site_url: https://docs.acme.dev/kb\n`);
    return (await show(f.service("alice"))).left;
  };
  it.each([
    ["raw HTML that names a page that moves", "guides/x.md", '<a href="../hb/a.md">a</a>', 1],
    ["and one that stays", "guides/x.md", '<a href="../glossary.md">a</a>', 0],
    ["raw HTML on a page that moves, to one that stays", "hb/x.md", '<img src="../logo.png"> <a href=../glossary.md>g</a>', 2],
    ["and to one that moves with it", "hb/x.md", '<a href="a.md">a</a> <a href="#top">t</a>', 0],
    ["HTML in code", "guides/x.md", '`<a href="../hb/a.md">`\n\n```\n<a href="../hb/a.md">\n```', 0],
    ["a docs-site URL", "guides/x.md", "[a](https://docs.acme.dev/kb/hb/hb-a) <https://docs.acme.dev/kb/hb/hb-b/#x>", 2],
    ["another site's, and another path's", "guides/x.md", "[a](https://acme.dev/kb/hb/hb-a) [b](https://docs.acme.dev/kbx/hb/hb-a)", 0],
    ["a route from the site's root", "guides/x.md", "[a](/kb/hb/hb-a)", 1],
    ["a relative route", "guides/x.md", "[a](../hb/hb-a)", 1],
    ["one between two that move together, which still leads there", "hb/x.md", '[b](hb-b) [b](./hb-b#x) [b](../hb-b/) <a href="hb-b">b</a>', 0],
    ["but not where it names the folder", "hb/x.md", "[b](../hb/hb-b)", 1],
    ["though it's rewritten where the page has a link that still leads there too", "hb/x.md", "[b](hb-b) [b](../hb/hb-b)", 0],
    ["nor from a page whose own address stays", "hb/x.md", "[b](hb/hb-b)", 1, { slug: "/x" }],
    ["a GitHub URL", "guides/x.md", "[a](https://github.com/acme/knowledge/blob/main/knowledge/hb/a.md#x) [b](https://github.com/acme/knowledge/tree/feature/x/knowledge/hb)", 2],
    ["and another repository's", "guides/x.md", "[a](https://github.com/acme/other/blob/main/knowledge/hb/a.md)", 0],
  ] as [string, string, string, number, Record<string, unknown>?][])("%s", async (_, at, text, links, fm) => {
    expect((await count({ [`knowledge/${at}`]: devex("x", `${text}\n`, fm) })).links).toBe(links);
  });

  it("a page's route on the docs site stays as written on a page that moves with it, and one to a page that stays still names it", async () => {
    // Read from /hb/x, and, where a slash ends the page's address, from /hb/x/.
    setup({ "knowledge/hb/x.md": devex("x", "[b](hb-b) [b](./hb-b#x) [b](../hb-b/) [deep](more/hb-deep) [out](../guides/g-out) [none](hb-none)\n"), "knowledge/hb/y.md": devex("y", "[b](../hb/hb-b)\n") });
    const r = await move(f.service("alice"));
    // Its route by the folder's name leads nowhere from there, so it's written as any other that stays.
    expect(gh.file("knowledge/team/handbook/y.md", r.branch)).toContain("[b](../../hb/hb-b)");
    expect(gh.file("knowledge/team/handbook/x.md", r.branch)).toContain("[b](hb-b) [b](./hb-b#x) [b](../hb-b/) [deep](more/hb-deep) [out](../../guides/g-out) [none](../../hb/hb-none)");
  });

  it("the same for a link to a hidden page as to one that isn't there", async () => {
    const at = { "knowledge/guides/x.md": devex("x", '<a href="../hb/secret.md">s</a> [s](https://docs.acme.dev/kb/hb/hb-secret)\n') };
    const without = await count(at);
    expect(await count({ ...at, "knowledge/hb/secret.md": SECRET })).toEqual(without);
  });

  it("templates that link to a page that moves, and those that start pages in the folder", async () => {
    const template = (fm: string, body: string) => `---\ntitle: T\ntype: guide\n${fm}---\n${body}\n`;
    const r = await count({
      ".knowledge/templates/links.md": template("", "[a](../hb/a.md)"),
      ".knowledge/templates/starts.md": template("dir: hb/more\n", "Text."),
      ".knowledge/templates/elsewhere.md": template("dir: hb/unknown\n", "[g](../../glossary.md)"),
      ".knowledge/templates/neither.md": template("", "Text."),
    });
    expect(r.templates).toEqual({ linking: ["links"], starting: ["starts"] });
  });
});

describe("a checkout behind main", () => {
  const BEHIND = { code: "unavailable", message: "main has changes the server's checkout doesn't; update the checkout, then try again" };

  it("reads the few pages that changed there: a link one gained is rewritten, a text one lost isn't put back", async () => {
    setup();
    gh.push("main", "knowledge/glossary.md", `${gh.file("knowledge/glossary.md")}\n[a](hb/a.md)\n`);
    gh.push("main", "knowledge/hb/b.md", gh.file("knowledge/hb/b.md")!.replace("# B", "# B, newer"));
    const r = await move(f.service("alice"));
    expect(gh.file("knowledge/glossary.md", r.branch)).toContain("[a](team/handbook/a.md)");
    expect(gh.file("knowledge/team/handbook/b.md", r.branch)).toContain("# B, newer");
  });

  it.each([
    ["a page it doesn't have, anywhere", () => gh.push("main", "knowledge/guides/new.md", devex("g-new", "x"))],
    ["a page that moves is gone there", () => gh.push("main", "knowledge/hb/b.md", null)],
    ["a page is another team's there", () => gh.push("main", "knowledge/hb/b.md", page({ id: "hb-b", acl: "security", owner_team: "devex" }))],
    ["a page that moves is a link there", () => gh.push("main", "knowledge/hb/plain.md", "a.md", "120000")],
    ["CODEOWNERS changed there", () => gh.push("main", "CODEOWNERS", `${gh.file("CODEOWNERS")}/knowledge/team/ @acme/sre\n`)],
    ["CODEOWNERS is gone there", () => gh.push("main", "CODEOWNERS", null)],
    ["CODEOWNERS is in another place there, which wins", () => gh.push("main", ".github/CODEOWNERS", gh.file("CODEOWNERS")!)],
    ["more pages changed than it reads one by one", () => [1, 2, 3, 4, 5, 6].forEach((i) => gh.push("main", `knowledge/more/m${i}.md`, devex(`m${i}`, "newer")))],
  ])("%s: refused, naming nothing", async (_, change) => {
    // `plain.md` has no link to change, so nothing else would read it again there.
    setup({ "knowledge/hb/plain.md": devex("hb-plain", "x"), ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [`knowledge/more/m${i}.md`, devex(`m${i}`, "x")])) });
    change();
    expect(await refusal(f.service("alice").uiMoveFolder(HERE))).toEqual(BEHIND);
  });

  it("a hidden page changed there says nothing, and is never read", async () => {
    setup({ "knowledge/hb/secret.md": SECRET });
    const before = await show(f.service("alice"));
    gh.push("main", "knowledge/hb/secret.md", `${SECRET}More.\n`);
    gh.requests.length = 0;
    expect(await show(f.service("alice"))).toEqual(before);
    expect(gh.requests.filter((r) => r.path.includes("secret"))).toEqual([]);
  });

  it("a listing GitHub gives only in part is refused", async () => {
    setup();
    gh.hideFromTrees = "b.md";
    expect(await refusal(f.service("alice").uiMoveFolder(HERE))).toEqual({ code: "unavailable", message: "GitHub listed `knowledge` only in part, so what's in the way of a move there can't be told: try again, or move the folder by hand" });
    gh.hideFromTrees = "CODEOWNERS"; // the repository's own directory, above the pages
    expect(await refusal(f.service("alice").uiMoveFolder(HERE))).toEqual({ code: "unavailable", message: "GitHub listed `.` only in part, so what's in the way of a move there can't be told: try again, or move the folder by hand" });
  });
});

describe("check_pr and the PR lists read a folder's move (R9)", () => {
  it("each page moved, before the merge and after it", async () => {
    setup();
    const r = await move(f.service("alice"));
    const before = await f.service("alice").checkPr({ pr_number: r.pr_number });
    expect(before).toMatchObject({ kind: "move", state: "open" });
    expect(before.pages.map((p) => [p.id, p.change])).toEqual(expect.arrayContaining([["hb", "moved"], ["hb-a", "moved"], ["hb-b", "moved"], ["hb-deep", "moved"], ["g-out", "modified"]]));
    expect(before.pages).toHaveLength(5);
    expect(await f.service("alice").uiPagePrs({ id: "hb-a" })).toMatchObject({ prs: [{ number: r.pr_number, kind: "move", yours: true }] });
    expect(await f.service("alice").uiMyChanges()).toMatchObject({ total: 1, changes: [{ number: r.pr_number, kind: "move", more: 4 }] });
    gh.merge(r.pr_number);
    expect(await f.service("alice").checkPr({ pr_number: r.pr_number })).toMatchObject({ kind: "move", state: "merged" });
  });

  it("up to 100 files, each text read once, and a page moved as it is not read at all", async () => {
    // 49 pages and their two sides, and two that link in: 100 files.
    const lots = Object.fromEntries(Array.from({ length: 49 }, (_, i) => [`knowledge/lots/p${i}.md`, devex(`lots-${i}`, i < 9 ? `[t](../glossary.md) ${i}\n` : `Text ${i}.\n`)]));
    setup({ ...lots, "knowledge/guides/one.md": devex("g-one", "[p](../lots/p0.md)\n"), "knowledge/guides/two.md": devex("g-two", "[p](../lots/p1.md)\n") });
    const r = await move(f.service("alice"), { from: "lots", to: "team/lots" });
    gh.requests.length = 0;
    const c = await f.service("alice").checkPr({ pr_number: r.pr_number });
    expect(c.pages).toHaveLength(51);
    // Nine rewritten pages have two sides, and two pages one.
    const blobs = gh.requests.filter((q) => q.path.includes("/git/blobs/")).map((q) => q.path);
    expect(blobs).toHaveLength(20);
    expect(new Set(blobs).size).toBe(20);
    expect(await f.service("alice").uiPagePrs({ id: "lots-3" })).toMatchObject({ prs: [{ number: r.pr_number }] });
  });

  it("101 files is no PR of Docsworth's, nor is another kind's with more than 20", async () => {
    setup();
    const { pr_number } = await move(f.service("alice"));
    const pr = gh.pulls.find((p) => p.number === pr_number)!;
    const file = (i: number) => ({ filename: `knowledge/hb/a.assets/f${i}.png`, status: "added", sha: "0".repeat(40) });
    const notFound = { code: "not_found", message: `no Docsworth pull request #${pr_number}` };
    pr.files = Array.from({ length: 101 }, (_, i) => file(i));
    expect(await refusal(f.service("alice").checkPr({ pr_number }))).toEqual(notFound);
    // As many files as it's told, but the list has more.
    Object.assign(pr, { files: Array.from({ length: 100 }, (_, i) => file(i)), changedFiles: 100, moreFiles: true });
    expect(await refusal(f.service("alice").checkPr({ pr_number }))).toEqual(notFound);
    Object.assign(pr, { files: Array.from({ length: 21 }, (_, i) => file(i)), changedFiles: undefined, moreFiles: undefined });
    expect(await f.service("alice").checkPr({ pr_number })).toMatchObject({ kind: "move" });
    gh.branches.set("docsworth/propose/x-20261102T000000-abcdef", gh.branches.get(pr.head)!);
    pr.head = "docsworth/propose/x-20261102T000000-abcdef";
    expect(await refusal(f.service("alice").checkPr({ pr_number }))).toEqual(notFound);
  });

  it("one that moves a page the caller can't see is no PR to them", async () => {
    setup({ "knowledge/hb/secret.md": SECRET });
    const { pr_number } = await move(f.service("sam"));
    expect((await f.service("sam").checkPr({ pr_number })).pages.map((p) => p.id)).toContain("hb-secret");
    const s = f.service("alice");
    expect(await refusal(s.checkPr({ pr_number }))).toEqual({ code: "not_found", message: `no Docsworth pull request #${pr_number}` });
    expect(tainted(s)).toEqual([]);
  });
});

describe("htmlUrls", () => {
  it("finds the links of raw HTML, none in code", () => {
    expect(htmlUrls("<a href='a.md'>x</a> `<a href=b.md>`\n\n<img\n  src = \"c&amp;d.png\">\n\n    <a href=e.md>\n")).toEqual(["a.md", "c&d.png"]);
    expect(htmlUrls("href=a.md, and <b>no tag has it</b>")).toEqual([]);
  });

  it("many tags with no link cost no more than the same text with one", () => {
    const tags = "<b>x</b> ".repeat(60_000); // 540 KB
    const [none, one] = bestInTurns(htmlUrls, [tags, `<a href="a.md">a</a>\n\n${tags}`]);
    expect(none).toBeLessThan(Math.max(one, 100));
  }, 120_000);
});

describe("gitTreeOf", () => {
  it("is the id git gives the same files", () => {
    const root = mkdtempSync(join(tmpdir(), "docsworth-tree-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: join(root, ".git"), GIT_WORK_TREE: root };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
    git("init", "-q");
    // Names git sorts otherwise than as text: a folder's as if it ended with `/`, and by bytes.
    for (const p of ["a.md", "a/x.md", "a-b.md", "a0/y.md", "é/z.md", "Z.md", "deep/er/still/file.txt", "ab/run.sh"]) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), `${p}\n`);
    }
    chmodSync(join(root, "ab/run.sh"), 0o755);
    git("add", "-A");
    const files = new Map(git("ls-files", "-s", "-z").split("\0").filter(Boolean).map((l) => [l.split("\t")[1]!, { mode: l.split(" ")[0]!, sha: l.split(" ")[1]! }]));
    expect(files.size).toBe(8);
    expect(gitTreeOf(files)).toBe(git("write-tree").trim());
  });
});

describe("once it's merged, a page is the same page at its new path", () => {
  /** Tabs of one server, which reads comments and records from what it wrote, with nothing to fetch. */
  function server() {
    setup();
    gh.users.dana = { login: "dana", teams: ["devex"], push: true, id: 7 };
    gh.users.alice = { ...gh.users.alice!, id: 1 };
    const loader = new RepoLoader(f.root, { now: () => NOW });
    loader.comments.refresh = () => {};
    return (login: string) => {
      const s = new KnowledgeService(f.root, new IdentityProvider(loadConfig(f.root), new GitHubClient(login, { fetch: gh.fetch, sleep: async () => {} })), () => NOW, loader);
      s.surface = "http";
      return s;
    };
  }
  /** Merges `branch`; the checkout follows once `pull` is called. */
  const merge = (branch: string) => {
    const [main, after] = [gh.branches.get("main")!, gh.branches.get(branch)!];
    const changed = [...new Set([...main.keys(), ...after.keys()])].filter((p) => main.get(p)?.sha !== after.get(p)?.sha);
    const files = changed.map((p) => [p, after.has(p) ? (after.get(p)!.bytes ?? after.get(p)!.content!) : null] as const);
    for (const [p, content] of files) gh.push("main", p, content);
    return (s: KnowledgeService) => {
      for (const [p, content] of files) {
        rmSync(join(f.root, p), { force: true });
        if (content === null) continue;
        mkdirSync(dirname(join(f.root, p)), { recursive: true });
        writeFileSync(join(f.root, p), content);
      }
      s.reload();
    };
  };
  const opened = async (s: KnowledgeService, id: string) => (await s.uiPage({ id })) as { version: string; path: string; last_verified: string };
  const record = (id: string) => parseRecord(Buffer.from(gh.file(recordPath(id), RECORDS_BRANCH) ?? ""));

  it("verifies what was read before the move where that's the text still, and asks for the page again where its links changed", async () => {
    const tab = server();
    const s = tab("dana");
    const [a, b] = [await opened(s, "hb-a"), await opened(s, "hb-b")];
    const pull = merge((await move(tab("alice"))).branch);
    // The checkout is behind: neither page is on main where this server has it.
    for (const [id, version] of [["hb-a", a.version], ["hb-b", b.version]] as const)
      expect(await refusal(s.verify({ id, version }))).toEqual({ code: "unavailable", message: `\`${id}\` on main no longer matches the server's checkout; update the checkout, then try again` });
    pull(s);
    await s.verify({ id: "hb-a", version: a.version });
    expect(record("hb-a")).toMatchObject({ by: "dana", path: "knowledge/team/handbook/a.md", commit: gh.heads.get("main") });
    expect(await refusal(s.verify({ id: "hb-b", version: b.version }))).toEqual({ code: "unavailable", message: "`hb-b` changed since you opened it; reload it and read the change before verifying" });
    expect(record("hb-b")).toBeNull();
    const again = await opened(s, "hb-b");
    expect(again.path).toBe("knowledge/team/handbook/b.md");
    await s.verify({ id: "hb-b", version: again.version });
    expect(record("hb-b")).toMatchObject({ by: "dana", path: "knowledge/team/handbook/b.md" });
  });

  it("the same for an agent, whose session remembers what it read", async () => {
    const tab = server();
    const agent = tab("dana");
    agent.surface = "stdio";
    for (const id of ["hb-a", "hb-b"]) expect(await agent.read({ id })).toHaveProperty("content");
    merge((await move(tab("alice"))).branch)(agent);
    await agent.verify({ id: "hb-a" });
    expect(record("hb-a")).toMatchObject({ by: "dana", path: "knowledge/team/handbook/a.md" });
    expect(await refusal(agent.verify({ id: "hb-b" }))).toMatchObject({ code: "unavailable", message: expect.stringMatching(/^`hb-b` changed since you read it; `read` it again/) });
    expect(record("hb-b")).toBeNull();
    await agent.read({ id: "hb-b" });
    await agent.verify({ id: "hb-b" });
    expect(record("hb-b")).toMatchObject({ by: "dana", path: "knowledge/team/handbook/b.md" });
  });

  it("keeps the review its record gave it before the move", async () => {
    const tab = server();
    const s = tab("dana");
    const before = (await opened(s, "hb-b")).last_verified;
    await s.verify({ id: "hb-b" });
    const verified = (await opened(s, "hb-b")).last_verified;
    expect(verified).not.toBe(before);
    merge((await move(tab("alice"))).branch)(s);
    expect(await opened(s, "hb-b")).toMatchObject({ path: "knowledge/team/handbook/b.md", last_verified: verified });
  });

  it("keeps its comments, the words one is on, and whose they are to see", async () => {
    const tab = server();
    const [alice, dana] = [tab("alice"), tab("dana")];
    // On a page that moves with a link rewritten, and on one that only links in.
    for (const [id, exact] of [["hb-b", "B"], ["g-out", "terms"]] as const)
      await dana.uiComment({ id, action: "add", text: "@alice, still so?", on: { version: (await opened(dana, id)).version, exact, before: "", after: "" } });
    const forAlice = async () => (await alice.uiForYou()).pages.map((p) => ({ id: p.id, path: p.path, items: p.items.map(({ id, mark, why }) => ({ id, mark, why })) })).sort((a, b) => a.id.localeCompare(b.id));
    const before = await forAlice();
    expect(before.map((p) => [p.path, p.items.map((i) => i.why)])).toEqual([["knowledge/guides/out.md", ["named"]], ["knowledge/hb/b.md", ["named"]]]);
    const comments = async () => [await alice.uiComments({ id: "hb-b" }), await alice.uiComments({ id: "g-out" })].map((c) => c.threads);
    const threads = await comments();
    expect(threads.map(([t]) => t!.on)).toMatchObject([{ words: "B" }, { words: "terms" }]);

    merge((await move(alice)).branch)(alice);
    // The same marks: what this browser has shown them stays shown.
    expect(await forAlice()).toEqual(before.map((p) => ({ ...p, path: p.path.replace("knowledge/hb/", "knowledge/team/handbook/") })));
    expect(await comments()).toEqual(threads);
  });
});

// Git for Windows checks a file out with CRLF by default (`core.autocrlf`), so there no text is the
// branch's bytes. Read as changed on main, every folder's move would wait for a checkout that never comes.
describe("from a checkout git gave Windows line endings", () => {
  const crlf = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) crlf(path);
      else if (/\.md$|^CODEOWNERS$/.test(e.name)) writeFileSync(path, readFileSync(path, "utf8").replace(/\r?\n/g, "\r\n"));
    }
  };

  it("moves the same files as from any other: main's bytes, but for the links", async () => {
    setup();
    const files = (branch: string) => [...gh.branches.get(branch)!].map(([p, r]) => [p, r.sha]).sort();
    const plain = files((await move(f.service("alice"))).branch);
    const asked = gh.requests.length;
    setup();
    crlf(f.root);
    const r = await move(f.service("alice"));
    expect(files(r.branch)).toEqual(plain);
    // The clone's text is main's, so GitHub isn't asked for any of it.
    expect(gh.requests.length).toBe(asked);
  });

  it("reads main's text where the checkout has it by now and the server hasn't loaded it", async () => {
    setup();
    crlf(f.root);
    const s = f.service("alice");
    await show(s); // as loaded, `a.md` needs no link rewritten
    const now = devex("hb-a", "# A\n\n[out](../guides/out.md)\n");
    gh.push("main", "knowledge/hb/a.md", now);
    writeFileSync(join(f.root, "knowledge/hb/a.md"), now.replace(/\n/g, "\r\n"));
    const r = await move(s);
    expect(gh.file("knowledge/team/handbook/a.md", r.branch)).toBe(now.replace("../guides", "../../guides"));
  });

  it("reads main's text where that's another, a few pages of it, and waits where CODEOWNERS is", async () => {
    setup();
    crlf(f.root);
    gh.push("main", "knowledge/hb/b.md", devex("hb-b", "# B\n\n![p](img/pic.png) and [out](../guides/out.md)\n"));
    const r = await move(f.service("alice"));
    expect(gh.file("knowledge/team/handbook/b.md", r.branch)).toContain("[out](../../guides/out.md)");
    gh.push("main", "CODEOWNERS", `${gh.file("CODEOWNERS")}# more\n`);
    expect(await refusal(show(f.service("alice")))).toMatchObject({ code: "unavailable" });
  });
});
