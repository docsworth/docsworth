import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider, LOCAL_IDENTITY } from "../src/core/identity.js";
import type { Page, Repo } from "../src/core/repo.js";
import { ATTACHMENTS_LISTED, KnowledgeService, type ToolError } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { type GitFixture, gitAt } from "./git-fixture.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW, page } from "./helpers.js";
import { png } from "./image-fixtures.js";

// ui_restore: an old version's text, title and description proposed again, through propose_edit and
// under all its checks. Never a direct write, never a verification, never over a change the person
// didn't see, and never text they weren't shown.

const PATH = "knowledge/onboarding/tour.md";
const tour = (body: string, fm: Record<string, unknown> = {}) => page({ id: "guide-tour", title: "The tour", type: "guide", owner_team: "devex", last_verified: "2026-10-10", description: "Where to go.", ...fm }, body);
const V1 = tour("# The first tour\r\n\r\nFirst stop: [the stop](stop.md#top), [old](gone.md), ![map](tour.assets/map.png), ![none](tour.assets/none.png), [out](https://example.com/a.md).\n", { title: "The first tour", description: "How it was.", owner_team: "platform", status: "draft", last_verified: "2026-07-01", review_every: "30d" });
const V2 = tour("# The tour\n\nSecond stop.\n");
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);

const done: (() => void)[] = [];
afterEach(() => done.splice(0).forEach((c) => c()));
const write = (root: string, files: Record<string, string | Buffer>) => {
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), content);
  }
};
const START = {
  [PATH]: V1,
  "knowledge/onboarding/stop.md": page({ id: "guide-stop", title: "The stop", type: "guide", owner_team: "devex" }),
  "knowledge/onboarding/gone.md": page({ id: "guide-gone", title: "Gone", type: "guide", owner_team: "devex" }),
  "knowledge/onboarding/tour.assets/map.png": png(),
};

