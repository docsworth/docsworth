import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { type AuditEvent, AuditLog } from "../src/core/audit-log.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { auditTransport } from "../src/core/mcp/audit-transport.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { SIMILAR_NOTES } from "../src/core/mcp/text.js";
import { SearchIndex, type SearchDoc } from "../src/core/search.js";
import { KnowledgeService } from "../src/core/service.js";
import { rng } from "./acl-oracle.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW, page } from "./helpers.js";

// A new page close to one that's already there: `draft_page` names that one, so that two pages which
// may disagree are seen while one is still a draft. It never stops the draft, and never names a page
// that the new one's readers, or the caller, can't see.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

/** On what rb-rollback-deploy covers, in other words. */
const ROLLBACK = {
  type: "runbook",
  title: "Roll back a bad release",
  owner_team: "platform",
  body: "When a deploy breaks production, go back to the previous version first.\n\n## Steps\n\n1. Find the last good SHA with `shipyard history`.\n2. Run `shipyard rollback` for the service.\n3. Say so in the incident channel.\n",
  reason: "From the INC-412 thread.",
} as const;
/** On what no page covers. */
const UNRELATED = { ...ROLLBACK, title: "Order a standing desk", body: "Pick a model in the furniture portal and ask your manager to approve it. Delivery takes two weeks.\n" } as const;
/** On what pol-secrets' neighbour, the security team's rb-rotate-db-creds, covers. */
const CREDS = {
  ...ROLLBACK,
  title: "Rotate the Postgres credentials",
  body: "Vault holds each service's Postgres credentials. Rotate them with `vault write -force database/rotate-role`, restart the service so it takes the new lease, then check `vault read database/creds`.\n",
} as const;

describe("SearchIndex.similar", () => {
  const doc = (title: string, body: string): SearchDoc => ({ title, body });
  const PAGES = [
    doc("Roll back a deploy", "Find the last good build and run rollback on the service. Tell the incident channel."),
    doc("Deploy to production", "Build the service, run the canary, then promote it. Tell the deploys channel."),
    doc("Expenses", "Send receipts by the fifth of the month. Finance pays them back in two weeks."),
  ];
  const scores = (index: SearchIndex, d: SearchDoc, accept: (i: number) => boolean = () => true) => index.similar(d, accept);

  it("puts the page on the same subject first, though none of its sentences are the same", () => {
    const hits = scores(new SearchIndex(PAGES), doc("Undo a bad deploy", "Run rollback to the last good build, and post in the incident channel."));
    expect(hits.map((h) => h.index).slice(0, 2)).toEqual([0, 1]);
    expect(hits[0]!.score).toBeGreaterThan(2 * hits[1]!.score);
  });

  it("gives a page and its own text the most there is, and one with no word in common nothing", () => {
    const index = new SearchIndex(PAGES);
    expect(scores(index, PAGES[0]!)[0]).toEqual({ index: 0, score: 2.5 });
    expect(scores(index, doc("Zebra", "Quagga okapi."))).toEqual([]);
    expect(scores(index, doc("", ""))).toEqual([]);
    expect(new SearchIndex([]).similar(PAGES[0]!, () => true)).toEqual([]);
  });

  it("scores the more alike of two pages with the same text by whose title the new page says", () => {
    const text = "Restart the worker, then watch the queue drain.";
    const hits = scores(new SearchIndex([doc("Slack notifier", text), doc("Queue worker", text), PAGES[2]!]), doc("Restart the queue worker", "The queue is stuck: restart the worker and watch."));
    expect(hits.map((h) => h.index).slice(0, 2)).toEqual([1, 0]);
  });

  it("counts nothing of a page that isn't accepted: every score is what it is without that page", () => {
    const WORDS = "deploy rollback service canary build channel incident vault lease queue worker stripe refund ledger postgres replica".split(" ");
    let compared = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const next = rng(seed);
      const some = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(next() * WORDS.length)]!).join(" ");
      const pages = Array.from({ length: 8 }, () => ({ ...doc(some(3), some(20)), headings: [some(2)], keywords: [some(1)] }));
      const seen = pages.map(() => next() < 0.6);
      const draft = doc(some(3), some(15));
      const kept = pages.flatMap((p, i) => (seen[i] ? [i] : []));
      const alone = scores(new SearchIndex(kept.map((i) => pages[i]!)), draft).map((h) => ({ ...h, index: kept[h.index]! }));
      expect(scores(new SearchIndex(pages), draft, (i) => seen[i]!)).toEqual(alone);
      compared += alone.length;
    }
    expect(compared).toBeGreaterThan(500);
  });
});

