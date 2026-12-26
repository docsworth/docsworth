import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { MAX_ATTACHMENT_BYTES } from "../src/core/attachments.js";
import { parseConfig } from "../src/core/config.js";
import { GIT, type GitRunner } from "../src/core/git.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { HUB_LINKS } from "../src/core/related.js";
import type { Page, Repo } from "../src/core/repo.js";
import { MAX_PAGE_BYTES } from "../src/core/draft-taken.js";
import { ATTACHMENTS_LISTED, HISTORY_OVERLAY_MAX, HISTORY_WINDOW, KnowledgeService, MERGES_READ, type ToolError } from "../src/core/service.js";
import { OUTSIDE, snapshot } from "../src/core/store.js";
import { isAccount, type TeamWrites } from "../src/core/team/writes.js";
import { gitAt } from "./git-fixture.js";
import { DEFAULT_CODEOWNERS, DEFAULT_CONFIG, fixedIdentity, NOW, page } from "./helpers.js";
import { png } from "./image-fixtures.js";

// What the web app says around a page. ui_byline, from its history: only what that supports, naming
// nobody a cut list left out. ui_links_out and ui_related, from the pages the reader may see.

const SAM: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };
const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const START = { ".knowledge/config.yaml": DEFAULT_CONFIG, CODEOWNERS: DEFAULT_CODEOWNERS, "knowledge/index.md": page({ id: "index", title: "Index" }) };
const temp = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-page-facts-")));
  made.push(root);
  return root;
};
/** A checkout with the folder's files, not yet committed. */
function kb() {
  const g = gitAt(temp());
  g.write(START);
  return g;
}
const local = (root: string) => new KnowledgeService(root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
const sam = (root: string, team?: TeamWrites) => new KnowledgeService(root, fixedIdentity(SAM), () => NOW, undefined, team);
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);
const deploy = (body: string, fm: Record<string, unknown> = {}) => page({ id: "deploy", title: "Deploy", ...fm }, `# Deploy\n\n${body}\n`);
const DEPLOY = "knowledge/deploy.md";