describe("in GitHub mode", () => {
  let root: string;
  let g: GitFixture;
  let gh: FakeGitHub;
  let v1: string;
  /** GitHub's default branch as the checkout is. */
  const publish = () => {
    gh = new FakeGitHub("acme/knowledge", "acme", { sam: { login: "sam", teams: ["security"], push: true }, bo: { login: "bo", teams: ["devex"], push: true }, reader: { login: "reader", teams: ["devex"], push: false } }, root);
  };
  beforeEach(() => {
    const acme = acmeOnGitHub();
    done.push(acme.cleanup);
    root = acme.root;
    g = gitAt(root);
    write(root, START);
    v1 = g.commit("2026-07-01", "Tour, with Rotate database credentials", "Ana");
    write(root, { [PATH]: V2 });
    g.remove("knowledge/onboarding/gone.md");
    g.commit("2026-08-01", "s", "Bo");
    publish();
  });
  afterEach(() => expect(gh.violations).toEqual([]));
  const as = (login: string, fetch = gh.fetch) => new KnowledgeService(root, new IdentityProvider(loadConfig(root), new GitHubClient(login, { fetch })), () => NOW);
  /** `login`, having opened the version: what the view then sends. */
  const opened = async (login: string, at = v1, fetch?: typeof gh.fetch) => {
    const s = as(login, fetch);
    const v = (await s.uiHistory({ id: "guide-tour", at })) as { now: string; broken: string[]; redacted?: true };
    return { s, v, args: { id: "guide-tour", at, reason: "The first was right.", version: v.now } };
  };

  it("opens a pull request with the version's text, title and description, and everything else as it is", async () => {
    const { s, v, args } = await opened("bo");
    expect(v.broken).toEqual(["gone.md", "tour.assets/none.png"]);
    expect(v.redacted).toBeUndefined();
    const r = (await s.uiRestore(args)) as { pr_number: number; branch: string };
    expect(gh.file(PATH)).toBe(V2);
    const next = gh.file(PATH, r.branch)!;
    const body = (t: string) => t.slice(t.indexOf("\n---\n", 4) + 5);
    expect(body(next)).toBe(body(V1));
    expect(next.slice(0, -body(next).length)).toBe(V2.slice(0, -body(V2).length).replace("The tour", "The first tour").replace("Where to go.", "How it was."));
    const pull = gh.pulls.find((p) => p.number === r.pr_number)!;
    expect(pull.title).toBe("Restore the version of 2026-07-01: The tour");
    expect(pull.body).toContain(`as commit ${v1} left them, on 2026-07-01`);
    expect(pull.body).toContain("The first was right.");
    expect(pull.body).toContain("**Links that lead nowhere now, or to another page:** 2.");
    expect(pull.body).toContain("**Fields changed:** description, title");
    // No commit's subject, and nobody's name from it.
    expect(JSON.stringify(pull)).not.toMatch(/Rotate database|Ana/);
  });

  it("is refused where the page changed since the version was opened, here or on the default branch", async () => {
    const changed = { code: "unavailable", message: expect.stringContaining("changed since you opened this version") };
    const { s, args } = await opened("bo");
    write(root, { [PATH]: `${V2}\nA fix.\n` });
    g.commit("2026-09-01", "s", "Cy");
    gh.push("main", PATH, `${V2}\nA fix.\n`);
    s.invalidate();
    expect(await rejection(s.uiRestore(args))).toMatchObject(changed);
    expect(gh.createdBranches.size).toBe(0);
  });

  it("is refused where the default branch changed while it was asked for", async () => {
    let restoring = false;
    const late: typeof gh.fetch = async (url, init) => {
      if (restoring && String(url).includes("/contents/")) {
        restoring = false;
        gh.push("main", PATH, `${V2}\nA fix.\n`);
      }
      return gh.fetch(url, init);
    };
    const { s, args } = await opened("bo", v1, late);
    restoring = true;
    // Here the checkout is behind, so a reload alone would show the same page: it says what to do.
    expect(await rejection(s.uiRestore(args))).toMatchObject({ code: "unavailable", message: expect.stringMatching(/changed since you opened this version.*the server's checkout is behind main: update that first$/) });
    expect(restoring).toBe(false);
    expect(gh.createdBranches.size).toBe(0);
  });

  it("is refused for a version not shown whole, even where no placeholder says so", async () => {
    // A hidden page's reference definition, with nothing using it, leaves no placeholder.
    write(root, { [PATH]: tour("# The tour\n\nThird stop.\n\n[keys]: ../security/rotate-db-credentials.md\n") });
    const hidden = g.commit("2026-09-01", "s", "Cy");
    write(root, { [PATH]: V2 });
    g.commit("2026-09-02", "s", "Cy");
    publish();
    const { s, v, args } = await opened("bo", hidden);
    expect(v.redacted).toBe(true);
    expect(JSON.stringify(v)).not.toContain("rotate-db");
    const e = await rejection(s.uiRestore(args));
    expect(e).toMatchObject({ code: "invalid", message: expect.stringContaining("links to pages you can't see, or that aren't there, so it can't be restored from your view; ask someone on devex") });
    expect(gh.createdBranches.size).toBe(0);
  });

  it("is refused for a version from when the page was for another audience, even to that one, as for one that never was", async () => {
    write(root, { [PATH]: tour("# The tour\n\nThe vault is under the stairs.\n", { acl: "security" }) });
    const narrow = g.commit("2026-09-01", "s", "Cy");
    write(root, { [PATH]: V2 });
    const newest = g.commit("2026-09-02", "s", "Cy");
    publish();
    const never = "a".repeat(40);
    for (const login of ["bo", "sam"]) {
      const { s, args } = await opened(login, newest);
      const [a, b] = await Promise.all([narrow, never].map((at) => rejection(s.uiRestore({ ...args, at }))));
      expect(a).toMatchObject({ code: "not_found", message: `no change \`${narrow}\` to \`guide-tour\`` });
      expect([b!.code, b!.message.replace(never, narrow)]).toEqual([a!.code, a!.message]);
    }
    expect(gh.createdBranches.size).toBe(0);
  });

  it("is refused for a version that's withheld, or that took the page away", async () => {
    // Withheld: the config of that commit can't be read, so nor can what its links were.
    const config = readFileSync(join(root, ".knowledge/config.yaml"), "utf8");
    write(root, { [PATH]: tour("# The tour\n\nThird stop.\n"), ".knowledge/config.yaml": "github: [" });
    const broken = g.commit("2026-09-01", "s", "Cy");
    g.remove(PATH);
    write(root, { ".knowledge/config.yaml": config });
    const removed = g.commit("2026-09-02", "s", "Cy");
    write(root, { [PATH]: V2 });
    g.commit("2026-09-03", "s", "Cy");
    publish();
    for (const [at, side] of [[broken, { withheld: true }], [removed, { absent: true }]] as const) {
      const { s, v, args } = await opened("bo", at);
      expect(v).toMatchObject({ version: side });
      expect(await rejection(s.uiRestore(args))).toMatchObject({ code: "invalid", message: `the version of \`guide-tour\` that \`${at}\` left can't be shown, so it can't be restored` });
    }
    expect(gh.createdBranches.size).toBe(0);
  });

  it("is refused where today's page links to a page they can't see: restoring would drop the link unseen", async () => {
    write(root, { [PATH]: tour("# The tour\n\n[keys](../security/rotate-db-credentials.md)\n") });
    const newest = g.commit("2026-09-01", "s", "Cy");
    publish();
    const { s, args } = await opened("bo");
    // Nor does the newest say it's what the page says today: that would compare links they can't see.
    expect((await opened("bo", newest)).v).toMatchObject({ redacted: true });
    expect((await opened("bo", newest)).v).not.toHaveProperty("same");
    expect((await opened("sam", newest)).v).toMatchObject({ same: true });
    expect(await rejection(s.uiRestore(args))).toMatchObject({ code: "invalid", message: expect.stringContaining("would overwrite or drop those links") });
    expect(gh.createdBranches.size).toBe(0);
  });

  it("carries a team's page nowhere: a session that read one can't restore an internal page", async () => {
    const { s, args } = await opened("sam");
    await s.uiPage({ id: "rb-rotate-db-creds" });
    expect(await rejection(s.uiRestore(args))).toMatchObject({ code: "forbidden", message: expect.stringContaining("this session read pages restricted to @acme/security") });
  });

  it("lists a link another page has taken the path of, and one to a page they can't see as one that's gone", async () => {
    expect((await opened("bo")).v.broken).not.toContain("stop.md#top");
    write(root, { "knowledge/onboarding/stops/stop.md": START["knowledge/onboarding/stop.md"], "knowledge/onboarding/stop.md": page({ id: "guide-other", title: "Another stop", type: "guide", owner_team: "devex" }) });
    g.commit("2026-09-01", "s", "Cy");
    expect((await opened("bo")).v.broken).toContain("stop.md#top");
    // Redaction takes a hidden page's link out first, so only a call past it reaches this.
    const s = as("bo");
    const who = await (s as unknown as { identity: IdentityProvider }).identity.get();
    const inner = s as unknown as { brokenNow(repo: Repo, p: Page, who: Identity, dests: string[], kept: Page[]): { links: string[] }; current(): Repo };
    const repo = inner.current();
    const dests = ["stops/stop.md", "../security/rotate-db-credentials.md", "nowhere.md"];
    expect(inner.brokenNow(repo, repo.byId.get("guide-tour")!, who, dests, []).links).toEqual(dests.slice(1));
  });

  it("needs a reason, push access, and a version the page's history lists", async () => {
    const { s, args } = await opened("bo");
    expect(await rejection(s.uiRestore({ ...args, reason: " " }))).toMatchObject({ code: "invalid", message: "a reason is required" });
    expect(await rejection(s.uiRestore({ ...args, at: "a".repeat(40) }))).toMatchObject({ code: "not_found" });
    const r = await opened("reader");
    expect(await rejection(r.s.uiRestore(r.args))).toMatchObject({ code: "forbidden", message: expect.stringContaining("no push access") });
    // A hidden page and none at all: one refusal.
    const [a, b] = await Promise.all(["rb-rotate-db-creds", "no-such-page"].map((id) => rejection(s.uiRestore({ ...args, id }))));
    expect([a!.code, a!.message.replace("rb-rotate-db-creds", "X")]).toEqual([b!.code, b!.message.replace("no-such-page", "X")]);
    expect(gh.createdBranches.size).toBe(0);
  });

  it("answers to propose_edit's policy", async () => {
    write(root, { ".knowledge/config.yaml": `${readFileSync(join(root, ".knowledge/config.yaml"), "utf8")}\npolicy:\n  tools:\n    propose_edit: { teams: [platform] }\n` });
    const { s, args } = await opened("bo");
    expect(await rejection(s.uiRestore(args))).toMatchObject({ code: "forbidden", message: expect.stringContaining("propose_edit") });
    expect(gh.createdBranches.size).toBe(0);
  });
});

describe("in a folder outside git (local mode)", () => {
  it("changes the file at once, as a draft whose verified version stands, and verifies nothing", async () => {
    const copy = copyAcme();
    done.push(copy.cleanup);
    const root = copy.root;
    const canonical = tour("# The tour\n\nFirst stop.\n", { title: "The first tour" });
    write(root, { [PATH]: canonical });
    const s = new KnowledgeService(root, fixedIdentity({ ...LOCAL_IDENTITY, login: "Dana", canWrite: true }), () => NOW);
    await s.proposeEdit({ id: "guide-tour", edits: [{ old: "First stop.", new: "Second stop." }, { old: "title: The first tour", new: "title: The tour" }], reason: "r" });
    const list = (await s.uiHistory({ id: "guide-tour" })).commits!;
    const first = list.at(-1)!.sha;
    const v = (await s.uiHistory({ id: "guide-tour", at: first })) as { now: string };
    // A file changed on disk since: refused, and left alone.
    const second = readFileSync(join(root, PATH), "utf8");
    write(root, { [PATH]: `${second}\nBy hand.\n` });
    s.invalidate();
    expect(await rejection(s.uiRestore({ id: "guide-tour", at: first, reason: "r", version: v.now }))).toMatchObject({ code: "unavailable", message: expect.stringContaining("changed since you opened this version") });
    expect(readFileSync(join(root, PATH), "utf8")).toBe(`${second}\nBy hand.\n`);
    const again = (await s.uiHistory({ id: "guide-tour", at: first })) as { now: string };
    expect(await s.uiRestore({ id: "guide-tour", at: first, reason: "The first was right.", version: again.now })).toMatchObject({ applied: true, status: "draft" });
    expect(readFileSync(join(root, PATH), "utf8")).toBe(canonical.replace("status: canonical", "status: draft"));
    expect((await s.uiHistory({ id: "guide-tour" })).commits!.length).toBeGreaterThan(list.length);
  });
});

describe("in a git checkout (local mode)", () => {
  const checkout = () => {
    const copy = copyAcme();
    done.push(copy.cleanup);
    const s = new KnowledgeService(copy.root, fixedIdentity({ ...LOCAL_IDENTITY, login: "Dana", canWrite: true }), () => NOW);
    const put = (files: Record<string, string>) => {
      write(copy.root, files);
      s.invalidate();
    };
    return { root: copy.root, g: gitAt(copy.root), s, put };
  };
  type At = { now: string; broken: string[]; broken_cut?: true; same?: true; uncommitted?: true };

  it("undoes an edit nobody committed, from the newest commit, and says where there's nothing to undo", async () => {
    const { root, g, s, put } = checkout();
    put({ [PATH]: V2 });
    const newest = g.commit("2026-08-01", "s", "Bo");
    const at = async () => (await s.uiHistory({ id: "guide-tour", at: newest })) as unknown as At;
    const clean = await at();
    expect([clean.same, clean.uncommitted]).toEqual([true, undefined]);
    // Another page's edit isn't this one's.
    put({ "knowledge/glossary.md": `${readFileSync(join(root, "knowledge/glossary.md"), "utf8")}\nOne more.\n` });
    expect((await at()).uncommitted).toBeUndefined();
    await s.proposeEdit({ id: "guide-tour", edits: [{ old: "Second stop.", new: "Third stop." }], reason: "r" });
    const edited = await at();
    expect([edited.same, edited.uncommitted]).toEqual([undefined, true]);
    expect(await s.uiRestore({ id: "guide-tour", at: newest, reason: "r", version: edited.now })).toMatchObject({ applied: true });
    expect(readFileSync(join(root, PATH), "utf8")).toContain("Second stop.");
    // Its status alone differs now, which no restore brings back; a title or a description alone would come back.
    expect((await at()).same).toBe(true);
    for (const fm of [{ title: "Another tour" }, { description: "Elsewhere." }]) {
      put({ [PATH]: tour("# The tour\n\nSecond stop.\n", fm) });
      expect((await at()).same).toBeUndefined();
    }
  });

  it("takes away a description the version didn't have", async () => {
    const { root, g, s, put } = checkout();
    const bare = V2.replace(/^description: .*\n/m, "");
    put({ [PATH]: bare });
    const first = g.commit("2026-08-01", "s", "Bo");
    put({ [PATH]: V2.replace("Second stop.", "Third stop.") });
    g.commit("2026-08-02", "s", "Bo");
    const { now } = (await s.uiHistory({ id: "guide-tour", at: first })) as unknown as At;
    await s.uiRestore({ id: "guide-tour", at: first, reason: "r", version: now });
    expect(bare).not.toContain("description:");
    expect(readFileSync(join(root, PATH), "utf8")).toBe(bare.replace("status: canonical", "status: draft"));
  });

  it("looks for each file a version links once, and for a bounded number, and says so", async () => {
    const { g, s, put } = checkout();
    const looked: string[] = [];
    const priv = s as unknown as { besideOf(path: string, who: Identity): unknown };
    const real = priv.besideOf.bind(s);
    priv.besideOf = (path, who) => {
      looked.push(path);
      return real(path, who);
    };
    const at = async (sha: string) => {
      looked.length = 0;
      return (await s.uiHistory({ id: "guide-tour", at: sha })) as unknown as At;
    };
    const links = (n: number, dest: (i: number) => string) => Array.from({ length: n }, (_, i) => `[x](${dest(i)})`).join("\n");
    put({ [PATH]: tour(`# The tour\n\n${links(300, (i) => `none.pdf#page=${i}`)}\n`) });
    const one = await at(g.commit("2026-08-01", "s", "Bo"));
    expect([looked.length, one.broken.length, one.broken_cut]).toEqual([1, 300, undefined]);
    put({ [PATH]: tour(`# The tour\n\n${links(ATTACHMENTS_LISTED + 5, (i) => `none-${i}.pdf`)}\n`) });
    const many = g.commit("2026-08-02", "s", "Bo");
    const cut = await at(many);
    expect([looked.length, cut.broken.length, cut.broken_cut]).toEqual([ATTACHMENTS_LISTED, ATTACHMENTS_LISTED, true]);
    // A comparison looks for none.
    looked.length = 0;
    await s.uiHistory({ id: "guide-tour", commit: many });
    expect(looked).toEqual([]);
  });
});