describe("draft_page on GitHub", () => {
  let acme: ReturnType<typeof acmeOnGitHub>;
  let gh: FakeGitHub;
  beforeEach(() => {
    acme = acmeOnGitHub();
    cleanups.push(acme.cleanup);
    gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true }, sam: { login: "sam", teams: ["security"], push: true } }, acme.root);
  });
  afterEach(() => expect(gh.violations).toEqual([]));

  const service = (token: string) => {
    const s = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch: gh.fetch })), () => NOW);
    cleanups.push(() => s.close());
    return s;
  };
  const put = (path: string, text: string) => writeFileSync(join(acme.root, path), text);
  const body = (n: number) => gh.pulls.find((p) => p.number === n)!.body!;
  const ids = (r: object) => ("similar" in r ? (r.similar as { id: string }[]).map((p) => p.id) : []);

  it("names the page a draft is close to, by what an agent needs to look it up, and says what to do", async () => {
    const r = await service("alice").draftPage(ROLLBACK);
    expect(r).toMatchObject({
      id: "rb-roll-back-a-bad-release",
      similar: [{ id: "rb-rollback-deploy", title: "Roll back a deploy", owner_team: "platform", status: "canonical", citable: true }],
      note: SIMILAR_NOTES.github,
    });
    expect(Object.keys((r as unknown as { similar: object[] }).similar[0]!)).toEqual(["id", "title", "owner_team", "status", "citable"]);
  });

  it("tells the PR's readers too, with the line that settles it", async () => {
    const r = await service("alice").draftPage(ROLLBACK);
    expect(body(r.pr_number!)).toContain(
      "\n\n**Reason given:**\n\nFrom the INC-412 thread.\n\n**Close to what's already here:** `rb-rollback-deploy` (`knowledge/runbooks/rollback-deploy.md`). If this page replaces one of these, add its id to `supersedes` in this page's frontmatter before merging. If one already covers this, change that page instead.\n\n_Opened by Docsworth",
    );
  });

  it("says nothing where no page is close: the answer and the PR are what they were", async () => {
    const r = await service("alice").draftPage(UNRELATED);
    expect(Object.keys(r)).toEqual(["id", "path", "pr_url", "pr_number", "branch"]);
    expect(body(r.pr_number!)).not.toContain("already here");
    expect(body(r.pr_number!)).toContain("**Reason given:**\n\nFrom the INC-412 thread.\n\n_Opened by Docsworth");
  });

  it("doesn't name to an agent a page it was given in this session, as that page is now", async () => {
    const s = service("alice");
    await s.read({ id: "rb-rollback-deploy" });
    const r = await s.draftPage(ROLLBACK);
    expect(r).not.toHaveProperty("similar");
    expect(r).not.toHaveProperty("note");
    // Whoever reviews the PR hasn't read it for that.
    expect(body(r.pr_number!)).toContain("`rb-rollback-deploy`");
    // Changed since: what the agent knows of it is an older text.
    const path = "knowledge/runbooks/rollback-deploy.md";
    put(path, readFileSync(join(acme.root, path), "utf8").replace("within 5 minutes", "within 10 minutes"));
    s.invalidate();
    expect(ids(await s.draftPage(ROLLBACK))).toEqual(["rb-rollback-deploy"]);
  });

  it("still names a page whose text the session was refused", async () => {
    const path = "knowledge/runbooks/rollback-deploy.md";
    put(path, readFileSync(join(acme.root, path), "utf8").replace("last_verified: 2026-10-10", "last_verified: 2026-01-10"));
    const s = service("alice");
    expect(await s.read({ id: "rb-rollback-deploy" })).not.toHaveProperty("content");
    expect(await s.draftPage(ROLLBACK)).toMatchObject({ similar: [{ id: "rb-rollback-deploy", status: "canonical", citable: false }] });
  });

  it("doesn't name a page the new one says it replaces, nor one that's retired, nor the root map", async () => {
    const replacing = await service("alice").draftPage({ ...ROLLBACK, supersedes: ["rb-rollback-deploy"] });
    expect(ids(replacing)).toEqual([]);
    expect(body(replacing.pr_number!)).not.toContain("already here");
    const legacy = readFileSync(join(acme.root, "knowledge/runbooks/deploy-legacy.md"), "utf8").split("---\n").at(-1)!;
    expect(ids(await service("alice").draftPage({ ...ROLLBACK, title: "Deploy with Jenkins", body: legacy }))).not.toContain("rb-deploy-legacy");
    const map = readFileSync(join(acme.root, "knowledge/index.md"), "utf8").split("---\n").at(-1)!;
    expect(ids(await service("alice").draftPage({ ...ROLLBACK, title: "Acme engineering knowledge", body: map }))).not.toContain("index");
    // A README.md is the root map where there's no index.md, and a page like any other beside one.
    const like = { ...ROLLBACK, title: "Acme engineering knowledge", body: map } as const;
    put("knowledge/README.md", readFileSync(join(acme.root, "knowledge/index.md"), "utf8").replace("id: index", "id: readme"));
    expect(ids(await service("alice").draftPage(like))).toContain("readme");
    rmSync(join(acme.root, "knowledge/index.md"));
    expect(ids(await service("alice").draftPage({ ...like, title: "Acme's engineering knowledge" }))).not.toContain("readme");
  });

  it("names three at most, the closest first, and none far behind it", async () => {
    const text = readFileSync(join(acme.root, "knowledge/runbooks/rollback-deploy.md"), "utf8");
    for (const n of [1, 2, 3, 4]) put(`knowledge/runbooks/rollback-copy-${n}.md`, text.replace("id: rb-rollback-deploy", `id: rb-copy-${n}`));
    const r = await service("alice").draftPage(ROLLBACK);
    expect(ids(r)).toHaveLength(3);
    // Alone, the deploy page is close enough to be named; beside a much closer one it isn't.
    const deploying = { ...ROLLBACK, body: `${ROLLBACK.body}\nDeploy to production again with the canary once it's fixed.\n` };
    expect(ids(await service("alice").draftPage(deploying))).not.toContain("rb-deploy-prod");
  });

  it("counts to three past the pages it replaces, and an agent's past those it has read", async () => {
    const text = readFileSync(join(acme.root, "knowledge/runbooks/rollback-deploy.md"), "utf8");
    const copies = [1, 2, 3, 4].map((n) => `rb-copy-${n}`);
    // The last is the least like the draft, and still nearly the same page.
    for (const [i, id] of copies.entries()) put(`knowledge/runbooks/${id}.md`, `${text.replace("id: rb-rollback-deploy", `id: ${id}`)}\n${"Finance orders the chairs. ".repeat(i)}`);
    rmSync(join(acme.root, "knowledge/runbooks/rollback-deploy.md"));
    expect(ids(await service("alice").draftPage(ROLLBACK))).toEqual(copies.slice(0, 3));
    const replacing = await service("alice").draftPage({ ...ROLLBACK, supersedes: copies.slice(0, 3) });
    expect(ids(replacing)).toEqual(["rb-copy-4"]);
    expect(body(replacing.pr_number!)).toContain("**Close to what's already here:** `rb-copy-4` (`knowledge/runbooks/rb-copy-4.md`).");
    const s = service("alice");
    for (const id of copies.slice(0, 3)) await s.read({ id });
    const r = await s.draftPage(ROLLBACK);
    expect(ids(r)).toEqual(["rb-copy-4"]);
    // Its reviewers are given the three closest.
    expect(body(r.pr_number!)).toMatch(/already here:\*\* `rb-copy-1` \(\S+\), `rb-copy-2` \(\S+\), `rb-copy-3` \(\S+\)\. If/);
  });

  it("answers for a page added to an open PR, whose text it leaves alone", async () => {
    const s = service("alice");
    const first = await s.draftPage(UNRELATED);
    const before = body(first.pr_number!);
    const second = await s.draftPage({ ...ROLLBACK, pr_number: first.pr_number });
    expect(second).toMatchObject({ updated: true, similar: [{ id: "rb-rollback-deploy" }], note: SIMILAR_NOTES.github });
    expect(body(first.pr_number!)).toBe(before);
  });

  describe("pages for one team", () => {
    const SECRET = "knowledge/security/rotate-db-credentials.md";

    it("someone who can't see one is told what they'd be told if it weren't there", async () => {
      // Each draft of one title is numbered: the only difference there may be.
      const said = async () => {
        const { id: _, path: __, pr_url: ___, branch: ____, pr_number, ...rest } = await service("alice").draftPage(CREDS);
        return { rest, text: body(pr_number!).replaceAll(/rotate-the-postgres-credentials(-\d)?/g, "<name>") };
      };
      const there = await said();
      expect(JSON.stringify(there)).not.toMatch(/rb-rotate-db-creds|rotate-db-credentials|Rotate database/);
      rmSync(join(acme.root, SECRET));
      expect(await said()).toEqual(there);
    });

    it("its own member, drafting for everyone, isn't told either, and may go on drafting for everyone", async () => {
      const s = service("sam");
      const r = await s.draftPage(CREDS);
      expect(JSON.stringify(r) + body(r.pr_number!)).not.toMatch(/rb-rotate-db-creds|rotate-db-credentials/);
      await expect(s.draftPage(UNRELATED)).resolves.toMatchObject({ pr_number: expect.any(Number) });
    });

    it("drafting for the team, they're told once the session has seen a page of that team's", async () => {
      const s = service("sam");
      await s.read({ id: "pol-secrets" });
      const r = await s.draftPage({ ...CREDS, acl: "security" });
      expect(ids(r)).toContain("rb-rotate-db-creds");
      expect(body(r.pr_number!)).toContain("`rb-rotate-db-creds`");
    });

    it("before that, only the PR says it, and the session may go on drafting for everyone", async () => {
      const s = service("sam");
      const r = await s.draftPage({ ...CREDS, acl: "security" });
      expect(ids(r)).not.toContain("rb-rotate-db-creds");
      expect(body(r.pr_number!)).toContain("`rb-rotate-db-creds` (`knowledge/security/rotate-db-credentials.md`)");
      await expect(s.draftPage(UNRELATED)).resolves.toMatchObject({ pr_number: expect.any(Number) });
    });

    it("isn't told of a page for everyone whose title names that team's page", async () => {
      put(
        "knowledge/runbooks/creds-notes.md",
        page({ id: "rb-creds-notes", type: "runbook", title: "Rotate the Postgres credentials: see [the runbook](../security/rotate-db-credentials.md)" }, CREDS.body),
      );
      const s = service("sam");
      const r = await s.draftPage(CREDS);
      expect(ids(r)).not.toContain("rb-creds-notes");
      expect(body(r.pr_number!)).not.toContain("rb-creds-notes");
      // Nor for the team, whose page that is: the title tells of it.
      expect(ids(await s.draftPage({ ...CREDS, acl: "security" }))).not.toContain("rb-creds-notes");
      await expect(s.draftPage(UNRELATED)).resolves.toMatchObject({ pr_number: expect.any(Number) });
      // Who can't see that page is shown the title without it, and told.
      const told = await service("alice").draftPage(CREDS);
      expect(ids(told)).toContain("rb-creds-notes");
      expect(JSON.stringify(told)).not.toContain("rotate-db-credentials");
    });
  });

  it("goes in the audit log as shown: the new page's id, then theirs", async () => {
    const events: AuditEvent[] = [];
    const audit = new AuditLog([{ name: "memory", required: true, write: async (e: AuditEvent) => void events.push(e) }], { session: "s", server: { version: "test", repo: "acme/knowledge", commit: null } }, () => NOW, () => {});
    const s = service("alice");
    const identity = new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch }));
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await createMcpServer(s).connect(auditTransport(sv, audit, () => identity.get(), { includeQueries: false, log: () => {}, known: () => s.knownValues(), snapshot: () => s.snapshot() }));
    const client = new Client({ name: "agent", version: "1" });
    await client.connect(c);
    cleanups.push(() => void client.close());
    const r = await client.callTool({ name: "draft_page", arguments: { ...ROLLBACK } });
    expect(r.structuredContent).toMatchObject({ similar: [{ id: "rb-rollback-deploy" }], note: SIMILAR_NOTES.github });
    expect(events.find((e) => e.kind === "tool_call")).toMatchObject({ tool: "draft_page", returned: ["rb-roll-back-a-bad-release", "rb-rollback-deploy"] });
  });
});

