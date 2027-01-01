import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { splitFrontmatter } from "../src/core/frontmatter.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { KnowledgeService } from "../src/core/service.js";
import { SOURCE_REASONS } from "../src/core/sources.js";
import { RECORDS_BRANCH, recordPath, serializeRecord } from "../src/core/verifications.js";
import { NOT_NAMED } from "../src/core/writes.js";
import { FAKE_REPO_ID } from "./fake-github.js";
import { FakeSourceRepos } from "./fake-source-repos.js";
import { copyAcme, NOW, page } from "./helpers.js";
import { writePathFixture } from "./write-path-fixture.js";

// Naming the file a page describes, through the tools an agent calls: `draft_page`'s `sources` and
// `propose_edit`'s `frontmatter.sources`. Docsworth looks the commit up; naming a file is no check.

const DEPLOY = "knowledge/runbooks/deploy-production.md"; // verified 2026-10-15
const SECRET = "knowledge/security/secret-plan.md";
const FILE = { repo: "acme/infra", path: "docs/deploy.sh" };

let t: ReturnType<typeof writePathFixture>;
let fake: FakeSourceRepos;
let c: { v1: string; v2: string; v3: string };
const cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] }); // GitHub's record of a branch goes back a year from the real day
  t = writePathFixture({ [SECRET]: page({ id: "rb-secret-plan", title: "Secret plan", owner_team: "security", acl: "security", last_verified: "2026-10-20" }, "# Secret plan\n\nZanzibar.\n") });
  fake = new FakeSourceRepos();
  fake.add("acme/infra", { id: 11 });
  fake.add("acme/wiki", { id: FAKE_REPO_ID }); // the knowledge repository's old name
  fake.commit("acme/wiki", { "knowledge/security/secret-plan.md": "s" });
  c = {
    v1: fake.commit("acme/infra", { "docs/deploy.sh": "1", "gone.sh": "g" }, undefined, { at: "2026-10-01T10:00:00Z" }),
    v2: fake.commit("acme/infra", { "docs/deploy.sh": "2", "same.sh": "s" }, undefined, { at: "2026-10-10T10:00:00Z" }),
    v3: fake.commit("acme/infra", { "docs/deploy.sh": "3", "same.sh": "s", "late.sh": "l", "link.sh": { symlink: "late.sh" } }, undefined, { at: "2026-11-01T10:00:00Z" }),
  };
  t.gh.sources = fake;
  cleanups.push(t.cleanup);
});
afterEach(() => {
  expect(t.gh.violations).toEqual([]);
  cleanups.splice(0).forEach((f) => f());
  vi.useRealTimers();
});

type Answer = { data: Record<string, any>; error?: undefined } | { data?: undefined; error: { code: string; message: string } };
async function agent(service: KnowledgeService) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(service).connect(b);
  const client = new Client({ name: "name-a-file", version: "0" });
  await client.connect(a);
  cleanups.push(() => (void client.close(), service.close()));
  return async (name: string, args: Record<string, unknown>): Promise<Answer> => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: any; content: { text: string }[] };
    return r.isError ? { error: r.structuredContent?.error ?? { code: "?", message: r.content[0]!.text } } : { data: r.structuredContent };
  };
}
const as = (login: string) => agent(t.service(login));
const name = (add: unknown[], more: Record<string, unknown> = {}) => ({ id: "rb-deploy-prod", frontmatter: { sources: { add } }, reason: "It describes the script.", ...more });
/** The page as PR `n`'s head has it. */
const headOf = (n: number, path = DEPLOY) => t.gh.file(path, t.gh.pulls.find((p) => p.number === n)!.head)!;
const sourcesIn = (text: string) => splitFrontmatter(text).data!.sources;
const wrote = () => t.gh.createdBranches.size > 0 || t.gh.pulls.length > 0;

