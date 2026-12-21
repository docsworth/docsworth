import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AuditEvent, AuditLog, type AuditSink } from "../src/core/audit-log.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { localFilePath } from "../src/core/local-identity.js";
import { CANONICAL_BY_VERIFY } from "../src/core/local-writes.js";
import { auditTransport } from "../src/core/mcp/audit-transport.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { KnowledgeService } from "../src/core/service.js";
import { updatePr } from "../src/core/writes.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, copyAcme, NOW } from "./helpers.js";

// Finding 28: a harvested draft took two PRs to become citable, the draft's and then a verify PR
// whose diff hides the text it makes citable. A member of the owning team can now verify a page in
// its own draft PR (`verified`), where the diff is the whole page, and add pages to their own open
// draft PR (`pr_number`), so a harvest is one PR per team. In a folder, neither: no merge follows.

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  acme = acmeOnGitHub();
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    {
      alice: { login: "alice", teams: ["platform"], push: true },
      riley: { login: "riley", teams: ["sre"], push: true },
      sam: { login: "sam", teams: ["security"], push: true },
    },
    acme.root,
  );
});
afterEach(() => {
  acme.cleanup();
  // Never the default branch, and a ref moved only for the caller's own open Docsworth PR.
  expect(gh.violations).toEqual([]);
});

const service = (token: string) => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(token, { fetch: gh.fetch })), () => NOW);
const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a refusal");
    },
    (e: { code: string; message: string }) => ({ code: e.code, message: e.message }),
  );
const DRAFT = { type: "runbook", title: "Drain a Kafka partition", owner_team: "platform", body: "# Drain a Kafka partition\n\n## Steps\n\n1. Pause the consumer.\n", reason: "From the INC-412 thread." } as const;
const SECOND = { ...DRAFT, title: "Restart a stuck consumer", body: "# Restart a stuck consumer\n\n## Steps\n\n1. Restart it.\n", reason: "From the same thread." } as const;
const moves = () => gh.requests.filter((q) => q.method === "PATCH" && q.path.includes("/git/refs/heads/")).length;
/** A merged PR as `git pull` brings it: its files written into the checkout the server loads. */
function pull(n: number) {
  gh.merge(n);
  for (const f of gh.pulls.find((p) => p.number === n)!.headFiles!.keys())
    if (f.startsWith("knowledge/")) {
      mkdirSync(dirname(join(acme.root, f)), { recursive: true });
      writeFileSync(join(acme.root, f), gh.file(f)!);
    }
}