describe("ui_byline", () => {
  it("says when the page changed and by whom, when it was created, and who has changed it, with no subject or address", async () => {
    const g = kb();
    g.commit("2026-07-01", "Start", "Zed");
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01", "Add the payments-secret runbook", "Ana");
    g.write({ [DEPLOY]: deploy("v2") });
    g.commit("2026-09-01", "Rotate the payments-secret keys", "Bo");
    g.write({ [DEPLOY]: deploy("v3") });
    g.commit("2026-10-01", "Again", "Ana");
    const b = await local(g.root).uiByline({ id: "deploy" });
    expect(b).toEqual({ checked: true, changed: { date: "2026-10-01", by: ["Ana"] }, created: "2026-08-01", people: ["Ana", "Bo"], more_people: false, uncommitted: false });
    expect(JSON.stringify(b)).not.toMatch(/payments-secret|example\.com/);
  });

  it("a page added by the repository's first commit was created then", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01");
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ created: "2026-08-01" });
  });

  it("claims no creation, and says there may be more people, where the page had another audience", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("secret", { acl: "security" }) });
    g.commit("2026-07-01", "s", "Mallory");
    g.write({ [DEPLOY]: deploy("public") });
    g.commit("2026-08-01", "s", "Ana");
    for (const s of [local(g.root), sam(g.root)]) {
      expect(await s.uiByline({ id: "deploy" })).toEqual({ checked: true, changed: { date: "2026-08-01", by: ["Ana"] }, created: null, people: ["Ana"], more_people: true, uncommitted: false });
      expect(taintOf(s)).toEqual([]);
    }
  });

  it("claims no creation where the page was another audience's, taken away, and made again", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("secret", { acl: "security" }) });
    g.commit("2026-07-01", "s", "Mallory");
    g.remove(DEPLOY);
    g.commit("2026-07-10", "s", "Mallory");
    g.write({ [DEPLOY]: deploy("public") });
    g.commit("2026-08-01", "s", "Ana");
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ created: null, people: ["Ana"], more_people: true });
  });

  it("shares what it reads with the history list asked for at once, and keeps none of it", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01", "s", "Ana");
    const s = local(g.root);
    const read: string[] = [];
    // Only a read under way is shared, and on a slow machine the first's log can be done before the
    // second asks. So git's waits until both have asked.
    const inner = s as unknown as { git: GitRunner; pageLog(...args: unknown[]): Promise<unknown> };
    const pageLog = inner.pageLog.bind(s);
    let asked = 0;
    let bothAsked = () => {};
    let held = Promise.resolve();
    inner.pageLog = (...args) => {
      const log = pageLog(...args);
      if (++asked === 2) bothAsked();
      return log;
    };
    inner.git = {
      ...GIT,
      run: async (cwd, args, opts) => {
        if (args[0] === "log" || args[0] === "cat-file") read.push(args.slice(0, args[0] === "log" ? 1 : 2).join(" "));
        if (args[0] === "log") await held;
        return GIT.run(cwd, args, opts);
      },
    };
    const both = async () => {
      asked = 0;
      held = new Promise((done) => (bothAsked = done));
      const [byline, history] = await Promise.all([s.uiByline({ id: "deploy" }), s.uiHistory({ id: "deploy", limit: 5 })]);
      return [(byline as { people: string[] }).people, history.commits!.map((c) => c.author)];
    };
    // Once for the two; then again for the next two, at the same commit, or a read git failed would stay failed.
    for (let i = 0; i < 2; i++) {
      read.length = 0;
      expect(await both()).toEqual([["Ana"], ["Ana"]]);
      expect(read).toEqual(["log", "cat-file --batch-check", "cat-file --batch"]);
    }
    g.write({ [DEPLOY]: deploy("v2") });
    g.commit("2026-08-02", "s", "Bo");
    s.invalidate();
    expect(await both()).toEqual([["Bo", "Ana"], ["Bo", "Ana"]]);
  });

  it("claims no creation where the path held another page", async () => {
    const g = kb();
    g.write({ [DEPLOY]: page({ id: "old", title: "Old" }) });
    g.commit("2026-07-01", "s", "Mallory");
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01", "s", "Ana");
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ created: null, people: ["Ana"], more_people: true });
  });

  it("claims no creation from a list that's full", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v0") });
    g.commit("2026-07-01", "s", "Mallory");
    // Taken away, so the list's oldest commit makes the file again: only that it's full says it isn't the first.
    g.remove(DEPLOY);
    g.commit("2026-07-02", "s", "Mallory");
    // In one process: this many commits, each its own, take a minute on a busy machine.
    const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
    const day = Date.parse("2026-08-01T12:00:00Z") / 1000;
    const commits = Array.from({ length: HISTORY_WINDOW }, (_, i) =>
      `commit refs/heads/main\ncommitter Ana <t@example.com> ${day} +0000\n${data("s")}${i ? "" : "from refs/heads/main^0\n"}M 644 inline ${DEPLOY}\n${data(deploy(`v${i + 1}`))}`);
    g.git(["fast-import", "--quiet"], {}, commits.join(""));
    g.git(["reset", "-q", "--hard"]);
    expect(g.git(["rev-list", "--count", "HEAD"]).trim()).toBe(String(HISTORY_WINDOW + 2));
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ changed: { date: "2026-08-01", by: ["Ana"] }, created: null, people: ["Ana"], more_people: true });
  });

  it("claims no creation for a page moved here, whose own page was at another path before", async () => {
    const g = kb();
    g.write({ "knowledge/old/deploy.md": deploy("v1"), "knowledge/old/other.md": page({ id: "other" }) });
    g.commit("2026-07-01", "s", "Ana");
    g.remove("knowledge/old/deploy.md");
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01", "Move", "Bo");
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ changed: { date: "2026-08-01", by: ["Bo"] }, created: null });
    // Nor where another page took its old path in the same commit: git calls that one modified.
    g.write({ "knowledge/moved.md": deploy("v1"), [DEPLOY]: page({ id: "took-its-place" }) });
    g.commit("2026-08-15", "Move again", "Bo");
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ changed: { date: "2026-08-15", by: ["Bo"] }, created: null });
    // Another page taken away in the commit that adds one, or changed, doesn't make it a move.
    g.remove("knowledge/old/other.md");
    g.write({ "knowledge/new.md": page({ id: "new", title: "New" }), "knowledge/index.md": page({ id: "index", title: "Index", description: "With the new one." }) });
    g.commit("2026-09-01");
    expect(await local(g.root).uiByline({ id: "new" })).toMatchObject({ created: "2026-09-01" });
  });

  it("claims no creation where what the commit took away can't all be read", async () => {
    const g = kb();
    // Too large to read, so nothing says it wasn't this page.
    g.write({ "knowledge/old/deploy.md": deploy("x".repeat(MAX_PAGE_BYTES)) });
    g.commit("2026-07-01", "s", "Ana");
    g.remove("knowledge/old/deploy.md");
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01", "s", "Bo");
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ changed: { date: "2026-08-01" }, created: null });
    // More pages than it reads for this, none of them the new one.
    const many = Array.from({ length: HISTORY_OVERLAY_MAX + 1 }, (_, i) => `knowledge/many/p${i}.md`);
    g.write(Object.fromEntries(many.map((p, i) => [p, page({ id: `p${i}` })])));
    g.commit("2026-08-10", "s", "Ana");
    g.remove("knowledge/many");
    g.write({ "knowledge/new.md": page({ id: "new", title: "New" }) });
    g.commit("2026-08-11", "s", "Ana");
    expect(await local(g.root).uiByline({ id: "new" })).toMatchObject({ changed: { date: "2026-08-11" }, created: null, more_people: false });
  });

  it("names who wrote a merged change, not who merged it, and leaves out a branch's version its reader can't see", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-07-01", "s", "Ana");
    g.git(["checkout", "-q", "-b", "change"]);
    g.write({ [DEPLOY]: deploy("v2") });
    g.commit("2026-07-20", "s", "Wen");
    g.git(["checkout", "-q", "main"]);
    g.write({ "knowledge/other.md": page({ id: "other" }) });
    g.commit("2026-07-25", "s", "Oda");
    const env = { GIT_AUTHOR_NAME: "Mel Merger", GIT_COMMITTER_NAME: "Mel Merger", GIT_AUTHOR_DATE: "2026-08-01T12:00:00Z", GIT_COMMITTER_DATE: "2026-08-01T12:00:00Z" };
    g.git(["merge", "-q", "--no-ff", "-m", "Merge", "change"], env);
    expect(await local(g.root).uiByline({ id: "deploy" })).toEqual({ checked: true, changed: { date: "2026-08-01", by: ["Wen"] }, created: "2026-07-01", people: ["Wen", "Ana"], more_people: false, uncommitted: false });
    // The list under it says the same commit was merged.
    expect((await local(g.root).uiHistory({ id: "deploy" })).commits![0]).toMatchObject({ date: "2026-08-01", author: "Mel Merger", merged: true });

    // A branch whose first version was for security: its author is named to nobody.
    g.git(["checkout", "-q", "-b", "secret"]);
    g.write({ [DEPLOY]: deploy("hidden", { acl: "security" }) });
    g.commit("2026-08-10", "s", "Mallory");
    g.write({ [DEPLOY]: deploy("v3") });
    g.commit("2026-08-11", "s", "Wen");
    g.git(["checkout", "-q", "main"]);
    g.git(["merge", "-q", "--no-ff", "-m", "Merge", "secret"], env);
    for (const s of [local(g.root), sam(g.root)]) {
      const b = await s.uiByline({ id: "deploy" });
      expect(b).toMatchObject({ changed: { by: ["Wen"] }, people: ["Wen"], more_people: true });
      expect(JSON.stringify(b)).not.toContain("Mallory");
    }
  });

  /** A branch from today's main with `files`, by `by`, then a merge of it left open for `g.commit` to conclude. */
  const mergeOpen = (g: ReturnType<typeof kb>, from: string, date: string, by: string, files: Record<string, string>) => {
    g.git(["checkout", "-q", "-b", `b-${date}`, from]);
    g.write(files);
    g.commit(date, "s", by);
    g.git(["checkout", "-q", "main"]);
    try {
      // Named, as git won't start a merge for nobody (a CI machine's user has no name).
      g.git(["merge", "-q", "--no-ff", "--no-commit", `b-${date}`], { GIT_AUTHOR_NAME: by, GIT_COMMITTER_NAME: by });
    } catch {
      // A conflict, which the test's next write settles; anything else left no merge open.
    }
    g.git(["rev-parse", "--verify", "-q", "MERGE_HEAD"]);
  };

  it("names who made a merge where the page's change is the merge's own, and not where a branch's or both sides' is", async () => {
    const g = kb();
    const lines = (a: string, b: string) => deploy(`${a}\n\nmiddle\n\nmore\n\nstill more\n\n${b}`);
    g.write({ [DEPLOY]: lines("a1", "b1") });
    g.commit("2026-07-01", "s", "Ana");
    // The branch never touched the page: the change is in the merge alone.
    mergeOpen(g, "main", "2026-07-10", "Oda", { "knowledge/other.md": page({ id: "other" }) });
    g.write({ [DEPLOY]: lines("a2", "b1") });
    g.commit("2026-07-11", "Merge", "Mel");
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ changed: { by: ["Mel"] }, created: "2026-07-01", people: ["Mel", "Ana"], more_people: false });
    // Each side changed a line, and git joined them: the text is no one side's, and still not the merger's.
    g.write({ [DEPLOY]: lines("a3", "b1") });
    const main = g.commit("2026-07-21", "s", "Bo");
    mergeOpen(g, `${main}^`, "2026-07-20", "Wen", { [DEPLOY]: lines("a2", "b2") });
    g.commit("2026-07-22", "Merge", "Gil");
    expect(g.git(["show", `HEAD:${DEPLOY}`])).toBe(lines("a3", "b2"));
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ changed: { by: ["Wen"] }, people: ["Bo", "Wen", "Mel", "Ana"], more_people: false });
  });

  it("names nobody from before where the list stops, though a merged branch reaches back past it", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1") });
    const before = g.commit("2026-07-01", "s", "Xan");
    g.write({ [DEPLOY]: deploy("hidden", { acl: "security" }) });
    g.commit("2026-07-10", "s", "Mallory");
    // The branch left before the page was security's, and the merge takes its version.
    mergeOpen(g, before, "2026-07-20", "Wen", { [DEPLOY]: deploy("v2") });
    g.write({ [DEPLOY]: deploy("v2") });
    g.commit("2026-07-21", "Merge", "Mel");
    expect((await local(g.root).uiHistory({ id: "deploy" })).commits).toHaveLength(1);
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ changed: { by: ["Wen"] }, created: null, people: ["Wen"], more_people: true });
  });

  it("asks who made a merge of a bounded number of them, each once, and says there may be more people past it", async () => {
    // Each merge changed the page itself, so whose change it is takes a read of its own.
    const merged = (n: number) => {
      const g = kb();
      g.write({ [DEPLOY]: deploy("v0") });
      g.commit("2026-07-01", "s", "Ana");
      const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
      const by = (who: string) => `committer ${who} <t@example.com> ${Date.parse("2026-08-01T12:00:00Z") / 1000} +0000\n${data("s")}`;
      const commits = Array.from({ length: n }, (_, i) =>
        `commit refs/heads/side${i}\nmark :${2 * i + 1}\n${by("Sid")}from ${i ? `:${2 * i}` : "refs/heads/main^0"}\nM 644 inline knowledge/other.md\n${data(page({ id: "other" }, `v${i}\n`))}` +
        `commit refs/heads/main\nmark :${2 * i + 2}\n${by(i ? "Wen" : "Gil")}${i ? "" : "from refs/heads/main^0\n"}merge :${2 * i + 1}\nM 644 inline ${DEPLOY}\n${data(deploy(`v${i + 1}`))}`);
      g.git(["fast-import", "--quiet"], {}, commits.join(""));
      g.git(["reset", "-q", "--hard"]);
      return g.root;
    };
    const asked = async (root: string) => {
      const s = local(root);
      const ranges: string[] = [];
      (s as unknown as { git: GitRunner }).git = {
        ...GIT,
        run: (cwd, args, opts) => {
          const range = args.find((a) => /^([0-9a-f]{40})\^1\.\.\1$/.test(a));
          if (args[0] === "log" && range) ranges.push(range);
          return GIT.run(cwd, args, opts);
        },
      };
      return { b: await s.uiByline({ id: "deploy" }), ranges };
    };
    const few = await asked(merged(MERGES_READ));
    expect([few.ranges.length, new Set(few.ranges).size]).toEqual([MERGES_READ, MERGES_READ]);
    expect(few.b).toMatchObject({ changed: { by: ["Wen"] }, people: ["Wen", "Gil", "Ana"], more_people: false });
    const many = await asked(merged(MERGES_READ + 1));
    expect(many.ranges.length).toBe(MERGES_READ);
    expect(many.b).toMatchObject({ changed: { by: ["Wen"] }, people: ["Wen", "Ana"], more_people: true });
  });

  it("says the page changed on disk since its last commit, and says nothing of one never committed", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01", "s", "Ana");
    g.write({ [DEPLOY]: deploy("v2"), "knowledge/new.md": page({ id: "new", title: "New" }) });
    expect(await local(g.root).uiByline({ id: "deploy" })).toMatchObject({ changed: { date: "2026-08-01", by: ["Ana"] }, uncommitted: true });
    expect(await local(g.root).uiByline({ id: "new" })).toEqual({ checked: true, changed: null, created: null, people: [], more_people: false, uncommitted: false });
  });

  it("says why there's none outside git in GitHub mode", async () => {
    const root = temp();
    for (const [p, text] of Object.entries({ ...START, [DEPLOY]: deploy("v1") })) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), text);
    }
    const cfg = join(root, ".knowledge/config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8").replace(/^github:\n/m, "github:\n  repo: acme/kb\n")}`);
    expect(await sam(root).uiByline({ id: "deploy" })).toEqual({ checked: false, why: "the served folder isn't a git checkout with commits" });
  });

  it("in a folder's hidden history, the first snapshot creates nothing, and an outside edit is nobody's", async () => {
    const root = temp();
    const write = (files: Record<string, string>) => {
      for (const [p, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, p)), { recursive: true });
        writeFileSync(join(root, p), text);
      }
    };
    const snap = (date: string, author: string) => snapshot(root, parseConfig(DEFAULT_CONFIG), author, { now: new Date(`${date}T12:00:00Z`) });
    write({ ...START, [DEPLOY]: deploy("v1") });
    await snap("2026-08-01", OUTSIDE);
    expect(await local(root).uiByline({ id: "deploy" })).toEqual({ checked: true, changed: { date: "2026-08-01", by: [] }, created: null, people: [], more_people: false, uncommitted: false });
    write({ "knowledge/new.md": page({ id: "new", title: "New" }) });
    await snap("2026-09-01", "Ana");
    expect(await local(root).uiByline({ id: "new" })).toMatchObject({ changed: { date: "2026-09-01", by: ["Ana"] }, created: "2026-09-01", people: ["Ana"] });
  });

  it("taints with the page alone, and refuses a hidden id as one that isn't there", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1", { acl: "security" }) });
    g.commit("2026-08-01");
    const s = sam(g.root);
    await s.uiByline({ id: "deploy" });
    expect(taintOf(s)).toEqual(["security"]);
    const hidden = await rejection(local(g.root).uiByline({ id: "deploy" }));
    g.remove(DEPLOY);
    const missing = await rejection(local(g.root).uiByline({ id: "deploy" }));
    expect([hidden!.code, hidden!.message]).toEqual([missing!.code, missing!.message]);
    expect(hidden!.code).toBe("not_found");
  });

  it.each([
    ["hidden meanwhile", "not_found", (root: string) => writeFileSync(join(root, DEPLOY), deploy("v1", { acl: "security" }))],
    ["under a policy that refuses read by then", "forbidden", (root: string) => writeFileSync(join(root, ".knowledge/config.yaml"), `${DEFAULT_CONFIG}\npolicy:\n  tools:\n    read: { teams: [] }\n`)],
  ])("answers from one look: a page %s", async (_name, code, change) => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01");
    const s = local(g.root);
    let once = true;
    const git: GitRunner = {
      ...GIT,
      run: async (cwd, args, opts) => {
        if (once) {
          once = false;
          change(g.root);
          s.invalidate();
        }
        return GIT.run(cwd, args, opts);
      },
    };
    (s as unknown as { git: GitRunner }).git = git;
    expect(await rejection(s.uiByline({ id: "deploy" }))).toMatchObject({ code });
  });
});

describe("team mode: the person, never the server's account", () => {
  const profile = { name: "Docs Bot", email: "docs@acme.example" };
  const team = { serverLogin: "docsbot", isServer: (c) => isAccount(c, "docsbot", profile) } as Partial<TeamWrites> as TeamWrites;
  const ALICE = "Co-authored-by: alice <1001+alice@users.noreply.github.com>";

  it("names the people a commit of the account's credits, in the byline and the list", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01", `docs(deploy): new page\n\nWhy.\n\n${ALICE}`, "docsbot");
    g.write({ [DEPLOY]: deploy("v2") });
    // A squash credits everyone, the account too.
    g.commit("2026-09-01", `Proposed edit (#7)\n\n${ALICE}\nCo-authored-by: Bob B <1002+bob@users.noreply.github.com>\nCo-authored-by: docsbot <9+docsbot@users.noreply.github.com>`, "Docs Bot");
    const s = sam(g.root, team);
    expect(await s.uiByline({ id: "deploy" })).toMatchObject({ changed: { date: "2026-09-01", by: ["@alice", "@bob"] }, people: ["@alice", "@bob"] });
    expect((await s.uiHistory({ id: "deploy" })).commits!.map((c) => c.author)).toEqual(["@alice, @bob", "@alice"]);
  });

  it("names nobody where the record doesn't, and reads no other trailer", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01", "docs\n\nCo-authored-by: See Payments key rotation <x@example.com>\nCo-authored-by: Bob <1002+bob@users.noreply.github.com> and others\nReviewed-by: bob <1002+bob@users.noreply.github.com>", "docsbot", "9+docsbot@users.noreply.github.com");
    const s = sam(g.root, team);
    const b = await s.uiByline({ id: "deploy" });
    expect(b).toMatchObject({ changed: { date: "2026-08-01", by: [] }, people: [] });
    expect(JSON.stringify([b, await s.uiHistory({ id: "deploy" })])).not.toMatch(/docsbot|Payments|bob/);
  });

  it("leaves a person's own commit theirs, whoever it credits", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01", `Fix\n\n${ALICE}`, "Ana");
    expect(await sam(g.root, team).uiByline({ id: "deploy" })).toMatchObject({ changed: { by: ["Ana"] } });
    // Without a team server, no trailer is read at all.
    expect(await sam(g.root).uiByline({ id: "deploy" })).toMatchObject({ changed: { by: ["Ana"] }, people: ["Ana"] });
  });

  it("takes a person with the account's name for themselves, unless the commit credits someone", async () => {
    const g = kb();
    g.write({ [DEPLOY]: deploy("v1") });
    g.commit("2026-08-01", "By hand", "Docs Bot");
    expect(await sam(g.root, team).uiByline({ id: "deploy" })).toMatchObject({ changed: { by: ["Docs Bot"] }, people: ["Docs Bot"] });
  });

  it.each([
    ["its public address", { author: "x", email: "Docs@acme.example" }, [], true],
    ["its noreply address", { author: "x", email: "9+docsbot@users.noreply.github.com" }, [], true],
    ["its old noreply address", { author: "x", email: "docsbot@users.noreply.github.com" }, [], true],
    ["its login, with someone credited", { author: "DocsBot", email: "x@example.com" }, ["alice"], true],
    ["its profile's name, with someone credited", { author: "Docs Bot", email: "x@example.com" }, ["alice"], true],
    ["never its name alone", { author: "Docs Bot", email: "x@example.com" }, [], false],
    ["never another account's address", { author: "alice", email: "1001+alice@users.noreply.github.com" }, ["bob"], false],
    ["never a login that ends the same", { author: "x", email: "notdocsbot@users.noreply.github.com" }, ["alice"], false],
  ])("knows the account by %s", (_name, c, credits, is) => {
    expect(isAccount({ ...c, credits }, "docsbot", profile)).toBe(is);
    // With no profile, an author with no name or address isn't it.
    expect(isAccount({ author: "", email: "", credits: ["alice"] }, "docsbot", { name: null, email: null })).toBe(false);
  });
});