describe("propose_edit names a file", () => {
  it("as it stood on the page's verified day, and says at once that it changed since and that this is no check", async () => {
    const ask = await as("alice");
    const { data } = await ask("propose_edit", name([FILE, { repo: "acme/infra", path: "same.sh" }]));
    expect(data!.sources).toEqual({
      named: [
        { ...FILE, commit: c.v2, changed_since: `https://github.com/acme/infra/compare/${c.v2}..${c.v3}` },
        { repo: "acme/infra", path: "same.sh", commit: c.v2 },
      ],
      note: "`changed_since` shows what changed in a file since the page was last verified (2026-10-15): tell the user, since the page may be out of date. Naming a file doesn't check the page against it: verifying the page does.",
    });
    const text = headOf(data!.pr_number);
    const before = t.gh.file(DEPLOY, "main")!;
    expect(sourcesIn(text)).toEqual([{ ...FILE, commit: c.v2 }, { repo: "acme/infra", path: "same.sh", commit: c.v2 }]);
    // Nothing else of the page: the date above all.
    expect(text.replace(/\nsources:\n(?: {2,4}.*\n)*(?: {4}commit: .*)/, "")).toBe(before);
    const { body } = t.gh.pulls.find((p) => p.number === data!.pr_number)!;
    expect(body).toContain("**Fields changed:** sources\n");
    expect(body).toContain(`- Names \`docs/deploy.sh\` in \`acme/infra\` at \`${c.v2.slice(0, 7)}\`, as it stood when the page was last verified, on 2026-10-15. The file changed since: check the page against <https://github.com/acme/infra/compare/${c.v2}..${c.v3}>.`);
    expect(body).toContain("- Names `same.sh` in `acme/infra`");
    expect(body).toContain("Naming a file doesn't check the page against it: verifying the page does.");
  });

  it("names a folder the same way, with no slash at its end, and says that the folder changed", async () => {
    const ask = await as("alice");
    const { data } = await ask("propose_edit", name([{ repo: "acme/infra", path: "docs/" }]));
    expect(data!.sources.named).toEqual([{ repo: "acme/infra", path: "docs", commit: c.v2, folder: true, changed_since: `https://github.com/acme/infra/compare/${c.v2}..${c.v3}` }]);
    expect(sourcesIn(headOf(data!.pr_number))).toEqual([{ repo: "acme/infra", path: "docs", commit: c.v2 }]);
    expect(t.gh.pulls.at(-1)!.body).toContain("on 2026-10-15. The folder changed since: check the page against <https://github.com/acme/infra/compare/");
  });

  it("takes a file's newest version, and says so, where it wasn't there that day, and on a draft, which was never verified", async () => {
    const ask = await as("alice");
    const late = await ask("propose_edit", name([{ repo: "acme/infra", path: "late.sh" }]));
    expect(late.data!.sources).toEqual({
      named: [{ repo: "acme/infra", path: "late.sh", commit: c.v3, newest: true }],
      note: "One marked `newest` is named as it is now: GitHub doesn't have it as it stood then (2026-10-15), so a change since isn't known. Naming a file doesn't check the page against it: verifying the page does.",
    });
    const newest = (path: string) => `- Names \`${path}\` in \`acme/infra\` at \`${c.v3.slice(0, 7)}\`, its newest version`;
    expect(t.gh.pulls.at(-1)!.body).toContain(`${newest("late.sh")}: GitHub doesn't have it as it stood when the page was last verified, on 2026-10-15, so a change since isn't known.\n`);
    t.both("knowledge/runbooks/warm-cache.md", page({ id: "rb-warm-cache", title: "Warm the cache", type: "runbook", owner_team: "platform", status: "draft", last_verified: "2026-10-12" }));
    const draft = await (await as("alice"))("propose_edit", name([FILE], { id: "rb-warm-cache" }));
    expect(draft.data!.sources).toEqual({ named: [{ ...FILE, commit: c.v3 }], note: "Naming a file doesn't check the page against it: verifying the page does." });
    expect(t.gh.pulls.at(-1)!.body).toContain(`${newest("docs/deploy.sh")}.\n`);
  });

  it("the case that started this: merged, `read` says the file changed until the page is verified", async () => {
    const ask = await as("alice");
    const { data } = await ask("propose_edit", name([FILE]));
    t.both(DEPLOY, headOf(data!.pr_number));
    const agentNow = await as("alice");
    const told = await agentNow("read", { id: "rb-deploy-prod" });
    expect(told.data).toMatchObject({ citable: true, last_verified: "2026-10-15", changed_sources: [{ ...FILE, commit: c.v2, change: "modified" }] });
    expect(told.data!.note).toContain("has changed since the version this page names");
    expect((await agentNow("verify", { id: "rb-deploy-prod" })).data).toMatchObject({ sources: { repinned: [{ ...FILE, from: c.v2, to: c.v3 }] } });
    const after = await agentNow("read", { id: "rb-deploy-prod" });
    expect(after.data).toMatchObject({ last_verified: "2026-11-02" });
    expect(after.data).not.toHaveProperty("changed_sources");
  });

  it("by the date on the default branch, or a record newer than it, not the checkout's", async () => {
    // Another server verified it today: this one's checkout has neither the record nor its date.
    const other = await as("bob");
    await other("read", { id: "rb-deploy-prod" });
    expect((await other("verify", { id: "rb-deploy-prod" })).data).toMatchObject({ last_verified: "2026-11-02" });
    const byRecord = await (await as("alice"))("propose_edit", name([FILE]));
    expect(byRecord.data!.sources.named).toEqual([{ ...FILE, commit: c.v3 }]);
    // The page's own date on the default branch, past the checkout's.
    const later = "knowledge/runbooks/scale-k8s-cluster.md";
    t.gh.push("main", later, t.gh.file(later, "main")!.replace("last_verified: 2026-08-01", "last_verified: 2026-10-12"));
    const byDate = async () => (await (await as("alice"))("propose_edit", name([FILE], { id: "rb-scale-cluster" }))).data!.sources.named[0].commit;
    expect(await byDate()).toBe(c.v2);
    // A record older than it doesn't count, nor one that never does: another team's, or a day to come.
    const record = (over: object) => t.gh.push(RECORDS_BRANCH, recordPath("rb-scale-cluster"), serializeRecord({ format: 1, id: "rb-scale-cluster", path: later, verified: "2026-11-02", by: "bob", team: "platform", commit: "a".repeat(40), ...over }));
    for (const over of [{ verified: "2026-10-05" }, { team: "payments" }, { verified: "2026-11-03" }]) {
      record(over);
      expect(await byDate(), JSON.stringify(over)).toBe(c.v2);
    }
    record({});
    expect(await byDate()).toBe(c.v3);
  });

  it("refuses where the page's date changes between the lookup and the write", async () => {
    let [done, looks] = [false, 0];
    const service = t.service("alice", async (url, init) => {
      const r = await t.gh.fetch(url, init);
      // Once its record is asked for the second time, which ends the lookup.
      if (!done && url.includes("/contents/pages/rb-deploy-prod.json") && ++looks === 2) {
        done = true;
        t.gh.push("main", DEPLOY, t.gh.file(DEPLOY, "main")!.replace("last_verified: 2026-10-15", "last_verified: 2026-11-02"));
      }
      return r;
    });
    const stale = { code: "unavailable", message: "`rb-deploy-prod` on main no longer matches the server's checkout; update the checkout, then try again" };
    expect((await (await agent(service))("propose_edit", name([FILE]))).error).toEqual(stale);
    expect(done).toBe(true);
    // The same for a change of several files, which goes another way.
    [done, looks] = [false, 0];
    t.gh.push("main", DEPLOY, t.gh.file(DEPLOY, "main")!.replace("last_verified: 2026-11-02", "last_verified: 2026-10-15"));
    expect((await (await agent(service))("propose_edit", name([FILE], { move_to: "runbooks/deploy-prod.md" }))).error).toEqual(stale);
    expect(wrote()).toBe(false);
  });

  it("looks a file up again where the page is verified by a record meanwhile, and gives up where it keeps being", async () => {
    const record = (verified: string) => t.gh.push(RECORDS_BRANCH, recordPath("rb-deploy-prod"), serializeRecord({ format: 1, id: "rb-deploy-prod", path: DEPLOY, verified, by: "bob", team: "platform", commit: "a".repeat(40) }));
    // The branch, with another page's record on it.
    const other = await as("bob");
    await other("read", { id: "rb-rollback-deploy" });
    expect((await other("verify", { id: "rb-rollback-deploy" })).data).toBeDefined();
    let days = ["2026-11-02"];
    const service = () =>
      t.service("alice", async (url, init) => {
        const r = await t.gh.fetch(url, init);
        // As each look at the file's repository starts.
        if (url.endsWith("/repos/acme/infra") && days.length) record(days.shift()!);
        return r;
      });
    const once = await (await agent(service()))("propose_edit", name([FILE]));
    expect(once.data!.sources).toEqual({ named: [{ ...FILE, commit: c.v3 }], note: "Naming a file doesn't check the page against it: verifying the page does." });
    record("2026-10-01"); // older than the page's own date: none that counts
    days = ["2026-10-16", "2026-10-17", "2026-10-18"];
    expect((await (await agent(service()))("propose_edit", name([FILE]))).error).toEqual({ code: "unavailable", message: "`rb-deploy-prod` was verified while the files were looked up; try again" });
  });

  it("with a change to the text, to another field, in a move, and on the caller's own open PR", async () => {
    const ask = await as("alice");
    const both = await ask("propose_edit", name([FILE], { frontmatter: { title: "Deploy", sources: { add: [FILE] } }, append: "One more line." }));
    expect(splitFrontmatter(headOf(both.data!.pr_number))).toMatchObject({ data: { title: "Deploy", sources: [{ ...FILE, commit: c.v2 }] }, body: expect.stringContaining("One more line.") });
    const more = await ask("propose_edit", name([{ repo: "acme/infra", path: "same.sh" }], { pr_number: both.data!.pr_number }));
    expect(more.data).toMatchObject({ updated: true, sources: { named: [{ path: "same.sh", commit: c.v2 }] } });
    expect(sourcesIn(headOf(both.data!.pr_number))).toEqual([{ ...FILE, commit: c.v2 }, { repo: "acme/infra", path: "same.sh", commit: c.v2 }]);
    const moved = await ask("propose_edit", name([FILE], { move_to: "runbooks/deploy-prod.md" }));
    expect(moved.data).toMatchObject({ moved: { to: "knowledge/runbooks/deploy-prod.md" }, sources: { named: [{ ...FILE, commit: c.v2 }] } });
    expect(sourcesIn(headOf(moved.data!.pr_number, "knowledge/runbooks/deploy-prod.md"))).toEqual([{ ...FILE, commit: c.v2 }]);
    expect(t.gh.pulls.find((p) => p.number === moved.data!.pr_number)!.body).toContain("- Names `docs/deploy.sh` in `acme/infra`");
  });

  it("stops naming one, and keeps the others' commits; one it names already is no change", async () => {
    t.both(DEPLOY, t.gh.file(DEPLOY, "main")!.replace("review_every:", `sources:\n  - repo: acme/infra\n    path: gone.sh\n    commit: ${c.v1}\n  - repo: acme/infra\n    path: docs/deploy.sh\n    commit: ${c.v1}\nreview_every:`));
    const ask = await as("alice");
    const change = (sources: unknown) => ask("propose_edit", { id: "rb-deploy-prod", frontmatter: { sources }, reason: "Moved." });
    const { data } = await change({ add: [FILE, { repo: "acme/infra", path: "same.sh" }], remove: [{ repo: "acme/infra", path: "gone.sh" }] });
    expect(sourcesIn(headOf(data!.pr_number))).toEqual([{ ...FILE, commit: c.v1 }, { repo: "acme/infra", path: "same.sh", commit: c.v2 }]);
    expect(data!.sources).toMatchObject({ named: [{ path: "same.sh" }], removed: [{ repo: "acme/infra", path: "gone.sh" }] });
    expect(t.gh.pulls.at(-1)!.body).toContain("- No longer names `gone.sh` in `acme/infra`.");
    expect((await change({ add: [FILE] })).error).toEqual({ code: "invalid", message: "the change is empty" });
  });
});

