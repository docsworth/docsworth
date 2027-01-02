import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { NOT_NOTED } from "../src/core/landing.js";
import { SIMILAR_NOTES } from "../src/core/mcp/text.js";
import { forgetPrFiles, KnowledgeService, resetSourceCaches } from "../src/core/service.js";
import { PrLedger } from "../src/core/team/ledger.js";
import { CANT_READ, CommentLimit, teamWrites } from "../src/core/team/writes.js";
import { parseRecord, RECORDS_BRANCH, recordPath } from "../src/core/verifications.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeSourceRepos } from "./fake-source-repos.js";
import { acmeOnGitHub, asPr, NOW, page, overHttp, readAndVerify } from "./helpers.js";
import { png } from "./image-fixtures.js";

// Team mode's writes (R21–R24): the person is checked as the caller is today, and the server's
// account writes, with the server's token. Each commit credits the person; a PR is the person's
// to add to only where the server's ledger says it opened it for them; and a page's sources are
// read only from repositories GitHub says the person can read. The fake's write-rule check runs
// after every test: nothing may land on the default branch, or on a branch the server didn't make.

const DEPLOY = "knowledge/runbooks/deploy-production.md";
/** A branch of propose_edit's shape that Docsworth didn't make. */
const RAW = "docsworth/propose/rb-deploy-prod-20261102T120000-abc123";
const SERVER = "docsbot";
const IDS: Record<string, number> = { alice: 1001, bob: 1002, nopush: 1003, sam: 1004 };
const credit = (login: string) => `Co-authored-by: ${login} <${IDS[login]}+${login}@users.noreply.github.com>`;

const cleanups: (() => void)[] = [];
let gh: FakeGitHub;
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  resetSourceCaches();
  forgetPrFiles();
  expect(gh.violations).toEqual([]);
});

function teamFixture(opts: { serverPush?: boolean } = {}) {
  const acme = acmeOnGitHub();
  cleanups.push(acme.cleanup);
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      [SERVER]: { login: SERVER, teams: [], push: true },
      alice: { login: "alice", teams: ["platform"], push: true, id: IDS.alice },
      bob: { login: "bob", teams: ["platform"], push: true, id: IDS.bob },
      nopush: { login: "nopush", teams: ["platform"], push: false, id: IDS.nopush },
      sam: { login: "sam", teams: ["security"], push: true, id: IDS.sam },
      carl: { login: "carl", teams: [], push: false, id: 1007 },
    },
    acme.root,
  );
  const state = mkdtempSync(join(tmpdir(), "docsworth-team-writes-"));
  cleanups.push(() => rmSync(state, { recursive: true, force: true }));
  const ledger = new PrLedger(join(state, "repo"));
  // `after` runs once GitHub has answered a request of the server's, before the answer arrives.
  let after: ((url: string) => void) | null = null;
  const fetch = async (url: string, init?: RequestInit) => {
    const r = await gh.fetch(url, init);
    after?.(String(url));
    return r;
  };
  const server = new GitHubClient(SERVER, { fetch, sleep: async () => {} });
  /** A session of `login`'s: their identity, the server's client and account. */
  const as = (login: string, o: { ledger?: PrLedger } = {}) => {
    const u = gh.users[login]!;
    const who: Identity = { mode: "github", login, teams: new Set(u.teams), repoAccess: true, canWrite: u.push };
    const person = { userId: IDS[login]!, login, tokenId: `tok-${login}` };
    const writes = teamWrites({ person, ledger: o.ledger ?? ledger, gh: () => server, serverLogin: SERVER, serverCanWrite: opts.serverPush ?? true, now: () => NOW, comments: new CommentLimit() });
    return overHttp(new KnowledgeService(acme.root, { get: async () => who, fresh: async () => who, github: server }, () => NOW, undefined, writes)); // team mode is HTTP only
  };
  /** Set a file on main and in the checkout alike. */
  const both = (path: string, content: string) => {
    gh.push("main", path, content);
    mkdirSync(dirname(join(acme.root, path)), { recursive: true });
    writeFileSync(join(acme.root, path), content);
  };
  /** The messages of the commits made since `before`, but the fake's own. */
  const since = (before: ReadonlySet<string>) => [...gh.commits.entries()].filter(([c]) => !before.has(c)).map(([, r]) => r.message);
  return { root: acme.root, state, ledger, as, both, since, server, after: (fn: (url: string) => void) => (after = fn) };
}