describe("draft_page `verified`: verified in its own PR (R1–R5)", () => {
  it("opens the page canonical, and otherwise byte for byte the draft it would have opened (R1)", async () => {
    const v = await service("alice").draftPage({ ...DRAFT, verified: true });
    // Closed, so its name is free again: an open one would number the next draft past it.
    gh.closePull(v.pr_number!);
    const d = await service("alice").draftPage(DRAFT);
    expect(v.path).toBe(d.path);
    const verified = gh.file(v.path, v.branch!)!;
    const drafted = gh.file(d.path, d.branch!)!;
    expect(drafted).toContain("\nstatus: draft\n");
    expect(verified).toBe(drafted.replace("\nstatus: draft\n", "\nstatus: canonical\n"));
    expect(verified).toContain("\nlast_verified: 2026-11-02\n");
    expect(gh.file(v.path)).toBeUndefined();
  });

  it("refuses anyone off the owning team, before any branch (R2)", async () => {
    expect(await failure(service("sam").draftPage({ ...DRAFT, verified: true }))).toEqual({
      code: "forbidden",
      message: "only members of @acme/platform can verify a page for it; leave out `verified` to draft it",
    });
    expect(gh.createdBranches.size).toBe(0);
    // A draft for another team stays open to anyone, as before.
    await service("sam").draftPage(DRAFT);
    expect(gh.createdBranches.size).toBe(1);
  });

  it("answers to verify's policy too: one that withholds verify withholds `verified` (R2)", async () => {
    const cfg = join(acme.root, ".knowledge/config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8")}policy:\n  tools:\n    verify: { teams: [] }\n`);
    expect(await failure(service("alice").draftPage({ ...DRAFT, verified: true }))).toEqual({ code: "forbidden", message: "policy disables `verify` for everyone" });
    expect(gh.createdBranches.size).toBe(0);
    await service("alice").draftPage(DRAFT);
    expect(gh.createdBranches.size).toBe(1);
  });

  it("says in its PR that merging makes it citable, and who vouched for it (R3)", async () => {
    const v = await service("alice").draftPage({ ...DRAFT, verified: true });
    const pr = gh.pulls.find((p) => p.number === v.pr_number)!;
    expect(pr.title).toBe("New page: Drain a Kafka partition");
    expect(pr.body.split("\n")[0]).toBe(
      "**Citable once merged.** @alice (@acme/platform) verified this page as it's written here, on 2026-11-02, via Docsworth `draft_page`: merging this PR makes it canonical, so agents cite it at once. Read the whole page in the diff before merging.",
    );
    expect(pr.body).toContain("\n**Reason given:**\n\nFrom the INC-412 thread.\n");
    expect(pr.body).not.toContain("can't cite it until");
    // A draft's PR is as before, but for the line on adding pages.
    const d = await service("alice").draftPage(DRAFT);
    const draft = gh.pulls.find((p) => p.number === d.pr_number)!;
    expect(draft.title).toBe("Draft: Drain a Kafka partition");
    expect(draft.body).toContain("so agents can't cite it until, once this is merged, a member of @acme/platform verifies it");
    expect(draft.body).toContain("More pages can be added to this PR by `draft_page` with its `pr_number`: each commit names its page and the reason given.");
  });

  it("is citable once merged, read from a fresh load; an unverified draft merged isn't", async () => {
    const v = await service("alice").draftPage({ ...DRAFT, verified: true });
    const d = await service("alice").draftPage(SECOND);
    pull(v.pr_number!);
    pull(d.pr_number!);
    const reader = service("alice");
    const cited = await reader.read({ id: v.id });
    expect(cited).toMatchObject({ id: v.id, citable: true, status: "canonical" });
    expect(cited.content).toContain("1. Pause the consumer.");
    const draft = await reader.read({ id: d.id });
    expect(draft).toMatchObject({ id: d.id, citable: false, status: "draft" });
    expect(draft.content).toBeUndefined();
  });
});

describe("draft_page `pr_number`: one PR for a team's pages (R6–R9)", () => {
  it("adds the page to the caller's own draft PR in one commit, and opens nothing new (R6)", async () => {
    const first = await service("alice").draftPage({ ...DRAFT, verified: true });
    const before = moves();
    const second = await service("alice").draftPage({ ...SECOND, verified: true, pr_number: first.pr_number });
    expect(second).toMatchObject({ pr_number: first.pr_number, pr_url: first.pr_url, branch: first.branch, updated: true });
    expect(second.id).toBe("rb-restart-a-stuck-consumer");
    expect(gh.createdBranches.size).toBe(1);
    expect(gh.pulls).toHaveLength(1);
    expect(moves()).toBe(before + 1);
    expect(gh.file(first.path, first.branch!)).toContain("status: canonical");
    expect(gh.file(second.path, first.branch!)).toContain("status: canonical");
    expect(gh.file(second.path, first.branch!)).toContain("1. Restart it.");
    expect(gh.file(second.path)).toBeUndefined();
    // check_pr reads both pages as the PR adds them.
    const checked = await service("alice").checkPr({ pr_number: first.pr_number! });
    expect(checked).toMatchObject({ kind: "draft", state: "open" });
    expect(checked.pages.map((p) => [p.id, p.change]).sort()).toEqual([[first.id, "added"], [second.id, "added"]].sort());
  });

  it("numbers past an id the PR already has at another path", async () => {
    const first = await service("alice").draftPage({ ...DRAFT, dir: "runbooks/kafka", verified: true });
    const second = await service("alice").draftPage({ ...DRAFT, dir: "runbooks/queues", verified: true, pr_number: first.pr_number });
    expect([first.id, second.id]).toEqual(["rb-drain-a-kafka-partition", "rb-drain-a-kafka-partition-2"]);
    expect(second.path).toBe("knowledge/runbooks/queues/drain-a-kafka-partition-2.md");
  });

  it("claims every page it holds, not only the one its branch is named for: a later draft outside it is numbered past", async () => {
    const first = await service("alice").draftPage(DRAFT);
    const second = await service("alice").draftPage({ ...SECOND, pr_number: first.pr_number });
    expect(second.id).toBe("rb-restart-a-stuck-consumer");
    // The PR's branch names the first page only; the second is read from its files.
    const again = await service("alice").draftPage(SECOND);
    expect([again.id, again.path]).toEqual(["rb-restart-a-stuck-consumer-2", "knowledge/runbooks/restart-a-stuck-consumer-2.md"]);
  });

  it("refuses `draft` with `pr_number`, as propose_edit does: an open PR's draft state isn't changed here", async () => {
    const first = await service("alice").draftPage(DRAFT);
    expect(await failure(service("alice").draftPage({ ...SECOND, pr_number: first.pr_number, draft: false }))).toEqual({ code: "invalid", message: "`draft` can't change an open PR; leave it out with `pr_number`" });
    expect(gh.createdBranches.size).toBe(1);
  });

  it("adds a draft to a PR of drafts, and the merge makes neither citable", async () => {
    const first = await service("alice").draftPage(DRAFT);
    const second = await service("alice").draftPage({ ...SECOND, pr_number: first.pr_number });
    expect(second).toMatchObject({ pr_number: first.pr_number, updated: true });
    expect(gh.file(second.path, first.branch!)).toContain("status: draft");
  });

  it("numbers past a name the PR already has, and never names it", async () => {
    const first = await service("alice").draftPage({ ...DRAFT, verified: true });
    const kept = gh.file(first.path, first.branch!);
    const second = await service("alice").draftPage({ ...DRAFT, verified: true, pr_number: first.pr_number });
    expect(second.id).toBe("rb-drain-a-kafka-partition-2");
    expect(gh.file(first.path, first.branch!)).toBe(kept);
  });

  describe("refuses any PR but the caller's own draft PR of the same pages, as one not_found, writing nothing (R7)", () => {
    const NOT_FOUND = (n: number, what = "verified pages") => ({ code: "not_found", message: `no open Docsworth draft PR #${n} of yours adds ${what} for @acme/platform to \`internal\`, as this one would be` });
    const refused = async (n: number, args: Record<string, unknown> = {}, what?: string) => {
      const [branches, before] = [gh.createdBranches.size, moves()];
      expect(await failure(service("alice").draftPage({ ...SECOND, verified: true, pr_number: n, ...args } as never))).toEqual(NOT_FOUND(n, what));
      expect([gh.createdBranches.size, moves()]).toEqual([branches, before]);
    };
    const own = () => service("alice").draftPage({ ...DRAFT, verified: true }).then((r) => ({ ...r, pr: gh.pulls.find((p) => p.number === r.pr_number)! }));

    it("no PR, and a closed or merged one", async () => {
      await refused(99);
      const a = await own();
      gh.closePull(a.pr_number!);
      await refused(a.pr_number!);
      const b = await own();
      gh.merge(b.pr_number!);
      await refused(b.pr_number!);
    });

    it("someone else's draft PR for the same team", async () => {
      const theirs = await service("riley").draftPage(DRAFT);
      await refused(theirs.pr_number!, { verified: undefined }, "drafts");
    });

    it("a PR that isn't a draft PR (a proposed edit), and a draft PR from a fork", async () => {
      const edit = await service("alice").proposeEdit({ id: "rb-deploy-prod", append: "## Notes\n\nOne line.", reason: "r" });
      await refused(edit.pr_number!);
      const a = await own();
      a.pr.headRepoId = 4242;
      await refused(a.pr_number!);
    });

    it("a PR that changes a page already there, or adds a file the loader wouldn't load as a page", async () => {
      const a = await own();
      gh.push(a.branch!, "knowledge/runbooks/deploy-production.md", gh.file("knowledge/runbooks/deploy-production.md")!.replace("# Deploy", "# Deploying"));
      await refused(a.pr_number!);
      const page = gh.file(a.path, a.branch!)!;
      const b = await own();
      gh.push(b.branch!, "outside.md", page.replace(/id: .*/, "id: rb-outside"));
      await refused(b.pr_number!);
      const c = await own();
      gh.push(c.branch!, "knowledge/runbooks/note.txt", page.replace(/id: .*/, "id: rb-note"));
      await refused(c.pr_number!);
    });

    it("a draft PR into another branch, or from a branch that isn't a draft PR's", async () => {
      const a = await own();
      a.pr.base = "dev";
      await refused(a.pr_number!);
      const b = await own();
      // The same pages, from a branch named as no Docsworth draft PR's is.
      gh.branches.set("feature/harvest", new Map(gh.branches.get(b.branch!)!));
      gh.heads.set("feature/harvest", gh.head(b.branch!));
      b.pr.head = "feature/harvest";
      await refused(b.pr_number!);
    });

    it("a PR that changes a page the checkout doesn't have yet, adds one where the checkout has one, or names a dot segment", async () => {
      const DEPLOY = "knowledge/runbooks/deploy-production.md";
      const kept = gh.file(DEPLOY)!;
      const page = (id: string) => kept.replace("id: rb-deploy-prod", `id: ${id}`);
      // On main since the checkout loaded, then changed in the PR: modified, though no page of the checkout's.
      const LATE = "knowledge/runbooks/late.md";
      gh.push("main", LATE, page("rb-late"));
      const a = await own();
      gh.push(a.branch!, LATE, page("rb-late").replace("# Deploy", "# Deploying"));
      await refused(a.pr_number!);
      // Gone from main, still in the checkout: the PR adds it, at a page's path.
      gh.push("main", DEPLOY, null);
      const b = await own();
      gh.push(b.branch!, DEPLOY, kept);
      await refused(b.pr_number!);
      const c = await own();
      gh.push(c.branch!, "knowledge/runbooks/../runbooks/dotted.md", page("rb-dotted"));
      await refused(c.pr_number!);
    });

    it("a PR whose pages are another team's, another audience's, or not verified as this one is", async () => {
      // Anyone may draft for any team; alice's own draft PR for sre isn't one of platform's pages.
      const sre = await service("alice").draftPage({ ...DRAFT, owner_team: "sre", title: "Sre drain" });
      await refused(sre.pr_number!, { verified: undefined }, "drafts");
      const narrow = await service("alice").draftPage({ ...DRAFT, acl: "platform", verified: true });
      await refused(narrow.pr_number!);
      const drafts = await service("alice").draftPage(DRAFT);
      await refused(drafts.pr_number!);
      const verified = await own();
      await refused(verified.pr_number!, { verified: undefined }, "drafts");
    });
  });

  it("moves a draft PR's head only for the PR's own opener, which the fake checks apart from the service (R9)", async () => {
    const theirs = await service("riley").draftPage(DRAFT);
    const client = new GitHubClient("alice", { fetch: gh.fetch });
    const head = gh.head(theirs.branch!);
    await updatePr(client, { repo: "acme/knowledge", baseBranch: "main", prNumber: theirs.pr_number!, branch: theirs.branch!, head, pageId: theirs.id, kind: "draft", changes: [{ path: "knowledge/runbooks/x.md", bytes: Buffer.from("x") }], commitMessage: "m" });
    expect(gh.violations).toEqual([`PATCH ${theirs.branch}, the head of no open Docsworth PR of alice`]);
    gh.violations.length = 0;
  });

  it("updatePr moves a draft PR's head only as a draft, and a propose PR's only as its page's", async () => {
    const draft = await service("alice").draftPage(DRAFT);
    const edit = await service("alice").proposeEdit({ id: "rb-deploy-prod", append: "## Notes\n\nOne line.", reason: "r" });
    const client = new GitHubClient("alice", { fetch: gh.fetch });
    const req = { repo: "acme/knowledge", baseBranch: "main", changes: [{ path: "knowledge/runbooks/x.md", bytes: Buffer.from("x") }], commitMessage: "m" };
    const before = moves();
    await expect(updatePr(client, { ...req, prNumber: edit.pr_number!, branch: edit.branch!, head: gh.head(edit.branch!), pageId: "rb-deploy-prod", kind: "draft" })).rejects.toThrow(`refusing to write to ${edit.branch}`);
    await expect(updatePr(client, { ...req, prNumber: draft.pr_number!, branch: draft.branch!, head: gh.head(draft.branch!), pageId: draft.id })).rejects.toThrow(`refusing to write to ${draft.branch}`);
    await expect(updatePr(client, { ...req, prNumber: draft.pr_number!, branch: "main", head: gh.head("main"), pageId: draft.id, kind: "draft" })).rejects.toThrow("refusing to write to main");
    expect(moves()).toBe(before);
  });

  it("refuses a stale head: two adds at once, one lands and the other is told to try again", async () => {
    const first = await service("alice").draftPage({ ...DRAFT, verified: true });
    const racing = service("alice");
    // Another add lands between this one's read of the head and its move.
    Object.assign(racing, {
      beforeDraftAdd: () => {
        gh.push(first.branch!, "knowledge/runbooks/raced.md", gh.file(first.path, first.branch!)!.replace(/id: .*/, "id: rb-raced"));
      },
    });
    expect(await failure(racing.draftPage({ ...SECOND, verified: true, pr_number: first.pr_number }))).toEqual({ code: "unavailable", message: `PR #${first.pr_number} changed while this was written; try again` });
  });
});