const ids = (r: { pages: { id: string }[] }) => r.pages.map((p) => p.id);
/** A knowledge folder with `files` (a Buffer for bytes), no git needed. */
function folder(files: Record<string, string | Buffer>): string {
  const root = temp();
  for (const [p, content] of Object.entries({ ...START, ...files })) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), content);
  }
  return root;
}
const doc = (id: string, body: string, fm: Record<string, unknown> = {}) => page({ id, title: `Title ${id}`, ...fm }, `# ${id}\n\n${body}\n`);

describe("ui_links_out", () => {
  it("lists the pages, attachments and sites the text links to, each once", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "[b](b.md), [b again](./b.md#x), [c][ref], [itself](a.md), [none](gone.md)\n\n![shot](a.assets/shot.png) [the same](./a.assets/shot.png) [pdf](a.assets/run.pdf)\n\n[one](https://Example.com/x?token=1) <https://example.com/y> [two](http://user:pw@grafana.example.com:3000/) [mail](mailto:a@example.com) [bad](https://[/)\n\n`[code](d.md)`\n\n[ref]: c.md"),
      "knowledge/b.md": doc("b", "x"),
      "knowledge/c.md": doc("c", "x"),
      "knowledge/d.md": doc("d", "x"),
      "knowledge/a.assets/shot.png": png(),
      "knowledge/a.assets/run.pdf": Buffer.from("%PDF-1.7\n"),
    });
    const s = local(root);
    const r = await s.uiLinksOut({ id: "a" });
    expect(ids(r)).toEqual(["b", "c"]);
    expect(r.attachments).toEqual([
      { name: "shot.png", src: "a.assets/shot.png", size: png().length },
      { name: "run.pdf", src: "a.assets/run.pdf", size: 9 },
    ]);
    expect(r.web).toEqual([{ host: "example.com", links: 2 }, { host: "grafana.example.com:3000", links: 1 }]);
    expect(r.others).toBe(0);
    expect(r).not.toHaveProperty("attachments_cut");
    // Each listed is one ui_attachment serves.
    for (const a of r.attachments) expect((await s.uiAttachment({ id: "a", src: a.src })).size).toBe(a.size);
  });

  it("lists no attachment ui_attachment would refuse", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "[gone](a.assets/gone.pdf) [text](a.assets/text.pdf) [big](a.assets/big.png) [linked](a.assets/linked.png) [svg](a.assets/x.svg) [dot](.hidden/x.png) [out](../../x.png) [vault](vault.assets/x.png) [broken](broken.assets/x.png) [ok](a.assets/ok.png)"),
      "knowledge/a.assets/text.pdf": "plain text",
      "knowledge/a.assets/big.png": Buffer.concat([png(), Buffer.alloc(MAX_ATTACHMENT_BYTES)]),
      "knowledge/a.assets/ok.png": png(),
      "knowledge/a.assets/x.svg": "<svg/>",
      "knowledge/.hidden/x.png": png(),
      "x.png": png(),
      "knowledge/vault.md": doc("vault", "x", { acl: "security" }),
      "knowledge/vault.assets/x.png": png(),
      "knowledge/broken.md": "no frontmatter",
      "knowledge/broken.assets/x.png": png(),
    });
    symlinkSync(join(root, "knowledge/a.assets/ok.png"), join(root, "knowledge/a.assets/linked.png"));
    const s = local(root);
    const r = await s.uiLinksOut({ id: "a", all: true });
    expect(r.attachments.map((a) => a.name)).toEqual(["ok.png"]);
    // Nothing says one was beside a hidden page: it counts as one that isn't there.
    expect(r.others).toBe(0);
    for (const src of ["a.assets/gone.pdf", "a.assets/text.pdf", "a.assets/big.png", "a.assets/linked.png", "a.assets/x.svg", ".hidden/x.png", "../../x.png", "vault.assets/x.png", "broken.assets/x.png"]) expect(await rejection(s.uiAttachment({ id: "a", src }))).toBeDefined();
  });

  it("names no hidden page, nor counts it, and counts another audience's until asked", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "[b](b.md)\n\n[the vault](vault.md)\n\n[its map](vault.assets/map.png)\n\n[its URL](https://git.example.com/acme/knowledge/blob/main/knowledge/vault.md)"),
      "knowledge/b.md": doc("b", "x"),
      "knowledge/vault.md": doc("vault", "x", { acl: "security" }),
      "knowledge/vault.assets/map.png": png(),
    });
    const hidden = await local(root).uiLinksOut({ id: "a", all: true });
    expect(hidden).toEqual({ pages: [expect.objectContaining({ id: "b" })], attachments: [], web: [], others: 0 });
    const s = sam(root);
    expect(await s.uiLinksOut({ id: "a" })).toMatchObject({ pages: [{ id: "b" }], attachments: [], others: 2 });
    const all = sam(root);
    const r = await all.uiLinksOut({ id: "a", all: true });
    expect([ids(r), r.attachments.map((a) => a.name), r.others]).toEqual([["b", "vault"], ["map.png"], 0]);
    expect(r.web).toEqual([{ host: "git.example.com", links: 1 }]);
    expect(taintOf(all)).toEqual(["security"]);
  });

  it("leaves out a file in a hidden page's folder, though its link names no page, and taints with that page where it's seen", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "[the map](secret/map.png)"),
      "knowledge/secret/vault.md": doc("vault", "x", { acl: "security" }),
      "knowledge/secret/map.png": png(),
    });
    // The text isn't redacted: only what the file is beside says who may have it.
    expect((await local(root).uiPage({ id: "a" })).content).toContain("[the map](secret/map.png)");
    expect(await local(root).uiLinksOut({ id: "a", all: true })).toMatchObject({ attachments: [], others: 0 });
    const s = sam(root);
    expect(await s.uiLinksOut({ id: "a" })).toMatchObject({ attachments: [], others: 1 });
    expect(taintOf(s)).toEqual([]);
    expect(await s.uiLinksOut({ id: "a", all: true })).toMatchObject({ attachments: [{ name: "map.png" }], others: 0 });
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("taints with the team a linked page's title names, and only counts that page until asked", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "[b](b.md)"),
      "knowledge/b.md": page({ id: "b", title: "Steps ([the vault](vault.md))" }),
      "knowledge/vault.md": doc("vault", "x", { acl: "security" }),
    });
    const s = sam(root);
    expect(await s.uiLinksOut({ id: "a" })).toMatchObject({ pages: [], others: 1 });
    expect(taintOf(s)).toEqual([]);
    expect(ids(await s.uiLinksOut({ id: "a", all: true }))).toEqual(["b"]);
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("names no hidden page even for a path redaction left in the text", async () => {
    const g = kb();
    g.write({ "knowledge/a.md": page({ id: "a" }), "knowledge/b.md": page({ id: "b" }), "knowledge/vault.md": page({ id: "vault", acl: "security" }) });
    // Redaction takes a hidden page's link out first, so only a call past it reaches these checks: today's page's, then an old version's.
    const at = (s: KnowledgeService, who: Identity) => {
      const inner = s as unknown as { pagesAt(p: Page, links: string[], who: Identity, repo: Repo): Page[]; linksNow(repo: Repo, p: Page, who: Identity, links: string[], kept: Page[]): Record<string, string>; current(): Repo };
      const repo = inner.current();
      const [a, links] = [repo.byId.get("a")!, ["b.md", "vault.md"]];
      return [inner.pagesAt(a, links, who, repo).map((p) => p.id), Object.values(inner.linksNow(repo, a, who, links, []))];
    };
    expect(at(local(g.root), LOCAL_IDENTITY)).toEqual([["b"], ["b"]]);
    expect(at(sam(g.root), SAM)).toEqual([["b", "vault"], ["b", "vault"]]);
  });

  it("taints, in a session that read nothing else, with the page and the teams its text names", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "[b](b.md)"),
      "knowledge/b.md": doc("b", "x"),
      "knowledge/s1.md": doc("s1", "[s2](s2.md)", { acl: "security" }),
      "knowledge/s2.md": doc("s2", "x", { acl: "security" }),
      "knowledge/html.md": doc("html", '<a href="s2.md">the vault</a>'),
    });
    const plain = sam(root);
    await plain.uiLinksOut({ id: "a" });
    expect(taintOf(plain)).toEqual([]);
    for (const id of ["s1", "html"]) {
      const s = sam(root);
      await s.uiLinksOut({ id });
      expect(taintOf(s)).toEqual(["security"]);
    }
  });

  it("looks for a bounded number of files, and says so", async () => {
    const many = Array.from({ length: ATTACHMENTS_LISTED + 1 }, (_, i) => `[x](a.assets/${i}.png)`).join(" ");
    const root = folder({ "knowledge/a.md": doc("a", many), [`knowledge/a.assets/0.png`]: png(), [`knowledge/a.assets/${ATTACHMENTS_LISTED}.png`]: png() });
    expect(await local(root).uiLinksOut({ id: "a" })).toMatchObject({ attachments: [{ name: "0.png" }], attachments_cut: true });
  });
});