const refusal = (message: string, code: string) => expect.objectContaining({ message, code });
const NOT_YOURS = (n: number, id = "rb-deploy-prod") => refusal(`no open Docsworth PR #${n} of yours changes only \`${id}\``, "not_found");
const soak = { id: "rb-deploy-prod", edits: [{ old: "for at least 30 minutes", new: "for at least 45 minutes" }], reason: "Soak longer." };

describe("writes as the server's account, crediting the person (R21, R22)", () => {
  it("opens Alice's PR as the server's account, with her as co-author of its commit and named in its body", async () => {
    const t = teamFixture();
    const before = new Set(gh.commits.keys());
    const r = asPr(await t.as("alice").proposeEdit(soak));
    const pr = gh.pulls.find((p) => p.number === r.pr_number)!;
    expect(pr.user).toBe(SERVER);
    expect(pr.body).toContain("on behalf of @alice");
    const messages = t.since(before);
    expect(messages.length).toBeGreaterThan(0);
    for (const m of messages) expect(m.endsWith(`\n\n${credit("alice")}`)).toBe(true);
    expect(r).not.toHaveProperty("note");
  });

  it("credits her in a change of several files, an update to her own PR, a draft, and a verify by PR and by record", async () => {
    const t = teamFixture();
    t.both("knowledge/runbooks/warm-cache.md", page({ id: "rb-warm-cache", title: "Warm the cache", type: "runbook", owner_team: "platform", status: "draft" }));
    const alice = t.as("alice");
    const before = new Set(gh.commits.keys());
    const opened = asPr(await alice.proposeEdit({ id: "rb-deploy-prod", append: "![soak](deploy-production.assets/soak.png)", attachments: [{ name: "soak.png", data: png().toString("base64") }], reason: "r" }));
    await alice.proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "One more line.", reason: "r" });
    await alice.draftPage({ type: "runbook", title: "Drain a node", owner_team: "platform", body: "# Drain a node\n\nSteps.\n", reason: "r" });
    await readAndVerify(alice, "rb-warm-cache");
    await readAndVerify(alice, "rb-scale-cluster");
    const messages = t.since(before);
    // The change, the update, the draft, the verify by PR, and the record.
    expect(messages.length).toBeGreaterThanOrEqual(5);
    for (const m of messages) expect(m).toMatch(new RegExp(`\\n\\n${credit("alice").replace(/[.+]/g, "\\$&")}$`));
    expect(gh.pulls.every((p) => p.user === SERVER)).toBe(true);
    const record = parseRecord(Buffer.from(gh.file(recordPath("rb-scale-cluster"), RECORDS_BRANCH)!, "utf8"));
    expect(record?.by).toBe("alice");
  });

  it("refuses a person without push, writing nothing", async () => {
    const t = teamFixture();
    const heads = new Map(gh.heads);
    await expect(t.as("nopush").proposeEdit(soak)).rejects.toThrow(refusal("@nopush has no push access to acme/knowledge", "forbidden"));
    expect(gh.heads).toEqual(heads);
    expect(gh.pulls).toEqual([]);
  });

  it("refuses every write while the server's account has no push, and still serves reads", async () => {
    const t = teamFixture({ serverPush: false });
    const heads = new Map(gh.heads);
    const unavailable = refusal("the server's account has no push access to acme/knowledge", "unavailable");
    await expect(t.as("alice").proposeEdit(soak)).rejects.toThrow(unavailable);
    await expect(t.as("alice").verify({ id: "rb-scale-cluster" })).rejects.toThrow(unavailable);
    await expect(t.as("alice").draftPage({ type: "runbook", title: "Drain a node", owner_team: "platform", body: "# Drain\n", reason: "r" })).rejects.toThrow(unavailable);
    expect(gh.heads).toEqual(heads);
    expect((await t.as("alice").read({ id: "rb-deploy-prod" })).id).toBe("rb-deploy-prod");
  });

  // The person can't update the server's checkout, so the refusal says who can.
  it("records only the text she read, and says whose the server's checkout is to update", async () => {
    const t = teamFixture();
    const path = "knowledge/runbooks/scale-k8s-cluster.md";
    const alice = t.as("alice");
    const page = await alice.uiPage({ id: "rb-scale-cluster" });
    if (!("version" in page) || !page.version) throw new Error("ui_page gives a page's version");
    const read = gh.file(path)!;
    gh.push("main", path, `${read}\nA step nobody on this server has read.\n`);
    await expect(alice.verify({ id: "rb-scale-cluster", version: page.version })).rejects.toThrow(
      refusal("`rb-scale-cluster` on main isn't the text you read; ask whoever runs this server to update its checkout, then read the page again and verify", "unavailable"),
    );
    expect(gh.heads.has(RECORDS_BRANCH)).toBe(false);
    gh.push("main", path, read);
    await alice.verify({ id: "rb-scale-cluster", version: page.version });
    expect(parseRecord(Buffer.from(gh.file(recordPath("rb-scale-cluster"), RECORDS_BRANCH)!, "utf8"))?.commit).toBe(gh.heads.get("main"));
  });

  it("refuses verify to a person not on the owning team", async () => {
    const t = teamFixture();
    await expect(t.as("sam").verify({ id: "rb-scale-cluster" })).rejects.toThrow(refusal("only members of @acme/platform can verify `rb-scale-cluster`", "forbidden"));
    expect(gh.heads.has(RECORDS_BRANCH)).toBe(false);
  });
});