describe("draft_page over MCP, audited", () => {
  class MemorySink implements AuditSink {
    readonly name = "memory";
    readonly required = true;
    readonly events: AuditEvent[] = [];
    async write(e: AuditEvent): Promise<void> {
      this.events.push(e);
    }
  }

  it("takes `verified` and `pr_number`, and records both in the intent", async () => {
    const sink = new MemorySink();
    const audit = new AuditLog([sink], { session: "s", server: { version: "test", repo: "acme/knowledge", commit: null } }, () => NOW, () => {});
    const s = service("alice");
    const identity = new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch }));
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await createMcpServer(s).connect(auditTransport(sv, audit, () => identity.get(), { includeQueries: false, log: () => {}, known: () => s.knownValues(), snapshot: () => s.snapshot() }));
    const client = new Client({ name: "agent", version: "1" });
    await client.connect(c);
    const first = await client.callTool({ name: "draft_page", arguments: { ...DRAFT, verified: true } });
    expect(first.isError).toBeFalsy();
    const n = (first.structuredContent as { pr_number: number }).pr_number;
    const second = await client.callTool({ name: "draft_page", arguments: { ...SECOND, verified: true, pr_number: n } });
    expect(second.isError).toBeFalsy();
    expect(second.structuredContent).toMatchObject({ pr_number: n, updated: true });
    const intents = sink.events.filter((e) => e.kind === "tool_intent");
    expect(intents.map((e) => e.args)).toEqual([
      { type: "runbook", owner_team: "platform", verified: true },
      { type: "runbook", owner_team: "platform", verified: true, pr_number: n },
    ]);
    const done = sink.events.filter((e) => e.kind === "tool_call");
    expect(done.map((e) => [e.outcome, e.returned])).toEqual([
      ["ok", [(first.structuredContent as { id: string }).id]],
      ["ok", [(second.structuredContent as { id: string }).id]],
    ]);
    await client.close();
  });
});