describe("what can't be named, and what a refusal says", () => {
  it("says the same of a repository that isn't there and one the caller can't read, and writes nothing", async () => {
    fake.add("acme/private", { id: 12 });
    fake.commit("acme/private", { "docs/deploy.sh": "p" });
    fake.fail = (_m, path) => (path.startsWith("/repos/acme/private") ? { status: 404, json: { message: "Not Found" } } : null);
    const ask = await as("alice");
    const said = async (repo: string) => (await ask("propose_edit", name([{ repo, path: "docs/deploy.sh" }]))).error!;
    const hidden = await said("acme/private");
    expect(hidden).toEqual({ code: "invalid", message: `can't name \`docs/deploy.sh\` in \`acme/private\` (${SOURCE_REASONS.repo})` });
    const missing = await said("acme/nowhere");
    expect({ ...missing, message: missing.message.replace("acme/nowhere", "acme/private") }).toEqual(hidden);
    expect(wrote()).toBe(false);
  });

  it("names each file that can't be, and why; says so when GitHub isn't answering", async () => {
    const ask = await as("alice");
    const { error } = await ask("propose_edit", name([FILE, { repo: "acme/infra", path: "gone.sh" }, { repo: "acme/infra", path: "link.sh" }, { repo: "acme/wiki", path: SECRET }]));
    expect(error).toEqual({
      code: "invalid",
      message: `can't name \`gone.sh\` in \`acme/infra\` (${SOURCE_REASONS.notThere}); \`link.sh\` in \`acme/infra\` (${SOURCE_REASONS.notFileThere}); \`${SECRET}\` in \`acme/wiki\` (${SOURCE_REASONS.knowledge})`,
    });
    fake.fail = () => ({ status: 503, json: {} });
    expect((await ask("propose_edit", name([FILE]))).error).toMatchObject({ code: "unavailable", message: expect.stringContaining(SOURCE_REASONS.noAnswer) });
    expect(wrote()).toBe(false);
  });

  it("refuses a commit someone gives, a file twice, and more than 20", async () => {
    const ask = await as("alice");
    expect((await ask("propose_edit", name([{ ...FILE, commit: c.v3 }]))).error).toEqual({ code: "invalid", message: "`sources.add[0]` has an unknown key `commit`" });
    expect((await ask("propose_edit", name([FILE, FILE]))).error).toEqual({ code: "invalid", message: "`sources.add[1]` names the same file as `sources.add[0]`" });
    expect((await ask("propose_edit", name(Array.from({ length: 21 }, (_, i) => ({ ...FILE, path: `${i}` }))))).error).toBeDefined();
    expect(fake.requests).toEqual([]);
  });

  it("answers a file to take off that the caller isn't shown as one the page doesn't name", async () => {
    // The page names one in a repository alice can't read, and one of this repository's pages by an old name.
    fake.add("acme/private", { id: 12 });
    const pin = fake.commit("acme/private", { "p.sh": "p" });
    fake.fail = (_m, path) => (path.startsWith("/repos/acme/private") ? { status: 404, json: { message: "Not Found" } } : null);
    t.both(DEPLOY, t.gh.file(DEPLOY, "main")!.replace("review_every:", `sources:\n  - repo: acme/private\n    path: p.sh\n    commit: ${pin}\n  - repo: acme/wiki\n    path: knowledge/x.md\n    commit: ${pin}\nreview_every:`));
    const ask = await as("alice");
    const off = async (repo: string, path: string) => (await ask("propose_edit", { id: "rb-deploy-prod", frontmatter: { sources: { remove: [{ repo, path }] } }, reason: "r" })).error;
    const answers = [await off("acme/private", "p.sh"), await off("acme/wiki", "knowledge/x.md"), await off("acme/private", "other.sh"), await off("acme/nowhere", "p.sh"), await off("acme/infra", "docs/deploy.sh")];
    for (const a of answers) expect(a).toEqual({ code: "invalid", message: NOT_NAMED });
    expect(wrote()).toBe(false);
  });

  it("holds the names to what the session may write there, as it holds the reason", async () => {
    // Sam's session read a security page: its words can't go in a page everyone reads, as a file's name either.
    const ask = await as("sam");
    await ask("read", { id: "rb-secret-plan" });
    expect((await ask("propose_edit", name([{ repo: "acme/infra", path: "docs/zanzibar.sh" }]))).error).toMatchObject({ code: "forbidden" });
    expect((await ask("draft_page", { type: "runbook", title: "Zanzibar", owner_team: "platform", body: "b", reason: "r", sources: [FILE] })).error).toMatchObject({ code: "forbidden" });
    expect(fake.requests).toEqual([]);
  });

  it("taints the session with a page it named a file on: the answer gives the page's date", async () => {
    // Only what may read a security page may be told when it was verified, and no internal page may then hold it.
    for (const file of [FILE, { repo: "acme/infra", path: "gone.sh" }]) {
      const ask = await as("sam");
      const { data } = await ask("propose_edit", name([file], { id: "rb-secret-plan" }));
      if (data) expect(data.sources.note).toContain("2026-10-20");
      expect((await ask("propose_edit", { id: "rb-deploy-prod", append: "Verified 2026-10-20.", reason: "r" })).error).toMatchObject({ code: "forbidden" });
    }
  });

  it("taints the session with a page it asked to take a file off: the answer is something of the page", async () => {
    const ask = await as("sam");
    const elsewhere = { id: "rb-deploy-prod", append: "One more line.", reason: "r" };
    expect((await ask("propose_edit", { id: "rb-secret-plan", frontmatter: { sources: { remove: [FILE] } }, reason: "r" })).error).toEqual({ code: "invalid", message: NOT_NAMED });
    expect((await ask("propose_edit", elsewhere)).error).toMatchObject({ code: "forbidden" });
    expect((await (await as("sam"))("propose_edit", elsewhere)).data).toBeDefined(); // a session that hasn't
  });

  it("isn't for a folder with no GitHub repository: both tools refuse, and nothing is written", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const env = { XDG_CONFIG_HOME: join(acme.root, "config"), XDG_STATE_HOME: join(acme.root, "state") };
    const identity = IdentityProvider.fromEnv(loadConfig(acme.root), env, {}, acme.root);
    const ask = await agent(new KnowledgeService(acme.root, identity, () => NOW));
    const refused = { code: "invalid", message: "`sources` names files in GitHub repositories, and this knowledge base is a folder with none of its own: leave it out" };
    expect((await ask("propose_edit", name([FILE]))).error).toEqual(refused);
    expect((await ask("draft_page", { type: "runbook", title: "Drain a node", owner_team: "platform", body: "b", reason: "r", sources: [FILE] })).error).toEqual(refused);
    // Without it the page is written: it was `sources` that was refused.
    expect((await ask("draft_page", { type: "runbook", title: "Drain a node", owner_team: "platform", body: "b", reason: "r", sources: [] })).data).toMatchObject({ applied: true, id: "rb-drain-a-node" });
  });
});