describe("a person's own PR, by the ledger (R23)", () => {
  it("lets Alice add to her PR, and gives Bob the one not-found for it", async () => {
    const t = teamFixture();
    const opened = asPr(await t.as("alice").proposeEdit(soak));
    const tip = gh.heads.get(opened.branch);
    await expect(t.as("bob").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "Bob's line.", reason: "r" })).rejects.toThrow(NOT_YOURS(opened.pr_number));
    expect(gh.heads.get(opened.branch)).toBe(tip);
    const r = await t.as("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "Alice's line.", reason: "r" });
    expect(r).toMatchObject({ pr_number: opened.pr_number, updated: true });
    expect(gh.heads.get(opened.branch)).not.toBe(tip);
  });

  it("lets Alice add a verified page to her own draft PR, credited to her, and gives Bob, on her team, the one not-found", async () => {
    const t = teamFixture();
    const page = { type: "runbook", title: "Drain a node", owner_team: "platform", body: "# Drain a node\n\nSteps.\n", reason: "r", verified: true } as const;
    const opened = await t.as("alice").draftPage(page);
    expect(gh.pulls.find((p) => p.number === opened.pr_number)?.user).toBe(SERVER);
    const tip = gh.heads.get(opened.branch!);
    await expect(t.as("bob").draftPage({ ...page, title: "Cordon a node", pr_number: opened.pr_number })).rejects.toThrow(
      refusal(`no open Docsworth draft PR #${opened.pr_number} of yours adds verified pages for @acme/platform to \`internal\`, as this one would be`, "not_found"),
    );
    expect(gh.heads.get(opened.branch!)).toBe(tip);
    const before = new Set(gh.commits.keys());
    const r = await t.as("alice").draftPage({ ...page, title: "Cordon a node", pr_number: opened.pr_number });
    expect(r).toMatchObject({ pr_number: opened.pr_number, branch: opened.branch, updated: true });
    const [message] = [...gh.commits.entries()].filter(([c]) => !before.has(c)).map(([, c]) => c.message);
    expect(message).toMatch(new RegExp(`^docs\\(${r.id}\\): new page, verified by @alice\\n`));
    expect(message).toContain(credit("alice"));
  });

  it("gives the one not-found for a PR the server's account opened outside Docsworth's team mode", async () => {
    const t = teamFixture();
    // A real propose_edit PR by the server's account, with its own token: nothing in the ledger.
    const own = new KnowledgeService(t.root, new IdentityProvider(loadConfig(t.root), t.server), () => NOW);
    const opened = asPr(await own.proposeEdit(soak));
    expect(gh.pulls.find((p) => p.number === opened.pr_number)?.user).toBe(SERVER);
    const tip = gh.heads.get(opened.branch);
    await expect(t.as("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "x", reason: "r" })).rejects.toThrow(NOT_YOURS(opened.pr_number));
    expect(gh.heads.get(opened.branch)).toBe(tip);
  });

  it("gives the one not-found once the ledger's entry for the number names another branch", async () => {
    const t = teamFixture();
    const opened = asPr(await t.as("alice").proposeEdit(soak));
    t.ledger.record({ number: opened.pr_number, branch: `${opened.branch}-x`, userId: IDS.alice!, login: "alice", opened: NOW.toISOString() });
    const tip = gh.heads.get(opened.branch);
    await expect(t.as("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "x", reason: "r" })).rejects.toThrow(NOT_YOURS(opened.pr_number));
    expect(gh.heads.get(opened.branch)).toBe(tip);
  });

  it("gives the one not-found for a PR the ledger names that someone other than the server's account opened", async () => {
    const t = teamFixture();
    // Alice's own PR, opened with her own token (a local-mode server, say), on Docsworth's branch shape.
    const own = new KnowledgeService(t.root, new IdentityProvider(loadConfig(t.root), new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} })), () => NOW);
    const opened = asPr(await own.proposeEdit(soak));
    expect(gh.pulls.find((p) => p.number === opened.pr_number)?.user).toBe("alice");
    t.ledger.record({ number: opened.pr_number, branch: opened.branch, userId: IDS.alice!, login: "alice", opened: NOW.toISOString() });
    const tip = gh.heads.get(opened.branch);
    await expect(t.as("alice").proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "x", reason: "r" })).rejects.toThrow(NOT_YOURS(opened.pr_number));
    expect(gh.heads.get(opened.branch)).toBe(tip);
  });

  it("leaves a PR the ledger couldn't note open, says so, and makes it nobody's", async () => {
    const t = teamFixture();
    const stuck = new PrLedger(join(t.state, "stuck"), { write: () => 0 });
    const r = asPr(await t.as("alice", { ledger: stuck }).proposeEdit(soak));
    expect(r.note).toBe(NOT_NOTED);
    expect(gh.pulls.find((p) => p.number === r.pr_number)?.state).toBe("open");
    await expect(t.as("alice", { ledger: stuck }).proposeEdit({ id: "rb-deploy-prod", pr_number: r.pr_number, append: "x", reason: "r" })).rejects.toThrow(NOT_YOURS(r.pr_number));
  });

  it("says so of a new page too, before what it says of the pages close to it", async () => {
    const t = teamFixture();
    const stuck = new PrLedger(join(t.state, "stuck"), { write: () => 0 });
    const draft = { type: "runbook", title: "Roll back a bad release", owner_team: "platform", body: "Run `shipyard rollback` to go back to the previous good SHA after a bad deploy.", reason: "r" } as const;
    const r = await t.as("alice", { ledger: stuck }).draftPage(draft);
    expect(r).toMatchObject({ similar: [{ id: "rb-rollback-deploy" }], note: `${NOT_NOTED}. ${SIMILAR_NOTES.github}` });
  });

  it("keeps the ledger across a restart", async () => {
    const t = teamFixture();
    const opened = asPr(await t.as("alice").proposeEdit(soak));
    const reread = new PrLedger(join(t.state, "repo"));
    expect(reread.get(opened.pr_number)).toEqual({ number: opened.pr_number, branch: opened.branch, userId: IDS.alice, login: "alice", opened: NOW.toISOString() });
    const r = await t.as("alice", { ledger: reread }).proposeEdit({ id: "rb-deploy-prod", pr_number: opened.pr_number, append: "Later.", reason: "r" });
    expect(r).toMatchObject({ updated: true });
  });

  it("says in ui_page_prs which PR is the caller's, and whom each is for", async () => {
    const t = teamFixture();
    const opened = asPr(await t.as("alice").proposeEdit(soak));
    const raw = gh.rawPull({ head: RAW, user: SERVER, files: [{ filename: DEPLOY, status: "modified", content: "x" }] });
    const prs = async (login: string) => {
      const r = await t.as(login).uiPagePrs({ id: "rb-deploy-prod" });
      if (!r.checked) throw new Error(r.why);
      return r.prs.map((p) => ({ number: p.number, author: p.author, yours: p.yours, for: (p as { for?: string | null }).for })).sort((a, b) => a.number - b.number);
    };
    expect(await prs("alice")).toEqual([
      { number: opened.pr_number, author: SERVER, yours: true, for: "alice" },
      { number: raw, author: SERVER, yours: false, for: null },
    ]);
    expect(await prs("bob")).toEqual([
      { number: opened.pr_number, author: SERVER, yours: false, for: "alice" },
      { number: raw, author: SERVER, yours: false, for: null },
    ]);
  });

  it("lists in ui_my_changes the PRs the ledger says are the caller's, not every one the server's account opened", async () => {
    const t = teamFixture();
    const opened = asPr(await t.as("alice").proposeEdit(soak));
    // The server's account's and bob's own: neither is in the ledger for alice, whatever its branch.
    gh.rawPull({ head: RAW, user: SERVER, files: [{ filename: DEPLOY, status: "modified", content: "x" }] });
    gh.rawPull({ head: RAW.replace("abc123", "abc124"), user: "alice", files: [{ filename: DEPLOY, status: "modified", content: "x" }] });
    const mine = async (login: string) => {
      const r = await t.as(login).uiMyChanges();
      if (!r.checked || "folder" in r) throw new Error("not asked");
      return r.changes.map((c) => c.number);
    };
    expect(await mine("alice")).toEqual([opened.pr_number]);
    expect(await mine("bob")).toEqual([]);
  });

  it("gives a person to review what the server opened for someone else, by whom, and never what they opened with their own account", async () => {
    const t = teamFixture();
    const opened = asPr(await t.as("alice").proposeEdit(soak));
    const files = [{ filename: DEPLOY, status: "modified", content: "x" }];
    // In no ledger: opened by the server's account for nobody it knows, and by alice on GitHub herself.
    const raw = gh.rawPull({ head: RAW, user: SERVER, files });
    const direct = gh.rawPull({ head: RAW.replace("abc123", "abc124"), user: "alice", files });
    const reviews = async (login: string) => {
      const r = await t.as(login).uiMyChanges({ reviews: true });
      if (!r.checked || "folder" in r) throw new Error("not asked");
      if (!r.reviews) return null;
      if (!r.reviews.checked) throw new Error(r.reviews.why);
      return Object.fromEntries(r.reviews.changes.map((c) => [c.number, c.by]));
    };
    expect(await reviews("alice")).toEqual({ [raw]: SERVER });
    expect(await reviews("bob")).toEqual({ [opened.pr_number]: "alice", [raw]: SERVER, [direct]: "alice" });
    expect(await reviews("sam")).toEqual({}); // security owns none of it
    expect(await reviews("carl")).toBeNull(); // on no team
    // The server's account can be a person's too: what it opened for others is still theirs to review.
    gh.users[SERVER]!.teams = ["platform"];
    expect(await reviews(SERVER)).toEqual({ [opened.pr_number]: "alice", [raw]: SERVER, [direct]: "alice" });
  });

  it("says a page can be verified only where the server's account could write that", async () => {
    for (const serverPush of [true, false]) {
      const t = teamFixture({ serverPush });
      const can = async (login: string) => ((await t.as(login).uiPage({ id: "rb-deploy-prod" })) as { can_verify?: true }).can_verify === true;
      // Alice is on its team; nopush is too, and can't write; sam isn't.
      expect([await can("alice"), await can("nopush"), await can("sam")]).toEqual([serverPush, false, false]);
    }
  });

  it("in local mode, says a PR is the caller's by its author, with no `for`", async () => {
    const t = teamFixture();
    const local = (token: string) => new KnowledgeService(t.root, new IdentityProvider(loadConfig(t.root), new GitHubClient(token, { fetch: gh.fetch, sleep: async () => {} })), () => NOW);
    const opened = asPr(await local("alice").proposeEdit(soak));
    for (const [login, yours] of [["alice", true], ["bob", false]] as const) {
      const r = await local(login).uiPagePrs({ id: "rb-deploy-prod" });
      if (!r.checked) throw new Error(r.why);
      expect(r.prs).toEqual([expect.objectContaining({ number: opened.pr_number, author: "alice", yours })]);
      expect(r.prs[0]).not.toHaveProperty("for");
    }
  });
});