describe("draft_page in local mode: no merge follows a write, so no `verified` and no `pr_number` (R4, R8)", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));
  function local() {
    const copy = copyAcme();
    cleanups.push(copy.cleanup);
    const home = mkdtempSync(join(tmpdir(), "docsworth-verified-drafts-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(home, "config"), HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
    writeFileSync(join(home, "gitconfig"), "");
    mkdirSync(join(home, "config", "docsworth"), { recursive: true });
    writeFileSync(localFilePath(env), `name: Luke\nrepos:\n  - path: ${copy.root}\n    teams: [platform]\n`);
    const service = (surface: "stdio" | "http") => {
      const s = new KnowledgeService(copy.root, IdentityProvider.fromEnv(loadConfig(copy.root), env, {}, copy.root), () => NOW);
      s.surface = surface;
      cleanups.push(() => s.close());
      return s;
    };
    const runbooks = () => readdirSync(join(copy.root, "knowledge/runbooks")).sort();
    return { root: copy.root, service, runbooks };
  }

  it.each(["stdio", "http"] as const)("refuses `verified` on %s, by a member of the team, and writes nothing (R4)", async (surface) => {
    const l = local();
    const before = l.runbooks();
    expect(await failure(l.service(surface).draftPage({ ...DRAFT, verified: true }))).toEqual({ code: "forbidden", message: CANONICAL_BY_VERIFY });
    expect(l.runbooks()).toEqual(before);
  });

  it("refuses `pr_number`, as propose_edit does, and writes nothing (R8)", async () => {
    const l = local();
    const before = l.runbooks();
    expect(await failure(l.service("stdio").draftPage({ ...DRAFT, pr_number: 1 }))).toEqual({ code: "invalid", message: "there are no pull requests in local mode" });
    expect(l.runbooks()).toEqual(before);
  });

  it("still writes a plain draft at once", async () => {
    const l = local();
    const r = await l.service("stdio").draftPage(DRAFT);
    expect(readFileSync(join(l.root, r.path), "utf8")).toContain("status: draft");
  });
});