it("tells the web app which GitHub an address must be on, where that isn't github.com", async () => {
  expect(await t.service("alice").uiCapabilities()).not.toHaveProperty("github_host");
  const config = join(t.root, ".knowledge/config.yaml");
  const was = readFileSync(config, "utf8");
  for (const [api, host] of [["https://git.acme.example/api/v3", "git.acme.example"], ["https://api.acme.ghe.com", "acme.ghe.com"]] as const) {
    writeFileSync(config, was.replace(/^github:\n/m, `github:\n  api_url: ${api}\n`));
    expect(await t.service("alice").uiCapabilities()).toMatchObject({ github_host: host });
  }
});

describe("draft_page names the files a new page describes", () => {
  const draft = (more: Record<string, unknown> = {}) => ({ type: "runbook", title: "Roll back a deploy by hand", owner_team: "platform", body: "# Roll back\n\nRun it.\n", reason: "Asked twice.", sources: [FILE], ...more });

  it("as each is now, and says this is no check", async () => {
    const ask = await as("alice");
    const { data } = await ask("draft_page", draft());
    expect(data!.sources).toEqual({ named: [{ ...FILE, commit: c.v3 }], note: "Naming a file doesn't check the page against it: verifying the page does." });
    expect(splitFrontmatter(headOf(data!.pr_number, data!.path)).data).toMatchObject({ status: "draft", sources: [{ ...FILE, commit: c.v3 }] });
    const { body } = t.gh.pulls.at(-1)!;
    expect(body).toContain(`**Files it describes**, each as it is now: \`docs/deploy.sh\` in \`acme/infra\` at \`${c.v3.slice(0, 7)}\`. Naming a file doesn't check the page against it: verifying the page does.`);
  });

  it("beside the pages it's close to: the answer and the PR say both, each with its own note", async () => {
    const ask = await as("alice");
    const { data } = await ask("draft_page", draft({ title: "Deploy to production by hand", body: t.gh.file(DEPLOY, "main")!.split("---\n").slice(2).join("---\n") }));
    expect(data!.similar.map((p: { id: string }) => p.id)).toContain("rb-deploy-prod");
    expect(data!.note).not.toContain("Naming a file");
    expect(data!.sources).toEqual({ named: [{ ...FILE, commit: c.v3 }], note: "Naming a file doesn't check the page against it: verifying the page does." });
    expect(t.gh.pulls.at(-1)!.body).toMatch(/\*\*Close to what's already here:\*\*[^\n]*rb-deploy-prod[^]*\*\*Files it describes\*\*, each as it is now: `docs\/deploy\.sh`/);
  });

  it("for a page the user checked, says nothing of it being unchecked; and in a PR of several", async () => {
    const ask = await as("alice");
    const first = await ask("draft_page", draft({ verified: true }));
    expect(first.data!.sources).toEqual({ named: [{ ...FILE, commit: c.v3 }] });
    expect(t.gh.pulls.at(-1)!.body).not.toContain("Naming a file");
    const second = await ask("draft_page", draft({ title: "Drain a node", verified: true, pr_number: first.data!.pr_number, sources: [{ repo: "acme/infra", path: "same.sh" }] }));
    expect(second.data!.sources).toEqual({ named: [{ repo: "acme/infra", path: "same.sh", commit: c.v3 }] });
    expect(sourcesIn(headOf(first.data!.pr_number, second.data!.path))).toEqual([{ repo: "acme/infra", path: "same.sh", commit: c.v3 }]);
  });

  it("refuses one it can't name before a branch is made, and leaves a page with none as it was", async () => {
    const ask = await as("alice");
    expect((await ask("draft_page", draft({ sources: [{ repo: "acme/infra", path: "gone.sh" }] }))).error).toEqual({ code: "invalid", message: `can't name \`gone.sh\` in \`acme/infra\` (${SOURCE_REASONS.notThere})` });
    expect((await ask("draft_page", draft({ sources: [{ ...FILE, commit: c.v3 }] }))).error).toEqual({ code: "invalid", message: "`sources[0]` has an unknown key `commit`" });
    expect(wrote()).toBe(false);
    for (const sources of [undefined, []]) {
      const { data } = await ask("draft_page", draft({ sources }));
      expect(data).not.toHaveProperty("sources");
      expect(headOf(data!.pr_number, data!.path)).not.toContain("sources");
      expect(t.gh.pulls.at(-1)!.body).not.toContain("Files it describes");
    }
  });
});