describe("draft_page in a folder with no GitHub repository", () => {
  const LUKE: Identity = { mode: "local", login: "luke", teams: new Set(["platform"]), repoAccess: true, canWrite: true };
  const folder = () => {
    const copy = copyAcme();
    cleanups.push(copy.cleanup);
    const s = new KnowledgeService(copy.root, fixedIdentity(LUKE), () => NOW);
    cleanups.push(() => s.close());
    return { root: copy.root, s };
  };

  it("writes the page, names the one it's close to, and says what to do there, with no word of a pull request", async () => {
    const { root, s } = folder();
    const r = await s.draftPage(ROLLBACK);
    expect(r).toMatchObject({ applied: true, status: "draft", similar: [{ id: "rb-rollback-deploy" }], note: SIMILAR_NOTES.folder });
    expect(readFileSync(join(root, r.path), "utf8")).toContain("status: draft");
    expect(SIMILAR_NOTES.folder).not.toMatch(/pull request|\bPR\b/);
  });

  it("what the note says to do works: the new page says it replaces the old one", async () => {
    const { root, s } = folder();
    const r = await s.draftPage(ROLLBACK);
    await s.proposeEdit({ id: r.id, edits: [{ old: "review_every: 90d\n", new: "review_every: 90d\nsupersedes: [rb-rollback-deploy]\n" }], reason: "The user says it replaces that one." });
    expect(readFileSync(join(root, r.path), "utf8")).toContain("supersedes: [rb-rollback-deploy]\n");
    expect(await s.read({ id: r.id, include_stale: true })).toMatchObject({ supersedes: ["rb-rollback-deploy"] });
  });

  /** A folder where a change waits on the page the draft is close to. */
  const waiting = async () => {
    const { s } = folder();
    await s.proposeEdit({ id: "rb-rollback-deploy", frontmatter: { title: "Order a chair" }, body: "Ask the furniture portal for a chair.\n", reason: "test" });
    return s;
  };

  it("a page with a change waiting is judged, and named, by the version agents are given", async () => {
    const s = await waiting();
    expect(await s.draftPage(ROLLBACK)).toMatchObject({ similar: [{ id: "rb-rollback-deploy", title: "Roll back a deploy", status: "canonical", citable: true }] });
  });

  it.each([false, true])("and isn't named once read, with the change that waits or without (include_stale: %s)", async (include_stale) => {
    const s = await waiting();
    expect(await s.read({ id: "rb-rollback-deploy", include_stale })).toHaveProperty("content");
    expect(await s.draftPage(ROLLBACK)).not.toHaveProperty("similar");
  });
});