describe("ui_related", () => {
  it("gives the pages that share a label, or that link to or are linked from the same pages, and says why", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "[hub](hub.md)", { applies_to: ["payments", "ledger"] }),
      // Shares a label, but the page links to it already.
      "knowledge/hub.md": doc("hub", "x", { applies_to: ["payments"] }),
      "knowledge/labels.md": doc("labels", "x", { applies_to: ["ledger", "payments", "other"] }),
      "knowledge/one.md": doc("one", "[hub](hub.md)", { applies_to: ["other"] }),
      "knowledge/list.md": doc("list", "[a](a.md) [listed](listed.md)"),
      "knowledge/listed.md": doc("listed", "x", { applies_to: ["payments"] }),
      "knowledge/nothing.md": doc("nothing", "x"),
      // Not these: it links to `a` already; it's retired.
      "knowledge/linker.md": doc("linker", "[a](a.md)", { applies_to: ["payments"] }),
      "knowledge/retired.md": doc("retired", "x", { applies_to: ["payments"], status: "deprecated" }),
    });
    const r = await local(root).uiRelated({ id: "a" });
    expect(r.pages.map((p) => [p.id, p.labels, p.links])).toEqual([
      ["labels", ["ledger", "payments"], 0],
      ["listed", ["payments"], 1],
      ["one", [], 1],
    ]);
    expect(r.others).toBe(0);
  });

  it("gives the first few, those with most in common first, then by title", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "x", { applies_to: ["p", "q"] }),
      ...Object.fromEntries(["g", "f", "e", "d", "c", "b"].map((id) => [`knowledge/${id}.md`, doc(id, "x", { applies_to: id === "g" ? ["p", "q"] : ["p"] })])),
    });
    expect(ids(await local(root).uiRelated({ id: "a" }))).toEqual(["g", "b", "c", "d", "e"]);
  });

  it("a page with too many links one way says nothing of the pages at their other ends", async () => {
    const near = (n: number) => {
      const spokes = Array.from({ length: n - 2 }, (_, i) => `s${i}`);
      return folder({
        "knowledge/a.md": doc("a", "[popular](popular.md)"),
        "knowledge/z.md": doc("z", "[popular](popular.md)"),
        "knowledge/y.md": doc("y", "x"),
        "knowledge/popular.md": doc("popular", "x"),
        // Its links: a, y, and the spokes.
        "knowledge/list.md": doc("list", `[a](a.md) [y](y.md) ${spokes.map((s) => `[${s}](${s}.md)`).join(" ")}`),
        ...Object.fromEntries(spokes.map((s) => [`knowledge/${s}.md`, doc(s, "[popular](popular.md)", { status: "deprecated" })])),
      });
    };
    expect(ids(await local(near(HUB_LINKS)).uiRelated({ id: "a" }))).toEqual(["y", "z"]);
    expect(ids(await local(near(HUB_LINKS + 1)).uiRelated({ id: "a" }))).toEqual([]);
  });

  it("reads no hidden page, and only counts what another audience's would add, until asked", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "[s](safe.md)", { applies_to: ["p"] }),
      "knowledge/b.md": doc("b", "x"),
      "knowledge/c.md": doc("c", "x", { applies_to: ["p"] }),
      // Both link to a page only security reads.
      "knowledge/d.md": doc("d", "[s](safe.md)"),
      "knowledge/safe.md": doc("safe", "x", { acl: "security" }),
      "knowledge/vault.md": doc("vault", "x", { acl: "security", applies_to: ["p"] }),
      // For security alone, it says a and b go together.
      "knowledge/map.md": doc("map", "[a](a.md) [b](b.md)", { acl: "security" }),
    });
    const outsider = await local(root).uiRelated({ id: "a", all: true });
    expect([ids(outsider), outsider.others]).toEqual([["c"], 0]);
    const s = sam(root);
    const r = await s.uiRelated({ id: "a" });
    expect([ids(r), r.others]).toEqual([["c"], 3]);
    expect(taintOf(s)).toEqual([]);
    const all = sam(root);
    // What was shown stays first; the rest follow it.
    expect(ids(await all.uiRelated({ id: "a", all: true }))).toEqual(["c", "b", "d", "vault"]);
    expect(taintOf(all)).toEqual(["security"]);
  });

  it("only adds to what's shown, when asked for the rest", async () => {
    const near = ["n1", "n2", "n3", "n4", "n5"];
    const root = folder({
      "knowledge/a.md": doc("a", "x", { applies_to: ["p", "q"] }),
      ...Object.fromEntries(near.map((id) => [`knowledge/${id}.md`, doc(id, "x", { applies_to: ["p"] })])),
      // More in common than any of those, so it's first of the five where it counts.
      "knowledge/vault.md": doc("vault", "x", { acl: "security", applies_to: ["p", "q"] }),
    });
    const [some, all] = [await sam(root).uiRelated({ id: "a" }), await sam(root).uiRelated({ id: "a", all: true })];
    expect([ids(some), some.others]).toEqual([near, 1]);
    expect([ids(all), all.others]).toEqual([[...near, "vault"], 0]);

    // A list whose links to a team's pages count only once those are asked for: then it's too long to say anything.
    const far = Array.from({ length: HUB_LINKS }, (_, i) => `s${i}`);
    const listed = folder({
      "knowledge/a.md": doc("a", "x"),
      "knowledge/y.md": doc("y", "x"),
      ...Object.fromEntries(far.map((id) => [`knowledge/${id}.md`, doc(id, "x", { acl: "security" })])),
      "knowledge/list.md": doc("list", ["a", "y", ...far].map((id) => `[${id}](${id}.md)`).join(" ")),
    });
    expect(ids(await sam(listed).uiRelated({ id: "a" }))).toEqual(["y"]);
    expect(ids(await sam(listed).uiRelated({ id: "a", all: true }))).toEqual(["y"]);
  });

  it("taints with a team's page related by a label alone", async () => {
    const root = folder({ "knowledge/a.md": doc("a", "x", { applies_to: ["p"] }), "knowledge/vault.md": doc("vault", "x", { acl: "security", applies_to: ["p"] }) });
    const s = sam(root);
    expect(ids(await s.uiRelated({ id: "a", all: true }))).toEqual(["vault"]);
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("a count that came through another audience's page taints with it, though every page shown is internal", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "x"),
      "knowledge/b.md": doc("b", "x"),
      "knowledge/map.md": doc("map", "[a](a.md) [b](b.md)", { acl: "security" }),
    });
    const s = sam(root);
    expect((await s.uiRelated({ id: "a", all: true })).pages).toMatchObject([{ id: "b", links: 1 }]);
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("taints by default too: a team page's own related pages, in a session that read nothing else", async () => {
    const root = folder({
      "knowledge/a.md": doc("a", "x", { acl: "security", applies_to: ["p"] }),
      "knowledge/b.md": doc("b", "x", { acl: "security", applies_to: ["p"] }),
      "knowledge/c.md": doc("c", "x", { acl: "security" }),
    });
    for (const [id, found] of [["a", ["b"]], ["c", []]] as const) {
      const s = sam(root);
      expect(ids(await s.uiRelated({ id }))).toEqual(found);
      expect(taintOf(s)).toEqual(["security"]);
    }
  });
});

describe("ui_links_out and ui_related answer a hidden id as one that isn't there", () => {
  it.each([
    ["ui_links_out", (s: KnowledgeService, id: string) => s.uiLinksOut({ id })],
    ["ui_related", (s: KnowledgeService, id: string) => s.uiRelated({ id })],
  ])("%s", async (_name, call) => {
    const root = folder({ "knowledge/vault.md": doc("vault", "x", { acl: "security" }) });
    const [hidden, unknown] = [await rejection(call(local(root), "vault")), await rejection(call(local(root), "nosuch"))];
    expect(hidden).toMatchObject({ code: "not_found", message: "no page with id `vault`" });
    expect(unknown).toMatchObject({ code: "not_found", message: "no page with id `nosuch`" });
  });
});