describe("sources, only from repositories the person can read (R24)", () => {
  /** A canonical page of platform's, and a draft, each naming three sources: one Alice may read, one public, one the server can't ask about. */
  function withSources() {
    const t = teamFixture();
    const fake = new FakeSourceRepos();
    fake.add("acme/secret-svc", { id: 20, readers: ["alice"] });
    fake.add("acme/public-lib", { id: 21, public: true });
    fake.add("acme/hidden", { id: 22 });
    const pins = Object.fromEntries(["acme/secret-svc", "acme/public-lib", "acme/hidden"].map((r) => [r, fake.commit(r, { "src/a.ts": "A" })]));
    for (const r of Object.keys(pins)) fake.commit(r, { "src/a.ts": "A2" });
    gh.sources = fake;
    const sources = Object.entries(pins).map(([repo, commit]) => ({ repo, path: "src/a.ts", commit }));
    t.both("knowledge/runbooks/sourced.md", page({ id: "rb-sourced", title: "Sourced", type: "runbook", owner_team: "platform", sources }));
    t.both("knowledge/runbooks/sourced-draft.md", page({ id: "rb-sourced-draft", title: "Sourced draft", type: "runbook", owner_team: "platform", status: "draft", sources }));
    /** Requests that read a repository's contents, not whether someone may. */
    const reads = (repo: string) => fake.requests.filter((q) => q.includes(`/repos/${repo}/git/`));
    return { t, fake, pins, reads };
  }

  it("shows ui_sources only from the repositories each person can read", async () => {
    const { t, reads } = withSources();
    const bob = await t.as("bob").uiSources({ id: "rb-sourced" });
    expect(bob.sources).toEqual([
      { state: "unchecked", reason: CANT_READ },
      expect.objectContaining({ repo: "acme/public-lib", state: "changed" }),
      { state: "unchecked", reason: CANT_READ },
    ]);
    expect(reads("acme/secret-svc")).toEqual([]);
    const alice = await t.as("alice").uiSources({ id: "rb-sourced" });
    expect(alice.sources).toEqual([
      expect.objectContaining({ repo: "acme/secret-svc", state: "changed" }),
      expect.objectContaining({ repo: "acme/public-lib", state: "changed" }),
      { state: "unchecked", reason: CANT_READ },
    ]);
    expect(reads("acme/hidden")).toEqual([]);
  });

  it("shows a changed file's lines only from a repository the person can read", async () => {
    const { t, reads } = withSources();
    expect(await t.as("bob").uiSourceChange({ id: "rb-sourced", source: 0 })).toEqual({ state: "unchecked", reason: CANT_READ });
    expect(reads("acme/secret-svc")).toEqual([]);
    expect(await t.as("alice").uiSourceChange({ id: "rb-sourced", source: 0 })).toMatchObject({ repo: "acme/secret-svc", state: "changed", before: "A", after: "A2" });
    // Alice's read warmed nothing of hers for Bob.
    const n = reads("acme/secret-svc").length;
    expect(await t.as("bob").uiSourceChange({ id: "rb-sourced", source: 0 })).toEqual({ state: "unchecked", reason: CANT_READ });
    expect(reads("acme/secret-svc")).toHaveLength(n);
  });

  it("asks for the person by their id, never by a login someone with access has since taken", async () => {
    const { t, fake, reads } = withSources();
    fake.add("acme/secret-svc", { id: 20, readers: [1007] }); // carl, by id
    const pin = fake.commit("acme/secret-svc", { "src/a.ts": "A" });
    fake.commit("acme/secret-svc", { "src/a.ts": "A2" });
    t.both("knowledge/runbooks/sourced.md", page({ id: "rb-sourced", title: "Sourced", type: "runbook", owner_team: "platform", sources: [{ repo: "acme/secret-svc", path: "src/a.ts", commit: pin }] }));
    // Bob's session still names him "bob" (an identity within its window); he renames, and carl, who may read secret-svc, takes "bob".
    const bob = t.as("bob");
    gh.users.bob!.login = "bob-new";
    gh.users.carl!.login = "bob";
    expect((await bob.uiSources({ id: "rb-sourced" })).sources).toEqual([{ state: "unchecked", reason: CANT_READ }]);
    expect(reads("acme/secret-svc")).toEqual([]);
  });

  it("takes GitHub's permission only for the person's own id, even when the login changes hands between two reads", async () => {
    const { t, fake, reads } = withSources();
    fake.add("acme/secret-svc", { id: 20, readers: [1007] }); // carl, by id
    const pin = fake.commit("acme/secret-svc", { "src/a.ts": "A" });
    fake.commit("acme/secret-svc", { "src/a.ts": "A2" });
    t.both("knowledge/runbooks/sourced.md", page({ id: "rb-sourced", title: "Sourced", type: "runbook", owner_team: "platform", sources: [{ repo: "acme/secret-svc", path: "src/a.ts", commit: pin }] }));
    // Bob's login read by his id says "bob"; before his access is asked, he renames and carl takes "bob".
    t.after((url) => {
      if (/\/user\/1002$/.test(url)) {
        gh.users.bob!.login = "bob-new";
        gh.users.carl!.login = "bob";
      }
    });
    expect((await t.as("bob").uiSources({ id: "rb-sourced" })).sources).toEqual([{ state: "unchecked", reason: CANT_READ }]);
    expect(reads("acme/secret-svc")).toEqual([]);
  });

  it("asks again past a cache the person warmed while they could still read it", async () => {
    const { t, fake } = withSources();
    fake.add("acme/secret-svc", { id: 20, readers: ["alice", "bob"] });
    const pin = fake.commit("acme/secret-svc", { "src/a.ts": "A" });
    fake.commit("acme/secret-svc", { "src/a.ts": "A2" });
    t.both("knowledge/runbooks/sourced.md", page({ id: "rb-sourced", title: "Sourced", type: "runbook", owner_team: "platform", sources: [{ repo: "acme/secret-svc", path: "src/a.ts", commit: pin }] }));
    expect((await t.as("bob").uiSources({ id: "rb-sourced" })).sources).toEqual([expect.objectContaining({ repo: "acme/secret-svc", state: "changed" })]);
    fake.add("acme/secret-svc", { id: 20, readers: ["alice"] }); // Bob loses read
    fake.commit("acme/secret-svc", { "src/a.ts": "A" }); // the repo's record again, with the pin
    expect((await t.as("bob").uiSources({ id: "rb-sourced" })).sources).toEqual([{ state: "unchecked", reason: CANT_READ }]);
  });

  it("moves only the pins the person can read when they verify by record, and says why the others stay", async () => {
    const { t, pins, reads } = withSources();
    const r = await readAndVerify(t.as("bob"), "rb-sourced");
    expect(reads("acme/secret-svc")).toEqual([]);
    const record = parseRecord(Buffer.from(gh.file(recordPath("rb-sourced"), RECORDS_BRANCH)!, "utf8"))!;
    const moved = (record.sources ?? []).map((s) => s.repo);
    expect(moved).toEqual(["acme/public-lib"]);
    expect(JSON.stringify(r)).toContain(CANT_READ);
    expect(JSON.stringify(r)).not.toContain(pins["acme/secret-svc"]!.slice(0, 7) + "..");
  });

  it("moves only the pins the person can read when they verify by PR, and says why the others stay", async () => {
    const { t, pins, reads } = withSources();
    const r = asPr(await readAndVerify(t.as("bob"), "rb-sourced-draft"));
    expect(reads("acme/secret-svc")).toEqual([]);
    const text = gh.file("knowledge/runbooks/sourced-draft.md", r.branch)!;
    expect(text).toContain(pins["acme/secret-svc"]!);
    expect(text).toContain(pins["acme/hidden"]!);
    expect(text).not.toContain(pins["acme/public-lib"]!);
    expect(JSON.stringify(r)).toContain(CANT_READ);
  });
});
